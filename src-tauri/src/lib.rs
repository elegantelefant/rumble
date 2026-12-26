//! ABOUTME: hosts rumble tauri commands and runtime wiring.
//! ABOUTME: coordinates tray icon, API proxy, keychain, sidecar lifecycle, and plugins.
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use rand_core::RngCore;
use reqwest::Client;
use tauri::image::Image;
use tauri::ipc::Channel;
use tauri::menu::{Menu, MenuItem};
use tauri::path::BaseDirectory;
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_shell::process::CommandChild;
use tauri_plugin_shell::process::CommandEvent;
use tauri_plugin_shell::ShellExt;
use tauri_plugin_opener::OpenerExt;
use percent_encoding::percent_decode_str;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use uuid::Uuid;
use zeroize::Zeroizing;

mod docx_export;
mod keywrap;
#[cfg_attr(not(test), allow(dead_code))]
mod sync_crypto;
#[cfg_attr(not(test), allow(dead_code))]
mod sync_briefcase;

// Keep one rotated file plus the active file, each about 5 MiB.
const MAX_LOG_FILE_BYTES: u128 = 5 * 1024 * 1024;

fn logging_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri_plugin_log::Builder::new()
        .targets([tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
            file_name: Some("rumble".into()),
        })])
        .level(log::LevelFilter::Info)
        // Dependencies must not emit HTTP headers, bodies or provider credentials.
        .filter(|metadata| metadata.target().starts_with("rumble_lib"))
        .max_file_size(MAX_LOG_FILE_BYTES)
        .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(1))
        .build()
}

fn install_panic_hook() {
    std::panic::set_hook(Box::new(|info| {
        // Panic payloads may include document text or credentials; record location only.
        if let Some(location) = info.location() {
            log::error!("host panic at {}:{}", location.file(), location.line());
        } else {
            log::error!("host panic (location unavailable)");
        }
        log::logger().flush();
    }));
}

fn log_sidecar_stderr(bytes: &[u8], secret: &str, db_key: &str, byok_key: Option<&str>) {
    let line = String::from_utf8_lossy(bytes);
    let mut safe = line.into_owned();
    for sensitive in [Some(secret), Some(db_key), byok_key].into_iter().flatten() {
        if !sensitive.is_empty() {
            safe = safe.replace(sensitive, "[REDACTED]");
        }
    }
    log::info!("[sidecar] {}", safe.trim());
}

#[tauri::command]
fn open_logs_folder(app: AppHandle) -> Result<(), String> {
    let path = app.path().app_log_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    app.opener()
        .open_path(path.to_string_lossy().into_owned(), None::<&str>)
        .map_err(|e| e.to_string())
}

const SERVICE_NAME: &str = "elefant-rumble";
/// The label Tauri gives the window tauri.conf.json declares without one.
const MAIN_WINDOW_LABEL: &str = "main";
const SECRET_HEADER: &str = "X-Rumble-Secret";
const HEALTH_POLL_ATTEMPTS: u32 = 10;
const HEALTH_POLL_INTERVAL_MS: u64 = 500;

/// The vendored cloud contract (`openapi.json`) serves everything under this prefix.
const CLOUD_API_PREFIX: &str = "/api/v1";
const PREMIUM_REQUIRED: &str = "This feature needs Elefant cloud, coming later with the Business and Enterprise plans.";
/// BYOK is OpenAI-only for now (#35): the sidecar only constructs an OpenAI provider.
const BYOK_KEY_PROVIDER: &str = "openai";
const BYOK_KEY_MISSING: &str = "Add an OpenAI API key in Settings before switching to BYOK.";

// --- App state ---

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum BackendMode {
    Ollama,
    Byok,
    Premium,
}

struct ManagedSidecar {
    child: Option<CommandChild>,
    pid: u32,
    exited: std::sync::Arc<(Mutex<bool>, std::sync::Condvar)>,
    pidfile: PathBuf,
}

struct AppState {
    mode: Mutex<BackendMode>,
    http: Client,
    sidecar_port: Mutex<Option<u16>>,
    sidecar_child: Mutex<Option<ManagedSidecar>>,
    /// Bumped on every spawn; a sidecar's reader task may touch the port only
    /// while its own generation is current.
    sidecar_generation: Mutex<u64>,
    /// Why no sidecar is serving, once that is known: it refused to start or it exited.
    /// Cleared when a sidecar is spawned. Without it and without a port, one is starting.
    sidecar_failure: Mutex<Option<String>>,
    /// Host-pinned path of the last `.docx` written by `export_draft_docx` or
    /// `export_review_docx` in this session. `open_exported_docx` reads only this
    /// path, so the webview can never open arbitrary files.
    last_exported_docx: Mutex<Option<PathBuf>>,
    secret: String,
}

/// Whether a URL is our own sidecar — http on 127.0.0.1 at the sidecar's
/// port, by parsed host and port, not by prefix — which decides whether it
/// gets the shared secret.
fn is_sidecar_url(url: &str, sidecar_port: Option<u16>) -> bool {
    reqwest::Url::parse(url).is_ok_and(|u| {
        u.scheme() == "http"
            && u.host_str() == Some("127.0.0.1")
            && u.port().is_some()
            && u.port() == sidecar_port
    })
}

/// Only an absolute path (or none) may be appended to the sidecar's
/// authority: `@evil.example/x` would turn `127.0.0.1:{port}` into userinfo
/// and make evil.example the host; `//host/x` reads as a network path.
fn check_request_path(path: &str) -> Result<(), String> {
    if path.is_empty() || (path.starts_with('/') && !path.starts_with("//")) {
        Ok(())
    } else {
        Err(format!("invalid request path: {:?}", path))
    }
}

/// Whether a path addresses the cloud contract. Judged on the parsed path,
/// percent-decoded, case-folded, with empty segments and `;` parameters
/// dropped, so a query, dot segments, case, `%2F`, `//` or `;x` can't dodge
/// the loud refusal.
fn is_cloud_api_path(path: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(&format!("http://127.0.0.1{}", path)) else {
        return false;
    };
    let decoded = percent_decode_str(url.path()).decode_utf8_lossy().to_ascii_lowercase();
    let mut segments = decoded
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| s.split(';').next().unwrap_or_default());
    CLOUD_API_PREFIX
        .split('/')
        .filter(|s| !s.is_empty())
        .all(|prefix| segments.next() == Some(prefix))
}

/// Where an api_call goes, with the sidecar port its URL was built from, so
/// the credentials decision reads that same port rather than re-reading one
/// a respawn may have changed in between.
#[derive(Debug, PartialEq)]
struct Target {
    url: String,
    sidecar_port: Option<u16>,
}

impl AppState {
    /// Route a request path to a backend URL. Ollama/BYOK: the local sidecar,
    /// and a loud refusal for the cloud contract. Premium: refused until its
    /// routing is built against the L0 payload contract
    /// (agent_docs/2026-09-22-premium-payload-contract.md). Never returns a
    /// non-loopback URL.
    fn resolve_url(&self, path: &str) -> Result<Target, String> {
        let mode = self.mode.lock().unwrap_or_else(|e| e.into_inner()).clone();
        match mode {
            BackendMode::Ollama | BackendMode::Byok if !is_cloud_api_path(path) => {
                self.sidecar_target(path)
            }
            _ => Err(PREMIUM_REQUIRED.to_string()),
        }
    }

    fn sidecar_port(&self) -> Option<u16> {
        *self.sidecar_port.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Starts a new sidecar generation, retiring every earlier reader task.
    fn next_sidecar_generation(&self) -> u64 {
        let mut generation = self.sidecar_generation.lock().unwrap_or_else(|e| e.into_inner());
        *generation += 1;
        // The new sidecar has not failed; an earlier one's reason no longer applies.
        self.sidecar_failure.lock().unwrap_or_else(|e| e.into_inner()).take();
        *generation
    }

    /// Publishes or clears the sidecar port only while `generation` is
    /// current. After a respawn, the replaced sidecar's reader must neither
    /// clear the new port (its late Terminated) nor publish its own dead one.
    fn set_port_if_current(&self, generation: u64, port: Option<u16>) -> bool {
        let current = self.sidecar_generation.lock().unwrap_or_else(|e| e.into_inner());
        if *current != generation {
            return false;
        }
        *self.sidecar_port.lock().unwrap_or_else(|e| e.into_inner()) = port;
        true
    }

    /// Records that `generation`'s sidecar has exited, if it is still current: no port,
    /// and a failure unless one is already recorded.
    fn mark_terminated_if_current(&self, generation: u64, code: Option<i32>) {
        let current = self.sidecar_generation.lock().unwrap_or_else(|e| e.into_inner());
        if *current == generation {
            *self.sidecar_port.lock().unwrap_or_else(|e| e.into_inner()) = None;
            self.record_sidecar_failure(sidecar_exited_message(code));
        }
    }

    /// Keeps the first recorded failure: a refused respawn stops the running sidecar,
    /// whose exit is a consequence, not the reason.
    fn record_sidecar_failure(&self, message: String) {
        self.sidecar_failure.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert(message);
    }

    /// Records `generation`'s sidecar as failed, if it is still current, and hands back
    /// its child for the caller to stop: a sidecar that never answered must not keep
    /// the database open while the screen says it failed.
    fn fail_if_current(&self, generation: u64, message: String) -> Option<ManagedSidecar> {
        let current = self.sidecar_generation.lock().unwrap_or_else(|e| e.into_inner());
        if *current != generation {
            return None;
        }
        *self.sidecar_port.lock().unwrap_or_else(|e| e.into_inner()) = None;
        self.record_sidecar_failure(message);
        self.sidecar_child.lock().unwrap_or_else(|e| e.into_inner()).take()
    }

    /// Whether a sidecar may have the database open: anything but "failed", which is
    /// recorded only once no sidecar of ours runs (refused, exited, or stopped unhealthy).
    fn may_hold_database(&self) -> bool {
        self.sidecar_phase().0 != "failed"
    }

    /// "running" with a port, else "failed" with a recorded failure, else "starting".
    fn sidecar_phase(&self) -> (&'static str, Option<String>) {
        if self.sidecar_port().is_some() {
            return ("running", None);
        }
        match self.sidecar_failure.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            Some(error) => ("failed", Some(error)),
            None => ("starting", None),
        }
    }

    /// Build a URL against the local sidecar only, ignoring backend mode —
    /// for operations like document extraction that never go to the cloud.
    fn sidecar_url(&self, path: &str) -> Result<String, String> {
        self.sidecar_target(path).map(|target| target.url)
    }

    fn sidecar_target(&self, path: &str) -> Result<Target, String> {
        check_request_path(path)?;
        let port = self.sidecar_port().ok_or("sidecar not running")?;
        Ok(Target {
            url: format!("http://127.0.0.1:{}{}", port, path),
            sidecar_port: Some(port),
        })
    }
}

// --- API proxy ---

const DEFAULT_TIMEOUT_SECS: u64 = 30;
/// Local model prompt evaluation and generation can take several minutes.
const LLM_TIMEOUT_SECS: u64 = 300;

struct RequestTimeouts {
    default: Duration,
    llm: Duration,
}

const REQUEST_TIMEOUTS: RequestTimeouts = RequestTimeouts {
    default: Duration::from_secs(DEFAULT_TIMEOUT_SECS),
    llm: Duration::from_secs(LLM_TIMEOUT_SECS),
};

/// Only synchronous model routes receive the longer request budget.
fn timeout_for_path(path: &str, timeouts: &RequestTimeouts) -> Duration {
    let path = path.trim_end_matches('/');
    let segments: Vec<_> = path.split('/').collect();
    if matches!(path, "/clarify" | "/translate")
        || path.starts_with("/summarise/")
        || matches!(segments.as_slice(), ["", "chats", id, "message"] if !id.is_empty())
    {
        timeouts.llm
    } else {
        timeouts.default
    }
}

const TLS_DISABLE_PQ_ENV: &str = "RUMBLE_TLS_DISABLE_PQ";
const TLS_DPI_FALLBACK_WARNING: &str =
    "TLS handshake failed; if a corporate firewall/DPI middlebox drops post-quantum \
     key exchange, retry with RUMBLE_TLS_DISABLE_PQ=1";

fn is_pq_kx_group(group: rustls::NamedGroup) -> bool {
    matches!(
        group,
        rustls::NamedGroup::X25519MLKEM768
            | rustls::NamedGroup::secp256r1MLKEM768
            | rustls::NamedGroup::MLKEM512
            | rustls::NamedGroup::MLKEM768
            | rustls::NamedGroup::MLKEM1024
    )
}

fn tls_disable_pq_from_value(value: Option<&str>) -> bool {
    matches!(value.map(str::trim), Some("1"))
}

fn tls_disable_pq_from_env() -> bool {
    let val = std::env::var(TLS_DISABLE_PQ_ENV).ok();
    tls_disable_pq_from_value(val.as_deref())
}

/// Builds the rustls `CryptoProvider` backed by `aws-lc-rs`.
///
/// With `prefer-post-quantum`, `aws_lc_rs::default_provider()` offers
/// `X25519MLKEM768` first (for TLS 1.3), followed by classical ECDHE groups
/// (`X25519`, `secp256r1`, `secp384r1`). When `disable_pq` is true
/// (`RUMBLE_TLS_DISABLE_PQ=1`), post-quantum key-exchange groups are stripped
/// as a fallback for corporate DPI firewalls that drop oversized ClientHello
/// packets.
fn tls_crypto_provider(disable_pq: bool) -> rustls::crypto::CryptoProvider {
    let mut provider = rustls::crypto::aws_lc_rs::default_provider();
    if disable_pq {
        provider.kx_groups.retain(|kx| !is_pq_kx_group(kx.name()));
    }
    provider
}

/// Installs the process-wide rustls `CryptoProvider` once (no-op if already installed).
pub fn install_tls_crypto_provider() {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let disable_pq = tls_disable_pq_from_env();
        if disable_pq {
            log::warn!(
                "[tls] {TLS_DISABLE_PQ_ENV}=1 set; post-quantum key exchange disabled (DPI fallback)"
            );
        }
        let _ = tls_crypto_provider(disable_pq).install_default();
    }
}

/// Steps one level deeper into an error chain, unwrapping `std::io::Error::get_ref()`
/// directly because `io::Error::source()` forwards to the inner error's `source()`
/// and skips the wrapped error itself (which `hyper-rustls` nests around `tokio-rustls`).
fn next_error_source<'a>(
    err: &'a (dyn std::error::Error + 'static),
) -> Option<&'a (dyn std::error::Error + 'static)> {
    if let Some(io_err) = err.downcast_ref::<std::io::Error>() {
        if let Some(inner) = io_err.get_ref() {
            return Some(inner);
        }
    }
    err.source()
}

/// Returns true if `err` (or any error in its chain) indicates a TLS handshake
/// failure: a `rustls::Error` or a `tokio-rustls` handshake EOF.
fn is_tls_error(err: &(dyn std::error::Error + 'static)) -> bool {
    let mut current: Option<&(dyn std::error::Error + 'static)> = Some(err);
    while let Some(e) = current {
        if e.is::<rustls::Error>() {
            return true;
        }
        if let Some(io_err) = e.downcast_ref::<std::io::Error>() {
            if io_err.kind() == std::io::ErrorKind::UnexpectedEof
                && io_err.to_string().contains("tls handshake")
            {
                return true;
            }
        }
        current = next_error_source(e);
    }
    false
}

fn error_chain_has_io_kind(
    err: &(dyn std::error::Error + 'static),
    kind: std::io::ErrorKind,
) -> bool {
    let mut current: Option<&(dyn std::error::Error + 'static)> = Some(err);
    while let Some(e) = current {
        if let Some(io_err) = e.downcast_ref::<std::io::Error>() {
            if io_err.kind() == kind {
                return true;
            }
        }
        current = next_error_source(e);
    }
    false
}

/// Returns a warning naming `RUMBLE_TLS_DISABLE_PQ=1` when `err` looks like a
/// TLS failure while post-quantum key exchange is enabled.
fn tls_failure_warning(err: &reqwest::Error, pq_disabled: bool) -> Option<String> {
    if pq_disabled {
        return None;
    }
    let https_handshake_reset = err.url().is_some_and(|u| u.scheme() == "https")
        && err.is_connect()
        && error_chain_has_io_kind(err, std::io::ErrorKind::ConnectionReset);
    if is_tls_error(err) || https_handshake_reset {
        Some(format!("[tls] {TLS_DPI_FALLBACK_WARNING}"))
    } else {
        None
    }
}

/// The host's one HTTP client. `no_proxy()` turns off env and system proxies, so
/// loopback traffic (document text, the shared secret, the bearer token) never
/// transits a configured proxy (#73). Cloud calls go direct too, using rustls
/// with aws-lc-rs (preferring `X25519MLKEM768` + TLS 1.3; DPI fallback via
/// `RUMBLE_TLS_DISABLE_PQ=1`).
pub fn http_client() -> Client {
    install_tls_crypto_provider();
    Client::builder()
        .use_rustls_tls()
        .no_proxy()
        .timeout(REQUEST_TIMEOUTS.default)
        .build()
        .expect("failed to build HTTP client")
}

async fn make_http_request(
    http: &Client,
    url: &str,
    method: &str,
    body: Option<serde_json::Value>,
    params: Option<serde_json::Value>,
    auth_token: Option<&str>,
    secret_header: Option<&str>,
    timeouts: &RequestTimeouts,
) -> Result<serde_json::Value, String> {
    let mut builder = match method.to_uppercase().as_str() {
        "GET" => http.get(url),
        "POST" => http.post(url),
        "PUT" => http.put(url),
        "PATCH" => http.patch(url),
        "DELETE" => http.delete(url),
        other => return Err(format!("unsupported HTTP method: {}", other)),
    };

    let path = reqwest::Url::parse(url).map_err(|e| e.to_string())?;
    builder = builder.timeout(timeout_for_path(path.path(), timeouts));

    if let Some(token) = auth_token {
        builder = builder.bearer_auth(token);
    }

    if let Some(secret) = secret_header {
        builder = builder.header(SECRET_HEADER, secret);
    }

    if let Some(serde_json::Value::Object(map)) = params {
        let pairs: Vec<(String, String)> = map
            .into_iter()
            .filter_map(|(k, v)| {
                let s = match v {
                    serde_json::Value::String(s) => s,
                    other => other.to_string(),
                };
                Some((k, s))
            })
            .collect();
        builder = builder.query(&pairs);
    }

    if let Some(data) = body {
        builder = builder.json(&data);
    }

    let response = builder.send().await.map_err(|e| {
        if let Some(warning) = tls_failure_warning(&e, tls_disable_pq_from_env()) {
            log::warn!("{warning}");
        }
        e.to_string()
    })?;
    let status = response.status();
    log::info!("HTTP response status {}", status.as_u16());

    if status.is_success() {
        let text = response.text().await.map_err(|e| e.to_string())?;
        if text.is_empty() {
            return Ok(serde_json::json!({}));
        }
        serde_json::from_str(&text)
            .map_err(|e| format!("failed to parse response as JSON from {}: {}", url, e))
    } else {
        let text = response.text().await.unwrap_or_default();
        Err(format!("API error {}: {}", status.as_u16(), text))
    }
}

#[tauri::command]
async fn api_call(
    state: State<'_, AppState>,
    method: String,
    path: String,
    body: Option<serde_json::Value>,
    params: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let target = state.resolve_url(&path)?;
    let (token, secret) = request_credentials(&target, &state.secret, || {
        auth_get_token_inner()
            .map_err(|e| log::error!("[keychain] failed to read auth token: {}", e))
            .ok()
    });
    make_http_request(&state.http, &target.url, &method, body, params, token.as_deref(), secret, &REQUEST_TIMEOUTS).await
}

/// The credentials a request carries: the shared secret for our own sidecar,
/// the premium bearer token for anything else — never both, and the keychain
/// is not read at all for a sidecar-bound request (#72).
fn request_credentials<'a>(
    target: &Target,
    secret: &'a str,
    read_token: impl FnOnce() -> Option<String>,
) -> (Option<String>, Option<&'a str>) {
    if is_sidecar_url(&target.url, target.sidecar_port) {
        (None, Some(secret))
    } else {
        (read_token(), None)
    }
}

const EXTRACT_FILENAME_HEADER: &str = "X-Rumble-Filename";
/// Parsing a large document can outlast the client's default 30s timeout while
/// the sidecar is still working, so /extract gets its own, longer budget.
const EXTRACT_TIMEOUT_SECS: u64 = 300;
const EXTRACT_TIMEOUT_MESSAGE: &str =
    "Extraction is taking too long. Try a smaller document, or split it into parts.";
/// Must equal MAX_UPLOAD_MB in sidecar/routes/extract.py and src/api/sidecar.ts;
/// a sidecar test holds the three in step.
const MAX_UPLOAD_MB: usize = 50;
const MAX_UPLOAD_BYTES: usize = MAX_UPLOAD_MB * 1024 * 1024;

/// Posts a file's bytes to the sidecar's /extract endpoint as multipart form data.
///
/// Maps a 422 (the sidecar's ExtractionError response) or 413 (over the upload
/// limit) to its `detail` message — safe to show the user, since the sidecar only
/// ever puts a human-readable explanation there. A timeout says so rather than
/// claiming the sidecar is unreachable. Any other failure (connection error, 5xx,
/// unreadable body) collapses to a generic message; we never surface a raw
/// response body from an unexpected failure mode.
async fn post_extract_multipart(
    http: &Client,
    sidecar_url: &str,
    secret: &str,
    filename: &str,
    data: Vec<u8>,
    timeout: Duration,
) -> Result<String, String> {
    // The sidecar would answer 413; refusing here spares building and sending the form.
    if data.len() > MAX_UPLOAD_BYTES {
        return Err(format!(
            "This file is larger than the {MAX_UPLOAD_MB} MB upload limit."
        ));
    }
    let part = reqwest::multipart::Part::bytes(data).file_name(filename.to_string());
    let form = reqwest::multipart::Form::new().part("file", part);

    let response = http
        .post(format!("{}/extract", sidecar_url))
        .header(SECRET_HEADER, secret)
        .multipart(form)
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                EXTRACT_TIMEOUT_MESSAGE.to_string()
            } else {
                "could not reach the sidecar".to_string()
            }
        })?;

    let status = response.status();

    if status.is_success() {
        let value: serde_json::Value = response
            .json()
            .await
            .map_err(|_| "extraction failed".to_string())?;
        return value
            .get("text")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .ok_or_else(|| "extraction failed".to_string());
    }

    if matches!(status.as_u16(), 413 | 422) {
        let value: serde_json::Value = response
            .json()
            .await
            .map_err(|_| "extraction failed".to_string())?;
        let detail = value
            .get("detail")
            .and_then(|v| v.as_str())
            .unwrap_or("extraction failed");
        return Err(detail.to_string());
    }

    Err("extraction failed".to_string())
}

/// Header values must be Latin-1, so a non-ASCII filename is percent-encoded
/// on the way in (see `extractDocument` in src/api/sidecar.ts); decode it back.
fn decode_filename(raw: &str) -> Result<String, String> {
    percent_decode_str(raw)
        .decode_utf8()
        .map(|s| s.into_owned())
        .map_err(|_| "invalid filename encoding".to_string())
}

#[tauri::command]
async fn extract_document(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let raw_filename = request
        .headers()
        .get(EXTRACT_FILENAME_HEADER)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "missing filename header".to_string())?;
    let filename = decode_filename(raw_filename)?;

    let data = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        _ => return Err("expected a raw file body".to_string()),
    };

    let sidecar_url = state.sidecar_url("")?;
    post_extract_multipart(
        &state.http,
        &sidecar_url,
        &state.secret,
        &filename,
        data,
        Duration::from_secs(EXTRACT_TIMEOUT_SECS),
    )
    .await
}

// --- Chat streaming ---

/// How long a chat stream may go without sending anything before it counts
/// as stalled. The first token after a whole document's prompt evaluation on
/// a CPU can be slow; the sidecar sends a `status` event straight away.
const STREAM_IDLE_TIMEOUT_SECS: u64 = 300;
/// Overall safety cap on one stream. It must override the client's 30s total
/// budget, which would cut a long local generation off mid-stream.
const STREAM_MAX_SECS: u64 = 3600;
const STREAM_IDLE_MESSAGE: &str = "The model stopped responding.";

struct StreamTimeouts {
    idle: Duration,
    total: Duration,
}

const STREAM_TIMEOUTS: StreamTimeouts = StreamTimeouts {
    idle: Duration::from_secs(STREAM_IDLE_TIMEOUT_SECS),
    total: Duration::from_secs(STREAM_MAX_SECS),
};

/// One event of a chat stream, as the frontend receives it over the channel.
/// Exactly one `Done` or `Error` ends every stream.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(tag = "type", content = "value", rename_all = "lowercase")]
enum StreamEvent {
    Delta(String),
    Done(String),
    Error(String),
}

/// Accumulates SSE bytes and yields the payloads of complete `data:` lines.
/// Only complete lines are decoded, so a UTF-8 character split across two
/// network chunks is never cut in half.
#[derive(Default)]
struct SseLines {
    buffer: Vec<u8>,
}

impl SseLines {
    fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        self.buffer.extend_from_slice(bytes);
        let mut payloads = Vec::new();
        while let Some(end) = self.buffer.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = self.buffer.drain(..=end).collect();
            // sse-starlette ends lines with \r\n; trim covers both.
            let line = String::from_utf8_lossy(&line);
            if let Some(payload) = line.trim().strip_prefix("data:") {
                let payload = payload.trim();
                if !payload.is_empty() {
                    payloads.push(payload.to_string());
                }
            }
        }
        payloads
    }
}

/// Posts to the sidecar's SSE stream endpoint and relays each text delta to
/// `on_delta`, in order. Returns the complete text from the sidecar's `done`
/// event, or the message from its `error` event. The shared secret is
/// attached here, host-side; the webview never sees it (#55). Silence longer
/// than `timeouts.idle`, before the headers or between chunks, ends the stream
/// with STREAM_IDLE_MESSAGE.
async fn relay_sse(
    http: &Client,
    url: &str,
    secret: &str,
    body: serde_json::Value,
    timeouts: &StreamTimeouts,
    mut on_delta: impl FnMut(String) -> Result<(), String>,
) -> Result<String, String> {
    let request = http
        .post(url)
        .header(SECRET_HEADER, secret)
        .json(&body)
        .timeout(timeouts.total)
        .send();
    let mut response = tokio::time::timeout(timeouts.idle, request)
        .await
        .map_err(|_| STREAM_IDLE_MESSAGE.to_string())?
        .map_err(|e| e.to_string())?;

    let status = response.status();
    if !status.is_success() {
        let text = response.text().await.unwrap_or_default();
        return Err(format!("Stream request failed ({}): {}", status.as_u16(), text));
    }

    let mut lines = SseLines::default();
    while let Some(chunk) = tokio::time::timeout(timeouts.idle, response.chunk())
        .await
        .map_err(|_| STREAM_IDLE_MESSAGE.to_string())?
        .map_err(|e| e.to_string())?
    {
        for payload in lines.push(&chunk) {
            // Non-JSON data lines are skipped, as the sidecar never sends them.
            let Ok(event) = serde_json::from_str::<serde_json::Value>(&payload) else {
                continue;
            };
            let value = event.get("value").and_then(|v| v.as_str()).unwrap_or_default();
            match event.get("type").and_then(|t| t.as_str()) {
                Some("delta") => on_delta(value.to_string())?,
                Some("done") => return Ok(value.to_string()),
                Some("error") => return Err(value.to_string()),
                _ => {}
            }
        }
    }
    Err("stream ended before completion".to_string())
}

/// Streams a chat reply from the sidecar through `on_event`. Tauri delivers
/// channel messages in order, but not in order with this command's own
/// response (a payload of 8 KB or more travels by a separate fetch), so the
/// frontend settles on the channel's terminal event rather than on this
/// command returning — and every path, failures included, sends exactly one.
#[tauri::command]
async fn stream_message(
    state: State<'_, AppState>,
    chat_id: String,
    text: String,
    model: Option<String>,
    on_event: Channel<StreamEvent>,
) -> Result<(), String> {
    stream_chat(&state, chat_id, text, model, &on_event).await
}

async fn stream_chat(
    state: &AppState,
    chat_id: String,
    text: String,
    model: Option<String>,
    on_event: &Channel<StreamEvent>,
) -> Result<(), String> {
    let outcome = async {
        // Chat is a sidecar feature in local/BYOK; premium chat waits on the L0
        // payload contract like every other cloud call (same rule as resolve_url).
        if *state.mode.lock().unwrap_or_else(|e| e.into_inner()) == BackendMode::Premium {
            return Err(PREMIUM_REQUIRED.to_string());
        }
        let chat_id = Uuid::parse_str(&chat_id).map_err(|_| "invalid chat id".to_string())?;
        let url = state.sidecar_url(&format!("/chats/{}/stream", chat_id))?;
        let body = serde_json::json!({ "text": text, "model": model });
        relay_sse(&state.http, &url, &state.secret, body, &STREAM_TIMEOUTS, |delta| {
            on_event.send(StreamEvent::Delta(delta)).map_err(|e| e.to_string())
        })
        .await
    }
    .await;

    let terminal = match outcome {
        Ok(full_text) => StreamEvent::Done(full_text),
        Err(message) => StreamEvent::Error(message),
    };
    on_event.send(terminal).map_err(|e| e.to_string())
}

// --- Keychain helpers ---

fn keyring_entry(key: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE_NAME, key).map_err(|e| e.to_string())
}

const DB_KEY_ENTRY: &str = "db_key";
/// The database key sealed to this device (keywrap), kept in the non-roaming local data dir
/// beside settings.json, so it neither roams nor moves with a data dir migration.
const SEALED_DB_KEY_FILE: &str = "db_key.sealed";

struct DatabaseKey {
    key: Zeroizing<String>,
    /// Held sealed, so a keychain copy can be retired once the sidecar has opened rumble.db with it.
    sealed: bool,
}

fn database_key(data_dir: &Path, key_dir: &Path) -> Result<DatabaseKey, String> {
    database_key_with(data_dir, key_dir, || keyring_entry(DB_KEY_ENTRY))
}

/// `keychain_entry` is called only when nothing is sealed, so a broken keychain can't stop a
/// start that doesn't need it.
fn database_key_with(
    data_dir: &Path,
    key_dir: &Path,
    keychain_entry: impl Fn() -> Result<keyring::Entry, String>,
) -> Result<DatabaseKey, String> {
    let sealed_path = key_dir.join(SEALED_DB_KEY_FILE);
    resolve_sealed_database_key(
        std::fs::read(&sealed_path),
        |sealed| {
            let (protection, key) = keywrap::open(sealed)?;
            log::info!("[keywrap] database key opened with {}", protection.label());
            Ok(key)
        },
        || {
            let entry = keychain_entry()?;
            resolve_database_key(entry.get_password(), data_dir, |key| entry.set_password(key).map_err(|e| e.to_string()))
        },
        |key| seal_database_key(key, &sealed_path),
    )
}

/// The sealed key when there is one: if it won't open, that is an error, never a reason to
/// fall back to the keychain or mint a key. Without one, the keychain key (minted only where
/// resolve_database_key allows) is used, and sealed if this device can.
fn resolve_sealed_database_key(
    sealed: std::io::Result<Vec<u8>>,
    open: impl FnOnce(&[u8]) -> Result<Zeroizing<Vec<u8>>, String>,
    keychain: impl FnOnce() -> Result<String, String>,
    seal: impl FnOnce(&str) -> Result<(), String>,
) -> Result<DatabaseKey, String> {
    match sealed {
        Ok(blob) => {
            let unreadable = |e: String| {
                log::error!("[keywrap] failed to open the sealed database key: {}", e);
                DB_KEY_UNREADABLE_MESSAGE.to_string()
            };
            let bytes = open(&blob).map_err(unreadable)?;
            let key = std::str::from_utf8(&bytes)
                .ok()
                .filter(|key| is_database_key(key))
                .ok_or_else(|| unreadable("not a database key".into()))?;
            Ok(DatabaseKey { key: Zeroizing::new(key.to_string()), sealed: true })
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let key = Zeroizing::new(keychain()?);
            let sealed = seal(&key)
                .inspect_err(|e| log::warn!("[keywrap] database key stays in the keychain: {}", e))
                .is_ok();
            Ok(DatabaseKey { key, sealed })
        }
        Err(e) => {
            log::error!("[keywrap] failed to read the sealed database key: {}", e);
            Err(DB_KEY_UNREADABLE_MESSAGE.into())
        }
    }
}

/// Seals `key` to this device, and writes it only once the sealed copy opens to `key` again.
fn seal_database_key(key: &str, path: &Path) -> Result<(), String> {
    let (protection, blob) = keywrap::seal(key.as_bytes(), keywrap::software_keys_allowed())?;
    if keywrap::open(&blob)?.1.as_slice() != key.as_bytes() {
        return Err("the sealed database key opened to a different key".into());
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    write_secret_atomically(path, |mut file| std::io::Write::write_all(&mut file, &blob).map_err(|e| e.to_string()))?;
    log::info!("[keywrap] database key sealed with {}", protection.label());
    Ok(())
}

/// Whether the keychain still holds `in_use`, a key now held sealed. A different key is never retired.
fn keychain_copy_is_retirable(stored: keyring::Result<String>, in_use: &str) -> bool {
    matches!(stored.map(Zeroizing::new), Ok(stored) if stored.as_str() == in_use)
}

/// Deletes the roaming keychain copy of the sealed database key. Called only once the sidecar,
/// which opens rumble.db at startup, has answered with that key.
fn retire_keychain_database_key(in_use: &str) {
    let retired = keyring_entry(DB_KEY_ENTRY).and_then(|entry| {
        if !keychain_copy_is_retirable(entry.get_password(), in_use) {
            return Ok(false);
        }
        entry.delete_credential().map(|()| true).map_err(|e| e.to_string())
    });
    match retired {
        Ok(true) => log::info!("[keywrap] keychain copy of the database key retired"),
        Ok(false) => {}
        Err(e) => log::warn!("[keywrap] keychain copy of the database key kept: {}", e),
    }
}

fn is_database_key(key: &str) -> bool {
    key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The database key from the keychain lookup `stored`, minting and `store`-ing one
/// when the keychain has none, unless `data_dir` already holds an encrypted
/// database: a new key could never open it and would take the slot the original
/// key could be restored into.
fn resolve_database_key(
    stored: keyring::Result<String>,
    data_dir: &Path,
    store: impl FnOnce(&str) -> Result<(), String>,
) -> Result<String, String> {
    match stored {
        Ok(key) if is_database_key(&key) => Ok(key),
        Ok(_) => Err("Invalid database key in system keychain".into()),
        Err(keyring::Error::NoEntry) if holds_encrypted_database(data_dir) => Err(DB_KEY_MISSING_MESSAGE.into()),
        Err(keyring::Error::NoEntry) => {
            let mut bytes = Zeroizing::new([0u8; 32]);
            rand_core::OsRng.fill_bytes(bytes.as_mut());
            let key = Zeroizing::new(hex::encode(&bytes[..]));
            store(&key)?;
            Ok(key.to_string())
        }
        Err(e) => {
            log::error!("[keychain] failed to read database key: {}", e);
            Err(DB_KEY_UNREADABLE_MESSAGE.into())
        }
    }
}

/// Whether `dir`'s rumble.db has content that is not plaintext SQLite (which the
/// sidecar encrypts with whatever key it is given). Unreadable counts as encrypted.
fn holds_encrypted_database(dir: &Path) -> bool {
    use std::io::Read;
    let mut header = Vec::new();
    let read = std::fs::File::open(dir.join(DB_MAIN_FILE))
        .and_then(|file| file.take(PLAINTEXT_SQLITE_HEADER.len() as u64).read_to_end(&mut header));
    match read {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => true,
        Ok(_) => !header.is_empty() && header != PLAINTEXT_SQLITE_HEADER,
    }
}

fn auth_get_token_inner() -> Result<String, String> {
    keyring_entry("auth_token")?
        .get_password()
        .map_err(|e| e.to_string())
}

// --- Keychain commands ---

const ALLOWED_PROVIDERS: &[&str] = &["elefant-local", "openai", "anthropic"];

fn validate_provider(provider: &str) -> Result<(), String> {
    if !ALLOWED_PROVIDERS.contains(&provider) {
        return Err(format!("unknown provider: {}", provider));
    }
    Ok(())
}

/// Sync, like set_backend_mode: a key change in byok mode respawns the sidecar.
#[tauri::command]
fn store_api_key(app: AppHandle, state: State<'_, AppState>, provider: String, key: String) -> Result<(), String> {
    validate_provider(&provider)?;
    let entry_name = format!("byok_{}", provider);
    keyring_entry(&entry_name)?
        .set_password(&key)
        .map_err(|e| e.to_string())?;
    after_key_change(&state, &provider, KeyChange::Stored, || respawn_or_stop(&app))
}

/// Host-only: the raw key goes to the sidecar's spawn env, never across IPC.
fn read_api_key(provider: &str) -> Result<Option<String>, String> {
    validate_provider(provider)?;
    let entry_name = format!("byok_{}", provider);
    match keyring_entry(&entry_name)?.get_password() {
        Ok(k) => Ok(Some(k)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Whether the keychain holds a key for `provider`. The webview gets a
/// boolean only, never the secret.
#[tauri::command]
fn has_api_key(provider: String) -> Result<bool, String> {
    read_api_key(&provider).map(|key| key.is_some())
}

#[tauri::command]
fn delete_api_key(app: AppHandle, state: State<'_, AppState>, provider: String) -> Result<(), String> {
    validate_provider(&provider)?;
    let entry_name = format!("byok_{}", provider);
    match keyring_entry(&entry_name)?.delete_credential() {
        Ok(()) => {}
        Err(keyring::Error::NoEntry) => {}
        Err(e) => return Err(e.to_string()),
    }
    after_key_change(&state, &provider, KeyChange::Deleted, || respawn_or_stop(&app))
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum KeyChange {
    Stored,
    Deleted,
}

/// A byok sidecar holds the key it was spawned with, so a change to that key
/// must reach it: a stored key respawns it; a deleted key drops the host to
/// ollama — failing safe, never back to the old key — and respawns. Any
/// other provider, or any other mode, leaves the sidecar alone.
fn after_key_change(
    state: &AppState,
    provider: &str,
    change: KeyChange,
    respawn: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let mut mode = state.mode.lock().unwrap_or_else(|e| e.into_inner());
    if provider != BYOK_KEY_PROVIDER || *mode != BackendMode::Byok {
        return Ok(());
    }
    if change == KeyChange::Deleted {
        *mode = BackendMode::Ollama;
    }
    drop(mode);
    let done = match change {
        KeyChange::Stored => "Key saved",
        KeyChange::Deleted => "Key removed",
    };
    respawn().map_err(|e| format!("{}, but the local AI service didn't restart: {}", done, e))
}

/// Respawns the sidecar; if that fails, stops the running one rather than
/// leave it on a key that was changed or deleted.
fn respawn_or_stop(app: &AppHandle) -> Result<(), String> {
    spawn_sidecar(app).inspect_err(|_| kill_sidecar(&app.state::<AppState>()))
}

// --- Backend mode commands ---

#[tauri::command]
fn get_backend_mode(state: State<'_, AppState>) -> BackendMode {
    let mode = state.mode.lock().unwrap_or_else(|e| e.into_inner());
    mode.clone()
}

/// Sync, not async: spawn_sidecar uses block_on, which must not run inside
/// the async runtime.
#[tauri::command]
/// Ok(true) when the mode changed and the sidecar is restarting, Ok(false)
/// when it was already in that mode and nothing happened.
fn set_backend_mode(app: AppHandle, state: State<'_, AppState>, mode: String) -> Result<bool, String> {
    apply_mode(
        &state,
        selectable_mode(&mode, BYOK_SELECTABLE, PREMIUM_SELECTABLE)?,
        || spawn_sidecar(&app),
    )
}

/// v1 ships Ollama-only: BYOK and Premium are blocked in release builds.
/// Enforced here, not just in the webview.
const BYOK_SELECTABLE: bool = cfg!(debug_assertions);
const PREMIUM_SELECTABLE: bool = cfg!(debug_assertions);
const BYOK_NOT_SELECTABLE: &str = "Your own key mode is not available in this version.";

fn selectable_mode(
    mode: &str,
    byok_selectable: bool,
    premium_selectable: bool,
) -> Result<BackendMode, String> {
    match parse_mode(mode)? {
        BackendMode::Byok if !byok_selectable => Err(BYOK_NOT_SELECTABLE.to_string()),
        BackendMode::Premium if !premium_selectable => Err(PREMIUM_REQUIRED.to_string()),
        parsed => Ok(parsed),
    }
}

fn parse_mode(mode: &str) -> Result<BackendMode, String> {
    match mode {
        "ollama" => Ok(BackendMode::Ollama),
        "byok" => Ok(BackendMode::Byok),
        "premium" => Ok(BackendMode::Premium),
        other => Err(format!("unknown backend mode: {}", other)),
    }
}

/// Switches the host's mode and respawns the sidecar, which reads its mode
/// only from its spawn environment (decision on PR #66). A failed respawn
/// restores the previous mode: spawn_sidecar fails before it kills the running
/// sidecar, so host and sidecar still agree. Ok(false): already in that mode.
fn apply_mode(
    state: &AppState,
    requested: BackendMode,
    respawn: impl FnOnce() -> Result<(), String>,
) -> Result<bool, String> {
    let previous = {
        let mut current = state.mode.lock().unwrap_or_else(|e| e.into_inner());
        if *current == requested {
            return Ok(false);
        }
        std::mem::replace(&mut *current, requested)
    };
    respawn().map(|()| true).map_err(|e| {
        *state.mode.lock().unwrap_or_else(|e| e.into_inner()) = previous;
        e
    })
}

/// The sidecar's mode env. "premium" never reaches the sidecar; the BYOK key
/// is present only in byok mode. BYOK_API_KEY is always set, to "" outside
/// byok, because the shell Command inherits the host's environment and has no
/// env_remove: a key in the launching shell must not reach an ollama sidecar.
fn sidecar_mode_env(
    mode: &BackendMode,
    byok_key: Option<String>,
) -> Result<Vec<(&'static str, String)>, String> {
    match mode {
        BackendMode::Byok => {
            let key = byok_key.filter(|k| !k.is_empty()).ok_or(BYOK_KEY_MISSING)?;
            Ok(vec![
                ("RUMBLE_BACKEND_MODE", "byok".to_string()),
                ("BYOK_API_KEY", key),
            ])
        }
        BackendMode::Ollama | BackendMode::Premium => Ok(vec![
            ("RUMBLE_BACKEND_MODE", "ollama".to_string()),
            ("BYOK_API_KEY", String::new()),
        ]),
    }
}

// --- Sidecar lifecycle ---

/// TOCTOU: port may be reclaimed between bind and sidecar start.
/// Low risk — the sidecar's `PORT:` protocol confirms the actual port used.
async fn find_available_port() -> Result<u16, String> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("failed to bind for port discovery: {}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("failed to get local addr: {}", e))?
        .port();
    drop(listener);
    Ok(port)
}

async fn poll_health(http: &Client, port: u16, secret: &str) -> Result<(), String> {
    let url = format!("http://127.0.0.1:{}/health", port);
    for attempt in 1..=HEALTH_POLL_ATTEMPTS {
        tokio::time::sleep(std::time::Duration::from_millis(HEALTH_POLL_INTERVAL_MS)).await;
        match http.get(&url).header(SECRET_HEADER, secret).send().await {
            Ok(resp) if resp.status().is_success() => {
                log::info!("[sidecar] healthy on port {} (attempt {})", port, attempt);
                return Ok(());
            }
            _ => {
                if attempt == HEALTH_POLL_ATTEMPTS {
                    return Err(format!(
                        "sidecar health check failed after {} attempts on port {}",
                        HEALTH_POLL_ATTEMPTS, port
                    ));
                }
            }
        }
    }
    unreachable!()
}

/// Where the macOS sidecar lives, relative to the app bundle's Contents: a PyInstaller onedir
/// helper app sealed by the app's signature, so no library is unpacked to a temp folder (#157).
const MACOS_HELPER: &str = "Helpers/rumble-sidecar.app/Contents/MacOS/rumble-sidecar";

/// The helper beside the app executable `exe` (Contents/MacOS/<exe>).
fn bundled_helper(exe: &Path) -> Option<PathBuf> {
    Some(exe.parent()?.parent()?.join(MACOS_HELPER))
}

/// The sidecar command: the bundled helper on macOS, the externalBin elsewhere. A debug build
/// run outside a bundle (`pnpm tauri dev`) uses the onedir build in src-tauri/sidecar/dist.
fn sidecar_command(app: &AppHandle) -> Result<tauri_plugin_shell::process::Command, String> {
    if cfg!(target_os = "macos") {
        let exe = std::env::current_exe().map_err(|e| format!("failed to find the app executable: {}", e))?;
        let helper = bundled_helper(&exe).filter(|path| path.is_file());
        #[cfg(debug_assertions)]
        let helper = helper.or_else(|| {
            Some(Path::new(env!("CARGO_MANIFEST_DIR")).join("sidecar/dist").join(MACOS_HELPER.trim_start_matches("Helpers/")))
        });
        let helper = helper.ok_or("the app bundle has no sidecar helper")?;
        return Ok(app.shell().command(helper));
    }
    app.shell()
        .sidecar("rumble-sidecar")
        .map_err(|e| format!("failed to create sidecar command: {}", e))
}

/// Spawns the sidecar, recording why when it can't.
fn spawn_sidecar(app: &AppHandle) -> Result<(), String> {
    start_sidecar(app).inspect_err(|e| app.state::<AppState>().record_sidecar_failure(e.clone()))
}

fn start_sidecar(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();

    let mode = state.mode.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let byok_key = match mode {
        BackendMode::Byok => read_api_key(BYOK_KEY_PROVIDER)?,
        _ => None,
    };
    let byok_key_for_log = byok_key.clone().map(Zeroizing::new);
    let mode_env = sidecar_mode_env(&mode, byok_key)?;
    let local_env = startup_local_config_env(settings_path(app).and_then(|path| read_settings(&path)));

    // Find a free port synchronously via tauri's async runtime
    let port = tauri::async_runtime::block_on(find_available_port())?;

    let data_dir = sidecar_data_dir(app)?;
    std::fs::create_dir_all(&data_dir)
        .map_err(|e| format!("failed to create app data dir: {}", e))?;

    let (_, key_dir) = data_dirs(app)?;
    let db_key = database_key(&data_dir, &key_dir)?;
    let pidfile = data_dir.join(SIDECAR_PIDFILE);
    let sidecar_cmd = sidecar_command(app)?
        .args([
            "--port",
            &port.to_string(),
            "--data-dir",
            &data_dir.to_string_lossy(),
        ])
        // Passed via the environment rather than argv: command-line arguments
        // are visible to any process on the machine via `ps`, which would
        // defeat the point of the secret. `--secret` stays available for
        // manual dev runs.
        .env("RUMBLE_SIDECAR_SECRET", &state.secret)
        .env("RUMBLE_DB_KEY", db_key.key.as_str())
        // Only the real spawn path sets this. `pnpm dev:sidecar` and pytest never
        // do, so a closed/redirected stdin there can't be mistaken for the host
        // dying.
        .env("RUMBLE_SIDECAR_WATCH_STDIN", "1")
        .envs(mode_env)
        .envs(local_env);

    // Retire the old sidecar's reader and stop any existing sidecar BEFORE
    // spawning the replacement so two sidecars never contend for SQLCipher
    // rumble.db and sidecar.pid.
    let generation = state.next_sidecar_generation();
    kill_sidecar(&state);

    let (mut rx, child) = sidecar_cmd
        .spawn()
        .map_err(|e| format!("failed to spawn sidecar: {}", e))?;

    let pid = child.pid();
    let exited = std::sync::Arc::new((Mutex::new(false), std::sync::Condvar::new()));

    // Store the child process handle for graceful shutdown and cleanup
    {
        let mut sidecar_child = state.sidecar_child.lock().unwrap_or_else(|e| e.into_inner());
        *sidecar_child = Some(ManagedSidecar {
            child: Some(child),
            pid,
            exited: exited.clone(),
            pidfile,
        });
    }

    // Read stdout in a background task, looking for PORT: confirmation
    let port_clone = port;
    let http_clone = state.http.clone();
    let secret_clone = state.secret.clone();
    let state_handle = app.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        let mut port_confirmed = false;
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(line_bytes) => {
                    let line = String::from_utf8_lossy(&line_bytes);
                    let trimmed = line.trim();
                    if !port_confirmed {
                        if let Some(port_str) = trimmed.strip_prefix("PORT:") {
                            if let Ok(p) = port_str.parse::<u16>() {
                                log::info!("[sidecar] reported port {}", p);
                                match poll_health(&http_clone, p, &secret_clone).await {
                                    Ok(()) => {
                                        let st = state_handle.state::<AppState>();
                                        if st.set_port_if_current(generation, Some(p)) {
                                            log::info!("[sidecar] ready on port {}", p);
                                        }
                                        if db_key.sealed {
                                            retire_keychain_database_key(&db_key.key);
                                        }
                                        port_confirmed = true;
                                    }
                                    Err(e) => {
                                        log::error!("[sidecar] health check failed: {}", e);
                                        let st = state_handle.state::<AppState>();
                                        if let Some(managed) = st.fail_if_current(generation, SIDECAR_UNHEALTHY_MESSAGE.to_string()) {
                                            let _ = tauri::async_runtime::spawn_blocking(move || {
                                                stop_managed_sidecar(managed, SIDECAR_GRACEFUL_STOP_TIMEOUT);
                                            })
                                            .await;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                CommandEvent::Stderr(line_bytes) => {
                    log_sidecar_stderr(
                        &line_bytes,
                        &secret_clone,
                        &db_key.key,
                        byok_key_for_log.as_deref().map(String::as_str),
                    );
                }
                CommandEvent::Terminated(payload) => {
                    log::info!(
                        "[sidecar] terminated with code {:?}",
                        payload.code
                    );
                    signal_sidecar_exited(&exited);
                    state_handle.state::<AppState>().mark_terminated_if_current(generation, payload.code);
                    break;
                }
                _ => {}
            }
        }
        // Always unblock any waiter if the channel closed without a Terminated event.
        signal_sidecar_exited(&exited);
    });

    log::info!("[sidecar] spawned, waiting for port {} to become healthy", port_clone);
    Ok(())
}

fn signal_sidecar_exited(exited: &(Mutex<bool>, std::sync::Condvar)) {
    let mut done = exited.0.lock().unwrap_or_else(|e| e.into_inner());
    if !*done {
        *done = true;
        exited.1.notify_all();
    }
}

fn sidecar_exited_message(code: Option<i32>) -> String {
    match code {
        Some(code) => format!("{} (exit code {}). {}", SIDECAR_EXITED_MESSAGE, code, SIDECAR_EXITED_DETAILS),
        None => format!("{}. {}", SIDECAR_EXITED_MESSAGE, SIDECAR_EXITED_DETAILS),
    }
}

const SIDECAR_GRACEFUL_STOP_TIMEOUT: Duration = Duration::from_secs(5);
const SIDECAR_FORCE_WAIT_TIMEOUT: Duration = Duration::from_secs(1);

#[cfg(unix)]
const UNIX_SIGTERM: i32 = 15;

#[cfg(unix)]
fn unix_send_signal(pid: u32, sig: i32) -> std::io::Result<()> {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let pid = i32::try_from(pid)
        .ok()
        .filter(|&p| p > 0)
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid pid"))?;
    // SAFETY: `pid` is validated > 0 (never 0 or -1) and `sig` is a standard POSIX signal.
    let rc = unsafe { kill(pid, sig) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(unix)]
fn unix_process_alive(pid: u32) -> bool {
    match unix_send_signal(pid, 0) {
        Ok(()) => true,
        // EPERM (1) means the process exists even if owned differently; ESRCH means it is gone.
        Err(e) => e.raw_os_error() == Some(1),
    }
}

trait StoppableChild {
    fn pid(&self) -> u32;
    fn close_stdin(&mut self);
    fn has_exited(&mut self) -> bool;
    fn wait_exited(&mut self, timeout: Duration) -> bool;
    fn force_kill(&mut self);
}

impl StoppableChild for ManagedSidecar {
    fn pid(&self) -> u32 {
        self.pid
    }

    fn close_stdin(&mut self) {
        // Dropping CommandChild closes its stdin pipe, which triggers the sidecar's
        // stdin EOF watcher (_watch_stdin_for_eof) for clean lifespan shutdown.
        let _ = self.child.take();
    }

    fn has_exited(&mut self) -> bool {
        *self.exited.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn wait_exited(&mut self, timeout: Duration) -> bool {
        let guard = self.exited.0.lock().unwrap_or_else(|e| e.into_inner());
        let (guard, _) = self
            .exited
            .1
            .wait_timeout_while(guard, timeout, |exited| !*exited)
            .unwrap_or_else(|e| e.into_inner());
        *guard
    }

    fn force_kill(&mut self) {
        if let Some(child) = self.child.take() {
            let _ = child.kill();
            return;
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let _ = std::process::Command::new("taskkill")
                .args(["/PID", &self.pid.to_string(), "/T", "/F"])
                .creation_flags(CREATE_NO_WINDOW)
                .status();
        }
    }
}

/// Removes `pidfile` only when its recorded PID matches `dead_pid`, so a sibling
/// Rumble instance's pidfile is never unlinked.
fn remove_stale_pidfile(pidfile: Option<&Path>, dead_pid: u32) {
    let Some(path) = pidfile else { return };
    let recorded = std::fs::read_to_string(path)
        .ok()
        .and_then(|text| text.trim().parse::<u32>().ok());
    if recorded == Some(dead_pid) {
        if let Err(e) = remove_if_present(path) {
            log::warn!("[sidecar] failed to remove stale pidfile {}: {}", path.display(), e);
        }
    }
}

/// Stops `child` gracefully so FastAPI's lifespan `finally:` can close SQLCipher
/// and remove `sidecar.pid`. Escalates to SIGKILL / TerminateProcess only if the
/// process does not exit within `graceful_timeout`, and cleans up a stale
/// `sidecar.pid` once the process is confirmed dead.
fn stop_child_gracefully(
    child: &mut impl StoppableChild,
    pidfile: Option<&Path>,
    graceful_timeout: Duration,
) -> bool {
    let pid = child.pid();
    if child.has_exited() {
        remove_stale_pidfile(pidfile, pid);
        return true;
    }

    #[cfg(unix)]
    {
        if let Err(e) = unix_send_signal(pid, UNIX_SIGTERM) {
            log::warn!("[sidecar] failed to send SIGTERM to pid {}: {}", pid, e);
        }
    }
    #[cfg(windows)]
    {
        child.close_stdin();
    }

    if child.wait_exited(graceful_timeout) {
        log::info!("[sidecar] pid {} exited cleanly", pid);
        remove_stale_pidfile(pidfile, pid);
        return true;
    }

    log::warn!(
        "[sidecar] pid {} did not exit within {:?}; forcing termination",
        pid,
        graceful_timeout
    );
    child.force_kill();
    let exited = child.wait_exited(SIDECAR_FORCE_WAIT_TIMEOUT);
    let confirmed_dead = exited || {
        #[cfg(unix)]
        {
            !unix_process_alive(pid)
        }
        #[cfg(not(unix))]
        {
            false
        }
    };
    if confirmed_dead {
        remove_stale_pidfile(pidfile, pid);
    }
    confirmed_dead
}

fn stop_managed_sidecar(mut managed: ManagedSidecar, graceful_timeout: Duration) {
    let pidfile = managed.pidfile.clone();
    stop_child_gracefully(&mut managed, Some(&pidfile), graceful_timeout);
}

fn kill_sidecar(state: &AppState) {
    let managed = {
        let mut child = state.sidecar_child.lock().unwrap_or_else(|e| e.into_inner());
        child.take()
    };
    {
        let mut port = state.sidecar_port.lock().unwrap_or_else(|e| e.into_inner());
        *port = None;
    }
    if let Some(managed) = managed {
        log::info!("[sidecar] shutting down gracefully (pid {})", managed.pid);
        stop_managed_sidecar(managed, SIDECAR_GRACEFUL_STOP_TIMEOUT);
    }
}

#[tauri::command]
async fn restart_sidecar(app: AppHandle) -> Result<(), String> {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || spawn_sidecar(&handle))
        .await
        .map_err(|e| e.to_string())
        .and_then(|r| r)
}

// --- Local data lifecycle ---

/// The sidecar's SQLite files, placed in this order by a migration so that
/// `rumble.db` arriving last means the copy is complete.
const DB_FILES: &[&str] = &["rumble.db-wal", "rumble.db-shm", "rumble.db"];
const DB_MAIN_FILE: &str = "rumble.db";
/// Without `rumble.db` beside them, these in the new dir can only be a failed migration's.
const DB_SIDE_FILES: &[&str] = &["rumble.db-wal", "rumble.db-shm"];
/// Written by the sidecar once its database is open, removed after it closes (app.py lifespan).
const SIDECAR_PIDFILE: &str = "sidecar.pid";
/// In the names of a migration's copies until they are renamed into place.
const MIGRATION_TEMP_MARKER: &str = ".migrating-";
const SIDECAR_STOP_TIMEOUT: Duration = Duration::from_secs(10);
const SIDECAR_STOP_POLL: Duration = Duration::from_millis(100);
const SIDECAR_STOP_TIMEOUT_MESSAGE: &str =
    "Rumble couldn't stop its local service. Quit and reopen Rumble, then try again.";
const SIDECAR_STARTING_MESSAGE: &str = "Rumble's local service is still starting. Try again in a moment.";
const SIDECAR_PIDFILE_MISSING_MESSAGE: &str = "Another Rumble instance may be using your local data. \
     Close it, restart Rumble, then try again.";
const DB_KEY_MISSING_MESSAGE: &str = "Rumble can't open your saved chats and reviews: their encryption key \
     is missing from the system keychain. Restore the keychain from a backup, or delete your local data \
     in Settings to start again.";
const DB_KEY_UNREADABLE_MESSAGE: &str = "Rumble couldn't read its encryption key from the keychain. \
     Quit and reopen Rumble, and click Always Allow if macOS asks. Settings → Open logs folder has the details.";
/// The first bytes of an unencrypted SQLite database (an encrypted one's are random).
const PLAINTEXT_SQLITE_HEADER: &[u8; 16] = b"SQLite format 3\0";
const SIDECAR_UNHEALTHY_MESSAGE: &str =
    "Rumble's local service started but didn't answer. Settings → Open logs folder has the details.";
const SIDECAR_EXITED_MESSAGE: &str = "Rumble's local service stopped";
const SIDECAR_EXITED_DETAILS: &str = "Settings → Open logs folder has the details.";
const SIDECAR_RESTART_FAILED_MESSAGE: &str =
    "Your local data was deleted, but Rumble's local service didn't restart. Quit and reopen Rumble.";

#[derive(Debug, PartialEq)]
enum Migration {
    /// Same directory (macOS, Linux), or nothing at the old one.
    NotNeeded,
    /// Both directories hold a database: left alone, never merged.
    BothPresent,
    /// `files` now live in the new dir; `left_behind` couldn't be removed from the old one.
    Copied { files: Vec<&'static str>, left_behind: Vec<String> },
}

/// Copies the sidecar's database from `old` to `new` when `old` has one and `new`
/// doesn't, and only once the copy is complete removes it from `old`: until then
/// `old` is never touched, so any failure leaves it whole for the sidecar to use.
/// Keyed on the database file, not the directory: on Windows WebView2 creates its
/// own folder under the local data dir before setup runs.
fn migrate_data_dir(old: &Path, new: &Path) -> Result<Migration, String> {
    if old == new || !old.join(DB_MAIN_FILE).is_file() {
        return Ok(Migration::NotNeeded);
    }
    if new.join(DB_MAIN_FILE).is_file() {
        return Ok(Migration::BothPresent);
    }
    std::fs::create_dir_all(new).map_err(|e| format!("failed to create {}: {}", new.display(), e))?;
    // A WAL left here by an earlier failed run would be replayed over the database we copy in.
    for name in DB_SIDE_FILES {
        remove_if_present(&new.join(name))?;
    }
    remove_migration_temps(new)?;

    let files: Vec<&'static str> = DB_FILES.iter().copied().filter(|n| old.join(n).is_file()).collect();
    if let Err(e) = copy_into_place(old, new, &files) {
        let _ = remove_migration_temps(new);
        for name in DB_SIDE_FILES {
            let _ = remove_if_present(&new.join(name));
        }
        return Err(e);
    }

    // The database first: once it is gone the old dir can never be migrated again.
    let mut left_behind = Vec::new();
    if let Err(e) = remove_if_present(&old.join(DB_MAIN_FILE)) {
        left_behind.push(e);
    } else {
        for name in DB_SIDE_FILES.iter().chain(std::iter::once(&SIDECAR_PIDFILE)) {
            if let Err(e) = remove_if_present(&old.join(name)) {
                left_behind.push(e);
            }
        }
    }
    Ok(Migration::Copied { files, left_behind })
}

/// Copies every file to a temp name in `new` (a copy works across volumes; the roaming
/// profile can be redirected), then renames each into place in DB_FILES order.
fn copy_into_place(old: &Path, new: &Path, files: &[&str]) -> Result<(), String> {
    let mut temps = Vec::new();
    for name in files {
        let temp = new.join(format!("{}{}{}", name, MIGRATION_TEMP_MARKER, Uuid::new_v4()));
        std::fs::copy(old.join(name), &temp)
            .map_err(|e| format!("failed to copy {}: {}", old.join(name).display(), e))?;
        temps.push((temp, new.join(name)));
    }
    for (temp, dest) in temps {
        std::fs::rename(&temp, &dest).map_err(|e| format!("failed to place {}: {}", dest.display(), e))?;
    }
    Ok(())
}

fn remove_if_present(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("failed to delete {}: {}", path.display(), e)),
    }
}

fn remove_migration_temps(dir: &Path) -> Result<(), String> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        if entry.file_name().to_string_lossy().contains(MIGRATION_TEMP_MARKER) {
            remove_if_present(&entry.path())?;
        }
    }
    Ok(())
}

/// The directory a sidecar spawned now runs against: the old one only while a
/// migration out of it has not succeeded.
fn active_data_dir(old: &Path, new: &Path) -> PathBuf {
    if old != new && old.join(DB_MAIN_FILE).is_file() && !new.join(DB_MAIN_FILE).is_file() {
        old.to_path_buf()
    } else {
        new.to_path_buf()
    }
}

#[tauri::command]
fn data_dir(app: AppHandle) -> Result<String, String> {
    let (old, new) = data_dirs(&app)?;
    Ok(active_data_dir(&old, &new).to_string_lossy().into_owned())
}

/// The data directory the sidecar uses: the local (non-roaming) app data dir,
/// after migrating a database left in the roaming one by earlier builds (#57).
/// If the migration fails, the old directory is used so the data isn't orphaned.
fn sidecar_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let (old, new) = data_dirs(app)?;
    match migrate_data_dir(&old, &new) {
        Ok(Migration::NotNeeded) => {}
        Ok(Migration::Copied { files, left_behind }) => {
            log::info!("[data] migrated {:?} from {} to {}", files, old.display(), new.display());
            for e in left_behind {
                log::error!("[data] the old copy stays in {}: {}", old.display(), e);
            }
        }
        Ok(Migration::BothPresent) => log::error!(
            "[data] databases found in both {} and {}; using the latter, leaving the former untouched",
            old.display(),
            new.display()
        ),
        Err(e) => log::error!("[data] migration failed, staying in {}: {}", old.display(), e),
    }
    Ok(active_data_dir(&old, &new))
}

/// (roaming app data dir used by earlier builds, local app data dir used now)
fn data_dirs(app: &AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let old = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("failed to resolve app data dir: {}", e))?;
    let new = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("failed to resolve app local data dir: {}", e))?;
    Ok((old, new))
}

/// Removes the sidecar's database files, pidfile and any migration temps from `dir`;
/// other files are left alone.
fn delete_local_data_files(dir: &Path) -> Result<(), String> {
    for name in DB_FILES.iter().chain(std::iter::once(&SIDECAR_PIDFILE)) {
        remove_if_present(&dir.join(name))?;
    }
    remove_migration_temps(dir)
}

/// Waits up to `timeout` for the sidecar to remove its pidfile, which it does only
/// after closing the database.
async fn wait_for_sidecar_exit(pidfile: &Path, timeout: Duration) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    while pidfile.exists() {
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(SIDECAR_STOP_POLL).await;
    }
    true
}

/// Whether delete-all may stop the sidecar: only once it is running (`port_known`: the
/// host records the port after PORT:, which follows the pidfile write) and its pidfile
/// is there to wait on. A missing pidfile beside a running sidecar means another
/// instance on this data dir overwrote it and then removed it on exit, so its absence
/// would no longer mean "database closed". When no sidecar may hold the database (it
/// refused to start, e.g. a missing database key, exited, or was stopped unhealthy) there
/// is nothing to stop: the delete still waits for a pidfile a just-stopped sidecar may
/// not have removed yet.
fn check_ready_to_delete(sidecar_may_hold_db: bool, port_known: bool, pidfile: &Path) -> Result<(), String> {
    if !sidecar_may_hold_db {
        return Ok(());
    }
    if !port_known {
        return Err(SIDECAR_STARTING_MESSAGE.to_string());
    }
    if !pidfile.is_file() {
        return Err(SIDECAR_PIDFILE_MISSING_MESSAGE.to_string());
    }
    Ok(())
}

/// Deletes the local data in `dirs` once the sidecar has let go of `pidfile`, and
/// nothing at all if it doesn't within `timeout`: deleting under a live SQLite
/// connection could let its close unlink the next sidecar's WAL by path.
async fn delete_after_sidecar_exit(pidfile: &Path, dirs: &[&Path], timeout: Duration) -> Result<(), String> {
    if !wait_for_sidecar_exit(pidfile, timeout).await {
        return Err(SIDECAR_STOP_TIMEOUT_MESSAGE.to_string());
    }
    for dir in dirs {
        delete_local_data_files(dir)?;
    }
    Ok(())
}

/// Returns Ok(true) once chats, messages and jobs are deleted, Ok(false) when the
/// user cancelled the confirmation (nothing is touched).
///
/// Assumes one Rumble instance per data dir: a second one (`pnpm tauri dev` beside
/// the packaged app) keeps its own connection open, which the dialog asks the user
/// to close first.
#[tauri::command]
async fn delete_all_local_data(app: AppHandle) -> Result<bool, String> {
    let confirmed = app
        .dialog()
        .message(
            "This permanently deletes every chat, message, and document review, draft and research job \
             stored by Rumble on this device, including the document text inside them.\n\n\
             Close any other Rumble windows first.\n\n\
             Not affected: API keys in the system keychain, .docx files you exported, and Ollama's models.",
        )
        .title("Delete all local data?")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Delete everything".to_string(),
            "Cancel".to_string(),
        ))
        .blocking_show();
    if !confirmed {
        return Ok(false);
    }

    let state = app.state::<AppState>();
    let (old, new) = data_dirs(&app)?;
    let active = active_data_dir(&old, &new);
    let port_known = state.sidecar_port.lock().unwrap_or_else(|e| e.into_inner()).is_some();
    check_ready_to_delete(state.may_hold_database(), port_known, &active.join(SIDECAR_PIDFILE))?;
    let handle_for_kill = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = handle_for_kill.state::<AppState>();
        kill_sidecar(&state);
    })
    .await
    .map_err(|e| e.to_string())?;
    // The old dir too, so a database left there can't be migrated back in.
    let deleted = delete_after_sidecar_exit(&active.join(SIDECAR_PIDFILE), &[&new, &old], SIDECAR_STOP_TIMEOUT).await;

    // spawn_sidecar blocks on the runtime, which panics on an async worker thread.
    let handle = app.clone();
    let restarted = tauri::async_runtime::spawn_blocking(move || spawn_sidecar(&handle))
        .await
        .map_err(|e| e.to_string())
        .and_then(|r| r);

    match (deleted, restarted) {
        (Err(e), _) => Err(e),
        (Ok(()), Err(e)) => {
            log::error!("[sidecar] failed to restart after deleting local data: {}", e);
            Err(SIDECAR_RESTART_FAILED_MESSAGE.to_string())
        }
        (Ok(()), Ok(())) => Ok(true),
    }
}

#[tauri::command]
async fn sidecar_status(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let mut status = sidecar_status_value(&state.http, state.sidecar_port(), &state.secret).await;
    let (phase, error) = state.sidecar_phase();
    status["state"] = phase.into();
    status["error"] = error.into();
    Ok(status)
}

/// The status payload: whether a sidecar port is published and, if so, its
/// /health body. /health is asked with the shared secret, without which the
/// sidecar answers 401 (#69).
async fn sidecar_status_value(http: &Client, port: Option<u16>, secret: &str) -> serde_json::Value {
    let mut result = serde_json::json!({
        "running": port.is_some(),
        "port": port,
    });
    if let Some(p) = port {
        let url = format!("http://127.0.0.1:{}/health", p);
        match http.get(&url).header(SECRET_HEADER, secret).send().await {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(body) = resp.json::<serde_json::Value>().await {
                    result["health"] = body;
                }
            }
            _ => {
                result["health"] = serde_json::json!({"status": "unreachable"});
            }
        }
    }
    result
}

/// Brings the running instance forward when the user launches Rumble again.
fn focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

// --- Tray icon ---

// The same dispatcher serves the native menu and the headless action tests.
fn dispatch_tray_action(
    id: &str,
    show: impl FnOnce(),
    hide: impl FnOnce(),
    quit: impl FnOnce(i32),
) {
    match id {
        "show" => show(),
        "hide" => hide(),
        "quit" => quit(0),
        _ => {}
    }
}

fn resolve_tray_icon(app: &AppHandle) -> Option<Image<'static>> {
    Image::from_bytes(include_bytes!("../icons/icon.png"))
        .ok()
        .or_else(|| {
            if cfg!(debug_assertions) {
                app.path()
                    .resolve("icons/icon.png", BaseDirectory::Resource)
                    .ok()
                    .and_then(|path| Image::from_path(path).ok())
            } else {
                app.default_window_icon()
                    .map(|icon| icon.clone().to_owned())
            }
        })
}

// --- Document export ---

/// Writes to `dest` atomically. `write` receives a handle to a fresh, uniquely
/// named, dot-prefixed temp file created in `dest`'s own directory; the temp
/// file is synced and renamed onto `dest` only once `write` returns `Ok`.
/// A rename within one filesystem is atomic, so a reader never observes a
/// partial file. On failure before the rename, the temp file is removed and
/// `dest` is left untouched. On Unix the directory is synced after the rename;
/// if that sync fails, an error is returned but `dest` already holds the new file.
fn write_atomically(
    dest: &Path,
    write: impl FnOnce(&std::fs::File) -> Result<(), String>,
) -> Result<(), String> {
    write_atomically_with(dest, std::fs::OpenOptions::new(), write)
}

/// Readable by its owner only (0600) on Unix from the moment the temp file exists.
#[cfg(unix)]
const SECRET_FILE_MODE: u32 = 0o600;

/// `write_atomically` for a file holding key material.
fn write_secret_atomically(
    dest: &Path,
    write: impl FnOnce(&std::fs::File) -> Result<(), String>,
) -> Result<(), String> {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut options = std::fs::OpenOptions::new();
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, SECRET_FILE_MODE);
    write_atomically_with(dest, options, write)
}

fn write_atomically_with(
    dest: &Path,
    mut options: std::fs::OpenOptions,
    write: impl FnOnce(&std::fs::File) -> Result<(), String>,
) -> Result<(), String> {
    let dir = dest.parent().unwrap_or_else(|| Path::new("."));
    let temp_name = format!(
        ".{}.{}.tmp",
        dest.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("export"),
        Uuid::new_v4()
    );
    let temp_path = dir.join(temp_name);

    let file = options
        .write(true)
        .create_new(true)
        .open(&temp_path)
        .map_err(|e| format!("failed to create temp file: {}", e))?;
    let result = write(&file).and_then(|()| {
        file.sync_all()
            .map_err(|e| format!("failed to sync temp file: {}", e))
    });
    drop(file);

    if let Err(e) = result {
        let _ = std::fs::remove_file(&temp_path);
        return Err(e);
    }

    std::fs::rename(&temp_path, dest).map_err(|e| {
        let _ = std::fs::remove_file(&temp_path);
        format!("failed to finalize export: {}", e)
    })?;

    #[cfg(unix)]
    std::fs::File::open(dir)
        .and_then(|directory| directory.sync_all())
        .map_err(|e| format!("failed to sync export directory: {}", e))?;

    Ok(())
}

fn record_exported_docx(state: &AppState, path: PathBuf) {
    *state
        .last_exported_docx
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some(path);
}

fn validate_exported_docx_path(path: &Path) -> Result<(), String> {
    let is_docx = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("docx"));
    if !is_docx {
        return Err("Only exported Word (.docx) documents can be opened.".to_string());
    }
    let meta = std::fs::symlink_metadata(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => {
            "The exported Word document could not be found. Export it again to open it.".to_string()
        }
        _ => format!("Couldn't access the exported Word document: {}", e),
    })?;
    if !meta.is_file() {
        return Err("The exported Word document path is not a regular file.".to_string());
    }
    Ok(())
}

fn resolve_exported_docx_for_open(state: &AppState) -> Result<PathBuf, String> {
    let path = state
        .last_exported_docx
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .ok_or_else(|| "Export a draft to Word before opening it.".to_string())?;
    validate_exported_docx_path(&path)?;
    Ok(path)
}

#[tauri::command]
/// Returns Ok(true) when a file was written, Ok(false) when the user cancelled
/// the save dialog. The caller needs to tell those apart -- reporting success for
/// a cancelled save means toasting "exported" for a file that never existed.
async fn export_draft_docx(
    app: AppHandle,
    state: State<'_, AppState>,
    text: String,
    title: Option<String>,
) -> Result<bool, String> {
    let default_name = docx_export::suggested_docx_filename(title.as_deref(), &text);
    let path = app
        .dialog()
        .file()
        .add_filter("Word Document", &["docx"])
        .set_file_name(&default_name)
        .blocking_save_file();

    let Some(path) = path else {
        // User cancelled the dialog -- not an error, but not a write either.
        return Ok(false);
    };

    let path = path
        .into_path()
        .map_err(|e| format!("invalid save path: {}", e))?;

    let bytes = docx_export::markdown_to_docx_bytes(&text)?;
    write_atomically(&path, |mut file| {
        std::io::Write::write_all(&mut file, &bytes)
            .map_err(|e| format!("failed to write docx: {}", e))
    })?;

    record_exported_docx(&state, path);
    Ok(true)
}

const EXPORT_JOB_ID_HEADER: &str = "X-Rumble-Job-Id";
const EXPORT_AUTHOR_HEADER: &str = "X-Rumble-Author";
const EXPORT_FINDINGS_HEADER: &str = "X-Rumble-Findings";
const COMMENTS_ADDED_HEADER: &str = "X-Rumble-Comments-Added";
const COMMENTS_ANCHORED_HEADER: &str = "X-Rumble-Comments-Anchored";
const COMMENTS_FALLBACK_HEADER: &str = "X-Rumble-Comments-Fallback";
const REVIEW_EXPORT_TIMEOUT_SECS: u64 = 120;
const REVIEW_EXPORT_TIMEOUT_MESSAGE: &str =
    "Exporting margin comments took too long. Try again with a smaller document.";
const DOCX_MIME_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

#[derive(Debug, Clone, PartialEq, Eq)]
struct SidecarReviewDocxExport {
    bytes: Vec<u8>,
    comments_added: u32,
    anchored_count: u32,
    fallback_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ReviewDocxExportResult {
    saved: bool,
    comments_added: u32,
    anchored_count: u32,
    fallback_count: u32,
}

fn suggested_reviewed_docx_filename(raw_filename: &str) -> String {
    let basename = raw_filename
        .trim()
        .rsplit(['/', '\\'])
        .find(|segment| !segment.is_empty())
        .unwrap_or("");
    let stem = docx_export::sanitize_filename_stem(basename)
        .unwrap_or_else(|| "document".to_string());
    format!("{stem}-reviewed.docx")
}

/// Validates a review job identifier before interpolating it into a sidecar URL path segment.
fn is_valid_job_id(job_id: &str) -> bool {
    !job_id.is_empty()
        && job_id.len() <= 128
        && job_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn decode_optional_header(
    request: &tauri::ipc::Request<'_>,
    name: &str,
) -> Result<Option<String>, String> {
    let Some(raw) = request.headers().get(name) else {
        return Ok(None);
    };
    let raw_str = raw
        .to_str()
        .map_err(|_| format!("invalid header encoding for {name}"))?;
    let decoded = percent_decode_str(raw_str)
        .decode_utf8()
        .map(|s| s.into_owned())
        .map_err(|_| format!("invalid header UTF-8 for {name}"))?;
    if decoded.is_empty() {
        Ok(None)
    } else {
        Ok(Some(decoded))
    }
}

fn parse_u32_header(headers: &reqwest::header::HeaderMap, name: &str) -> u32 {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u32>().ok())
        .unwrap_or(0)
}

/// Posts a `.docx` copy to the sidecar's review margin-comment export endpoint
/// (`POST /review/{job_id}/export-docx` or `POST /review/export-docx`) as multipart
/// form data, returning the annotated `.docx` bytes and `X-Rumble-Comments-*` counts.
async fn post_review_export_docx_multipart(
    http: &Client,
    sidecar_url: &str,
    secret: &str,
    job_id: Option<&str>,
    filename: &str,
    data: Vec<u8>,
    findings_json: Option<&str>,
    author: Option<&str>,
    timeout: Duration,
) -> Result<SidecarReviewDocxExport, String> {
    if data.is_empty() {
        return Err("The uploaded Word document is empty.".to_string());
    }
    if data.len() > MAX_UPLOAD_BYTES {
        return Err(format!(
            "This file is larger than the {MAX_UPLOAD_MB} MB upload limit."
        ));
    }

    let endpoint = match job_id {
        Some(id) => {
            if !is_valid_job_id(id) {
                return Err("invalid review job id".to_string());
            }
            format!("{sidecar_url}/review/{id}/export-docx")
        }
        None => {
            if findings_json.is_none() {
                return Err("missing review job id or findings".to_string());
            }
            format!("{sidecar_url}/review/export-docx")
        }
    };

    let part = reqwest::multipart::Part::bytes(data)
        .file_name(filename.to_string())
        .mime_str(DOCX_MIME_TYPE)
        .map_err(|_| "Word export failed".to_string())?;
    let mut form = reqwest::multipart::Form::new().part("file", part);
    if let Some(findings) = findings_json {
        form = form.text("findings", findings.to_string());
    }
    if let Some(author_name) = author.map(str::trim).filter(|s| !s.is_empty()) {
        form = form.text("author", author_name.to_string());
    }

    let response = http
        .post(&endpoint)
        .header(SECRET_HEADER, secret)
        .multipart(form)
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                REVIEW_EXPORT_TIMEOUT_MESSAGE.to_string()
            } else {
                "could not reach the sidecar".to_string()
            }
        })?;

    let status = response.status();
    if status.is_success() {
        let headers = response.headers().clone();
        let comments_added = parse_u32_header(&headers, COMMENTS_ADDED_HEADER);
        let anchored_count = parse_u32_header(&headers, COMMENTS_ANCHORED_HEADER);
        let fallback_count = parse_u32_header(&headers, COMMENTS_FALLBACK_HEADER);
        let bytes = response
            .bytes()
            .await
            .map_err(|_| "Word export failed".to_string())?
            .to_vec();
        if bytes.is_empty() {
            return Err("Word export failed".to_string());
        }
        return Ok(SidecarReviewDocxExport {
            bytes,
            comments_added,
            anchored_count,
            fallback_count,
        });
    }

    if matches!(status.as_u16(), 404 | 409 | 413 | 422) {
        let value: serde_json::Value = response
            .json()
            .await
            .map_err(|_| "Word export failed".to_string())?;
        let detail = value
            .get("detail")
            .and_then(|v| v.as_str())
            .unwrap_or("Word export failed");
        return Err(detail.to_string());
    }

    Err("Word export failed".to_string())
}

#[tauri::command]
/// Calls the local sidecar to annotate a copy of the reviewed `.docx` with native
/// Word OOXML margin comments, saves it atomically via the native Save dialog with a
/// suggested `<stem>-reviewed.docx` name, and pins the written path in host state so
/// `open_exported_docx` can open it safely without accepting paths from the webview.
async fn export_review_docx(
    app: AppHandle,
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<ReviewDocxExportResult, String> {
    let raw_filename = request
        .headers()
        .get(EXTRACT_FILENAME_HEADER)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "missing filename header".to_string())?;
    let filename = decode_filename(raw_filename)?;
    let job_id = decode_optional_header(&request, EXPORT_JOB_ID_HEADER)?;
    let findings = decode_optional_header(&request, EXPORT_FINDINGS_HEADER)?;
    let author = decode_optional_header(&request, EXPORT_AUTHOR_HEADER)?;

    if let Some(ref id) = job_id {
        if !is_valid_job_id(id) {
            return Err("invalid review job id".to_string());
        }
    } else if findings.is_none() {
        return Err("missing review job id or findings".to_string());
    }

    let data = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        _ => return Err("expected a raw file body".to_string()),
    };
    if data.is_empty() {
        return Err("The uploaded Word document is empty.".to_string());
    }
    if data.len() > MAX_UPLOAD_BYTES {
        return Err(format!(
            "This file is larger than the {MAX_UPLOAD_MB} MB upload limit."
        ));
    }

    let sidecar_url = state.sidecar_url("")?;

    let default_name = suggested_reviewed_docx_filename(&filename);
    let path = app
        .dialog()
        .file()
        .add_filter("Word Document", &["docx"])
        .set_file_name(&default_name)
        .blocking_save_file();

    let Some(path) = path else {
        return Ok(ReviewDocxExportResult {
            saved: false,
            comments_added: 0,
            anchored_count: 0,
            fallback_count: 0,
        });
    };

    let path = path
        .into_path()
        .map_err(|e| format!("invalid save path: {}", e))?;

    let exported = post_review_export_docx_multipart(
        &state.http,
        &sidecar_url,
        &state.secret,
        job_id.as_deref(),
        &filename,
        data,
        findings.as_deref(),
        author.as_deref(),
        Duration::from_secs(REVIEW_EXPORT_TIMEOUT_SECS),
    )
    .await?;

    write_atomically(&path, |mut file| {
        std::io::Write::write_all(&mut file, &exported.bytes)
            .map_err(|e| format!("failed to write docx: {}", e))
    })?;

    record_exported_docx(&state, path);
    Ok(ReviewDocxExportResult {
        saved: true,
        comments_added: exported.comments_added,
        anchored_count: exported.anchored_count,
        fallback_count: exported.fallback_count,
    })
}

#[tauri::command]
/// Opens only the last `.docx` file written by `export_draft_docx` or
/// `export_review_docx` in this session via the system default handler. Takes
/// no path from the webview, so arbitrary paths can never be opened.
fn open_exported_docx(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let path = resolve_exported_docx_for_open(&state)?;
    app.opener()
        .open_path(path.to_string_lossy().into_owned(), None::<&str>)
        .map_err(|e| format!("Couldn't open the exported Word document: {}", e))
}

// --- Settings ---

#[tauri::command]
async fn pick_templates_folder(app: AppHandle) -> Result<Option<String>, String> {
    let Some(path) = app.dialog().file().blocking_pick_folder() else {
        return Ok(None);
    };
    let path = path
        .into_path()
        .map_err(|e| format!("invalid templates folder path: {}", e))?;
    let folder = path.to_string_lossy().into_owned();
    let settings_file = settings_path(&app)?;
    let folder_to_save = folder.clone();
    tauri::async_runtime::spawn_blocking(move || save_templates_folder_to(&settings_file, &folder_to_save))
        .await
        .map_err(|e| e.to_string())??;
    Ok(Some(folder))
}

/// Lives in app_local_data_dir, not app_data_dir: on Windows the latter is the
/// roaming profile, and briefcase and resource names can be client-matter names.
const SETTINGS_FILE_NAME: &str = "settings.json";

type Settings = serde_json::Map<String, serde_json::Value>;

enum StoredSettings {
    Missing,
    Valid(Settings),
    /// Present but not a JSON object: kept aside on the next save, never overwritten.
    Corrupt(String),
}

fn settings_path_in(dir: &Path) -> PathBuf {
    dir.join(SETTINGS_FILE_NAME)
}

/// An unreadable file (permissions, a directory in the way) is an error; bytes
/// that don't parse as a JSON object, invalid UTF-8 included, are `Corrupt`.
fn read_stored_settings(path: &Path) -> Result<StoredSettings, String> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(StoredSettings::Missing),
        Err(e) => return Err(format!("failed to read {}: {}", path.display(), e)),
    };
    Ok(match serde_json::from_slice(&bytes) {
        Ok(settings) => StoredSettings::Valid(settings),
        Err(e) => StoredSettings::Corrupt(format!("failed to parse {}: {}", path.display(), e)),
    })
}

/// A missing file is "nothing saved yet". A corrupt one is an error, never a
/// silent reset to defaults.
fn read_settings(path: &Path) -> Result<Option<Settings>, String> {
    match read_stored_settings(path)? {
        StoredSettings::Missing => Ok(None),
        StoredSettings::Valid(settings) => Ok(Some(settings)),
        StoredSettings::Corrupt(e) => Err(e),
    }
}

fn read_or_rotate_corrupt_settings(path: &Path) -> Result<(Settings, Option<PathBuf>), String> {
    match read_stored_settings(path)? {
        StoredSettings::Missing => Ok((Settings::new(), None)),
        StoredSettings::Valid(stored) => Ok((stored, None)),
        StoredSettings::Corrupt(_) => {
            // The uuid keeps two corrupt saves within one second from overwriting each other's aside.
            let aside = path.with_file_name(format!(
                "{}.corrupt-{}-{}",
                SETTINGS_FILE_NAME,
                chrono::Utc::now().format("%Y%m%dT%H%M%SZ"),
                Uuid::new_v4().simple()
            ));
            std::fs::rename(path, &aside)
                .map_err(|e| format!("couldn't move the unreadable file aside: {}", e))?;
            Ok((Settings::new(), Some(aside)))
        }
    }
}

/// Strips any webview-supplied `workspace.templatesPath` and preserves the
/// host-persisted value from `stored`, so only the native folder picker can
/// grant template directory access.
fn merge_settings_preserving_templates_path(stored: &mut Settings, mut incoming: Settings) {
    let preserved_templates_path = stored
        .get("workspace")
        .and_then(|w| w.as_object())
        .and_then(|w| w.get("templatesPath"))
        .cloned();

    if let Some(workspace) = incoming.get_mut("workspace") {
        if let Some(obj) = workspace.as_object_mut() {
            obj.remove("templatesPath");
            if let Some(preserved) = preserved_templates_path {
                obj.insert("templatesPath".to_string(), preserved);
            }
        } else {
            incoming.remove("workspace");
        }
    }

    stored.extend(incoming);
}

/// Host-only persistence for the templates folder picked via the native dialog.
fn save_templates_folder_to(path: &Path, folder: &str) -> Result<Option<PathBuf>, String> {
    let context = |e: String| format!("couldn't save settings to {}: {}", path.display(), e);
    let (mut settings, aside) = read_or_rotate_corrupt_settings(path).map_err(context)?;
    let workspace = settings
        .entry("workspace".to_string())
        .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
    if !workspace.is_object() {
        *workspace = serde_json::Value::Object(serde_json::Map::new());
    }
    workspace.as_object_mut().unwrap().insert(
        "templatesPath".to_string(),
        serde_json::Value::String(folder.to_string()),
    );
    write_settings(path, &settings)?;
    Ok(aside)
}

/// Writes `incoming` over the stored file's top-level groups, so groups this
/// caller doesn't send survive, while ignoring any webview-supplied
/// `workspace.templatesPath`. A corrupt file is renamed aside first and its
/// new path returned, so a save never destroys what it couldn't read.
fn save_settings_to(path: &Path, incoming: Settings) -> Result<Option<PathBuf>, String> {
    let context = |e: String| format!("couldn't save settings to {}: {}", path.display(), e);
    let (mut settings, aside) = read_or_rotate_corrupt_settings(path).map_err(context)?;
    merge_settings_preserving_templates_path(&mut settings, incoming);
    write_settings(path, &settings)?;
    Ok(aside)
}

/// Atomic rename of a synced 0600 temp file, followed by a directory sync on Unix.
fn write_settings(path: &Path, settings: &Settings) -> Result<(), String> {
    let write = || {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        write_secret_atomically(path, |file| {
            serde_json::to_writer_pretty(file, settings).map_err(|e| e.to_string())
        })
    };
    write().map_err(|e| format!("couldn't save settings to {}: {}", path.display(), e))
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|dir| settings_path_in(&dir))
        .map_err(|e| format!("failed to resolve app local data dir: {}", e))
}

#[tauri::command]
fn load_settings(app: AppHandle) -> Result<Option<Settings>, String> {
    read_settings(&settings_path(&app)?)
}

/// Translate persisted local settings into the sidecar's environment. With no
/// saved values, leave its existing defaults (and launch environment) alone.
fn local_config_env(settings: Option<&Settings>) -> Result<Vec<(&'static str, String)>, String> {
    let Some(config) = settings.and_then(|s| s.get("localConfig")) else { return Ok(vec![]); };
    if !config.is_object() || ["host", "port", "model"].iter()
        .any(|key| config.get(key).is_some_and(|value| !value.is_string())) {
        return Err("Local runtime configuration must contain text fields.".into());
    }
    let mut env = Vec::new();
    let host = config.get("host").and_then(|v| v.as_str());
    let port = config.get("port").and_then(|v| v.as_str());
    if host.is_some() || port.is_some() {
        let mut url = reqwest::Url::parse(host.unwrap_or("http://127.0.0.1"))
            .map_err(|_| "Local runtime host must be a loopback HTTP URL.".to_string())?;
        let loopback = match url.host_str() {
            Some("localhost" | "[::1]") => true,
            Some(host) => host.parse::<std::net::IpAddr>().map(|ip| ip.is_loopback()).unwrap_or(false),
            None => false,
        };
        if !loopback || !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty() || url.password().is_some()
            || url.query().is_some() || url.fragment().is_some() || url.path() != "/" {
            return Err("Local runtime host must be a loopback HTTP URL without credentials or a path.".into());
        }
        let port = port.unwrap_or("11434").parse::<u16>()
            .ok().filter(|port| *port > 0)
            .ok_or("Local runtime port must be between 1 and 65535.")?;
        url.set_port(Some(port)).map_err(|_| "Invalid local runtime port.")?;
        env.push(("OLLAMA_BASE_URL", url.as_str().trim_end_matches('/').to_string()));
    }
    if let Some(model) = config.get("model").and_then(|v| v.as_str()) {
        // An unchosen or cleared model leaves the sidecar's discovery/default intact.
        if !model.trim().is_empty() {
            env.push(("OLLAMA_DEFAULT_MODEL", model.trim().to_string()));
        }
    }
    Ok(env)
}

// Old or hand-edited settings must not prevent the local service from starting.
// Saving remains strict; retain the original file so Settings can show and fix it.
fn startup_local_config_env(settings: Result<Option<Settings>, String>) -> Vec<(&'static str, String)> {
    match settings.and_then(|settings| local_config_env(settings.as_ref())) {
        Ok(env) => env,
        Err(_) => {
            log::warn!("Ignoring invalid saved local runtime configuration; using startup defaults. Open Settings to correct it.");
            Vec::new()
        }
    }
}

/// Returns where a corrupt settings file was moved aside, if one was.
#[tauri::command]
fn save_settings(app: AppHandle, settings: Settings) -> Result<Option<String>, String> {
    local_config_env(Some(&settings))?;
    save_settings_to(&settings_path(&app)?, settings)
        .map(|aside| aside.map(|p| p.display().to_string()))
}

// --- Templates folder ---

/// The macro-free allowlist of the team sync plan (rumble PR #171, §5.4),
/// narrowed to the types the sidecar's /extract reads; .xlsx and .pptx have no text path.
const TEMPLATE_EXTENSIONS: &[&str] = &["docx", "pdf", "txt", "md"];
/// Word writes `~$name.docx` owner files beside an open document.
const WORD_OWNER_FILE_PREFIX: &str = "~$";
const TEMPLATE_UNREADABLE_HINT: &str =
    "If the folder syncs from OneDrive, SharePoint or Google Drive, make it available offline, then try again.";

fn templates_folder(settings: &Settings) -> Option<PathBuf> {
    let path = settings.get("workspace")?.get("templatesPath")?.as_str()?.trim();
    match path.strip_prefix("~/") {
        _ if path.is_empty() => None,
        Some(rest) => dirs::home_dir().map(|home| home.join(rest)),
        None => Some(PathBuf::from(path)),
    }
}

fn is_template_name(name: &str) -> bool {
    // A colon names an NTFS alternate data stream.
    !name.starts_with('.')
        && !name.starts_with(WORD_OWNER_FILE_PREFIX)
        && !name.contains(':')
        && Path::new(name).file_name() == Some(name.as_ref())
        && Path::new(name)
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| TEMPLATE_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
}

/// File names of the templates in `dir`, sorted. Entries that can't be read are skipped.
fn template_files(dir: &Path) -> Result<Vec<String>, String> {
    let entries = std::fs::read_dir(dir).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => format!(
            "The templates folder {} wasn't found. Choose another in Settings.",
            dir.display()
        ),
        _ => format!("Couldn't read the templates folder {}: {}", dir.display(), e),
    })?;
    let mut names: Vec<String> = entries
        .flatten()
        // DirEntry::file_type doesn't follow symlinks, so a link out of the folder is skipped.
        .filter(|entry| entry.file_type().is_ok_and(|t| t.is_file()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| is_template_name(name))
        .collect();
    names.sort_by_key(|name| name.to_lowercase());
    Ok(names)
}

#[cfg(unix)]
fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly",
    ))]
    const O_NOFOLLOW: i32 = 0x0100;
    #[cfg(all(
        target_os = "linux",
        any(target_arch = "aarch64", target_arch = "arm", target_arch = "powerpc", target_arch = "powerpc64"),
    ))]
    const O_NOFOLLOW: i32 = 0o0100000;
    #[cfg(all(
        target_os = "linux",
        not(any(target_arch = "aarch64", target_arch = "arm", target_arch = "powerpc", target_arch = "powerpc64")),
    ))]
    const O_NOFOLLOW: i32 = 0o0400000;

    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(O_NOFOLLOW)
        .open(path)
}

#[cfg(unix)]
fn is_symlink_loop_error(e: &std::io::Error) -> bool {
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly",
    ))]
    const ELOOP: i32 = 62;
    #[cfg(target_os = "linux")]
    const ELOOP: i32 = 40;
    e.raw_os_error() == Some(ELOOP)
}

/// Reading an online-only placeholder makes the sync client download it; offline, the read fails.
fn template_bytes(dir: &Path, name: &str) -> Result<Vec<u8>, String> {
    if !is_template_name(name) {
        return Err(format!("{name} isn't a template Rumble can read."));
    }
    let path = dir.join(name);
    let unreadable = |e: std::io::Error| match e.kind() {
        std::io::ErrorKind::NotFound => format!("{name} is no longer in the templates folder."),
        _ => format!("Couldn't read {name} ({e}). {TEMPLATE_UNREADABLE_HINT}"),
    };
    let too_large = || format!("{name} is larger than the {MAX_UPLOAD_MB} MB upload limit.");

    // Open with O_NOFOLLOW on Unix so a symlink cannot be swapped in between check and open.
    #[cfg(unix)]
    let file = open_no_follow(&path).map_err(|e| {
        if is_symlink_loop_error(&e) {
            format!("{name} isn't a template Rumble can read.")
        } else {
            unreadable(e)
        }
    })?;

    #[cfg(not(unix))]
    let file = {
        let sym_meta = std::fs::symlink_metadata(&path).map_err(unreadable)?;
        if !sym_meta.is_file() {
            return Err(format!("{name} isn't a template Rumble can read."));
        }
        std::fs::File::open(&path).map_err(unreadable)?
    };

    let metadata = file.metadata().map_err(unreadable)?;
    if !metadata.is_file() {
        return Err(format!("{name} isn't a template Rumble can read."));
    }
    if metadata.len() > MAX_UPLOAD_BYTES as u64 {
        return Err(too_large());
    }
    // Bounded in case the file grew, or hydrated larger, after the size check.
    let mut data = Vec::new();
    std::io::Read::read_to_end(
        &mut std::io::Read::take(file, MAX_UPLOAD_BYTES as u64 + 1),
        &mut data,
    )
    .map_err(unreadable)?;
    if data.len() > MAX_UPLOAD_BYTES {
        return Err(too_large());
    }
    Ok(data)
}

fn saved_templates_folder(app: &AppHandle) -> Result<Option<PathBuf>, String> {
    Ok(read_settings(&settings_path(app)?)?.as_ref().and_then(templates_folder))
}

/// Empty when no templates folder has been saved.
#[tauri::command]
async fn list_templates(app: AppHandle) -> Result<Vec<String>, String> {
    let Some(dir) = saved_templates_folder(&app)? else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || template_files(&dir))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn extract_template(
    app: AppHandle,
    state: State<'_, AppState>,
    file_name: String,
) -> Result<String, String> {
    let dir = saved_templates_folder(&app)?
        .ok_or_else(|| "Choose a templates folder in Settings.".to_string())?;
    let name = file_name.clone();
    let data = tauri::async_runtime::spawn_blocking(move || template_bytes(&dir, &name))
        .await
        .map_err(|e| e.to_string())??;
    post_extract_multipart(
        &state.http,
        &state.sidecar_url("")?,
        &state.secret,
        &file_name,
        data,
        Duration::from_secs(EXTRACT_TIMEOUT_SECS),
    )
    .await
}

// --- App entry ---

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    install_tls_crypto_provider();
    tauri::Builder::default()
        // First, so a second launch exits before any other plugin or setup runs: two
        // instances would share one data dir and could each mint a database key (#169).
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| focus_main_window(app)))
        .plugin(logging_plugin())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AppState {
            mode: Mutex::new(BackendMode::Ollama),
            http: http_client(),
            sidecar_port: Mutex::new(None),
            sidecar_child: Mutex::new(None),
            sidecar_generation: Mutex::new(0),
            sidecar_failure: Mutex::new(None),
            last_exported_docx: Mutex::new(None),
            secret: uuid::Uuid::new_v4().to_string(),
        })
        .setup(|app| {
            install_panic_hook();
            log::info!("host started");
            let handle = app.handle();

            // Tray icon
            if let Some(icon) = resolve_tray_icon(&handle) {
                let show = MenuItem::with_id(app, "show", "Show", true, None::<&str>)?;
                let hide = MenuItem::with_id(app, "hide", "Hide", true, None::<&str>)?;
                let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show, &hide, &quit])?;
                let tray = TrayIconBuilder::new()
                    .icon(icon)
                    .icon_as_template(false)
                    .tooltip("Elefant - Rumble")
                    .menu(&menu)
                    .on_menu_event(|app, event| {
                        dispatch_tray_action(
                            event.id.as_ref(),
                            || focus_main_window(app),
                            || {
                                if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                                    let _ = window.hide();
                                }
                            },
                            |code| app.exit(code),
                        );
                    })
                    .build(app)?;
                app.manage(tray);
            }

            // Spawn sidecar (non-fatal — app works in Premium mode without it)
            if let Err(e) = spawn_sidecar(&handle) {
                log::error!("[sidecar] failed to spawn: {}", e);
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // API proxy
            api_call,
            extract_document,
            stream_message,
            // Auth / keychain
            store_api_key,
            has_api_key,
            delete_api_key,
            // Backend mode
            get_backend_mode,
            set_backend_mode,
            // Sidecar
            sidecar_status,
            restart_sidecar,
            // Document export
            export_draft_docx,
            export_review_docx,
            open_exported_docx,
            // Settings
            pick_templates_folder,
            load_settings,
            save_settings,
            list_templates,
            extract_template,
            open_logs_folder,
            // Local data lifecycle
            data_dir,
            delete_all_local_data,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                let state = app.state::<AppState>();
                kill_sidecar(&state);
            }
        });
}

// --- Unit tests ---

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn w3b5_local_config_env_maps_overrides_and_leaves_model_discovery_available() {
        let settings: Settings = serde_json::from_value(serde_json::json!({
            "localConfig": {"host": "http://localhost", "port": "11435", "model": " llama3.2 "}
        })).unwrap();
        let expected = vec![
            ("OLLAMA_BASE_URL", "http://localhost:11435".to_string()),
            ("OLLAMA_DEFAULT_MODEL", "llama3.2".to_string()),
        ];
        assert_eq!(local_config_env(Some(&settings)).unwrap(), expected);
        assert_eq!(startup_local_config_env(Ok(Some(settings))), expected);
        assert!(local_config_env(None).unwrap().is_empty());
        for config in [serde_json::json!({}), serde_json::json!({"model": ""}), serde_json::json!({"model": "  "})] {
            let settings: Settings = serde_json::from_value(serde_json::json!({"localConfig": config})).unwrap();
            assert!(local_config_env(Some(&settings)).unwrap().is_empty());
        }
        for (host, expected) in [
            ("http://127.0.0.1", "http://127.0.0.1:11434"),
            ("https://[::1]", "https://[::1]:11434"),
        ] {
            let settings: Settings = serde_json::from_value(serde_json::json!({"localConfig": {"host": host}})).unwrap();
            assert_eq!(local_config_env(Some(&settings)).unwrap(), vec![("OLLAMA_BASE_URL", expected.to_string())]);
        }
    }

    #[test]
    fn w3b5_local_config_rejects_invalid_saves_but_allows_startup() {
        for config in [
            serde_json::json!({"host": "https://example.com"}),
            serde_json::json!({"host": "not a URL"}),
            serde_json::json!({"host": "ftp://localhost"}),
            serde_json::json!({"host": "http://user:password@localhost"}),
            serde_json::json!({"host": "http://localhost/path"}),
            serde_json::json!({"host": "http://localhost?query=1"}),
            serde_json::json!({"host": "http://localhost#fragment"}),
            serde_json::json!({"port": "0"}),
            serde_json::json!({"port": "65536"}),
            serde_json::json!({"port": "invalid"}),
            serde_json::json!({"port": 11434}),
            serde_json::json!({"model": false}),
            serde_json::json!([]),
        ] {
            let settings: Settings = serde_json::from_value(serde_json::json!({"localConfig": config})).unwrap();
            assert!(local_config_env(Some(&settings)).is_err(), "accepted {config}");
            assert!(startup_local_config_env(Ok(Some(settings))).is_empty(), "did not fall back for {config}");
        }
    }

    #[test]
    fn w3b5_invalid_persisted_config_keeps_file_and_startup_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        assert!(startup_local_config_env(read_settings(&path)).is_empty());
        for content in [
            r#"{"localConfig":{"host":"https://example.com","model":"llama3.2"}}"#,
            "{broken JSON",
        ] {
            std::fs::write(&path, content).unwrap();
            assert!(startup_local_config_env(read_settings(&path)).is_empty());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), content);
        }
        // A directory where settings should be is an I/O failure, not a startup blocker.
        assert!(startup_local_config_env(read_settings(dir.path())).is_empty());
    }

    #[test]
    fn w3b5_tray_dispatches_only_the_requested_action() {
        use std::cell::RefCell;
        for (id, expected) in [
            ("show", vec![("show", 0)]),
            ("hide", vec![("hide", 0)]),
            ("quit", vec![("quit", 0)]),
            ("unknown", vec![]),
        ] {
            let calls = RefCell::new(Vec::new());
            dispatch_tray_action(
                id,
                || calls.borrow_mut().push(("show", 0)),
                || calls.borrow_mut().push(("hide", 0)),
                |code| calls.borrow_mut().push(("quit", code)),
            );
            assert_eq!(calls.into_inner(), expected, "tray action {id}");
        }
    }

    #[tokio::test]
    async fn logs_exclude_request_body_and_sidecar_secret() {
        struct FileLogger(Mutex<Option<std::fs::File>>);
        impl log::Log for FileLogger {
            fn enabled(&self, _: &log::Metadata<'_>) -> bool { true }
            fn log(&self, record: &log::Record<'_>) {
                if let Some(file) = self.0.lock().unwrap().as_mut() {
                    writeln!(file, "{}", record.args()).unwrap();
                }
            }
            fn flush(&self) {
                if let Some(file) = self.0.lock().unwrap().as_mut() {
                    file.flush().unwrap();
                }
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("captured.log");
        let logger = Box::leak(Box::new(FileLogger(Mutex::new(
            Some(std::fs::File::create(&path).unwrap()),
        ))));
        log::set_logger(logger).unwrap();
        log::set_max_level(log::LevelFilter::Info);

        let private_text = "private-document-body-104";
        let secret = "private-sidecar-secret-104";
        let payload = serde_json::json!({"text": private_text});
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(header(SECRET_HEADER, secret))
            .and(body_json(&payload))
            .respond_with(ResponseTemplate::new(500).set_body_string(private_text))
            .expect(1)
            .mount(&server).await;
        let result = make_http_request(
            &http_client(), &server.uri(), "POST", Some(payload), None, None, Some(secret),
            &REQUEST_TIMEOUTS,
        ).await;
        assert!(result.is_err());
        let db_key = "private-db-key-130";
        let byok_key = "sk-private-byok-key-261";
        log_sidecar_stderr(
            format!("INFO sidecar started {secret} {db_key} {byok_key}").as_bytes(),
            secret,
            db_key,
            Some(byok_key),
        );
        log::logger().flush();
        logger.0.lock().unwrap().take();
        let logged = std::fs::read_to_string(&path).unwrap();
        assert!(logged.contains("HTTP response status 500"));
        assert!(logged.contains("INFO sidecar started [REDACTED] [REDACTED] [REDACTED]"));
        assert!(!logged.contains(private_text), "request/response body reached the log");
        assert!(!logged.contains(secret), "sidecar secret reached the log");
        assert!(!logged.contains(db_key), "database key reached the log");
        assert!(!logged.contains(byok_key), "BYOK API key reached the log");
    }

    fn make_state(mode: BackendMode, port: Option<u16>) -> AppState {
        AppState {
            mode: Mutex::new(mode),
            http: http_client(),
            sidecar_port: Mutex::new(port),
            sidecar_child: Mutex::new(None),
            sidecar_generation: Mutex::new(0),
            sidecar_failure: Mutex::new(None),
            last_exported_docx: Mutex::new(None),
            secret: "test-secret".to_string(),
        }
    }

    // --- sidecar_phase: what the setup screen is told ---

    #[test]
    fn a_sidecar_with_no_port_and_no_failure_is_starting() {
        assert_eq!(make_state(BackendMode::Ollama, None).sidecar_phase(), ("starting", None));
    }

    #[test]
    fn a_sidecar_that_refused_to_start_is_failed_with_its_reason() {
        let state = make_state(BackendMode::Ollama, None);
        state.record_sidecar_failure(DB_KEY_MISSING_MESSAGE.to_string());
        assert_eq!(state.sidecar_phase(), ("failed", Some(DB_KEY_MISSING_MESSAGE.to_string())));
    }

    #[test]
    fn a_sidecar_with_a_port_is_running_even_after_a_refused_respawn() {
        let state = make_state(BackendMode::Ollama, Some(4242));
        state.record_sidecar_failure(BYOK_KEY_MISSING.to_string());
        assert_eq!(state.sidecar_phase(), ("running", None));
    }

    #[test]
    fn a_current_sidecar_that_exits_is_failed_with_its_exit_code() {
        let state = make_state(BackendMode::Ollama, None);
        state.mark_terminated_if_current(0, Some(255));
        assert_eq!(state.sidecar_phase(), ("failed", Some(sidecar_exited_message(Some(255)))));
    }

    #[test]
    fn the_exit_message_names_the_code_and_where_the_details_are() {
        assert_eq!(
            sidecar_exited_message(Some(255)),
            "Rumble's local service stopped (exit code 255). Settings → Open logs folder has the details."
        );
    }

    #[test]
    fn a_running_sidecar_that_exits_loses_its_port() {
        let state = make_state(BackendMode::Ollama, Some(4242));
        state.mark_terminated_if_current(0, None);
        assert_eq!(state.sidecar_phase().0, "failed");
    }

    #[test]
    fn a_replaced_sidecars_exit_leaves_the_current_one_running() {
        let state = make_state(BackendMode::Ollama, Some(4242));
        let replaced = 0;
        state.next_sidecar_generation();
        state.mark_terminated_if_current(replaced, Some(1));
        assert_eq!(state.sidecar_phase(), ("running", None));
    }

    #[test]
    fn a_new_generation_starts_without_the_previous_failure() {
        let state = make_state(BackendMode::Ollama, None);
        state.record_sidecar_failure(DB_KEY_MISSING_MESSAGE.to_string());
        state.next_sidecar_generation();
        assert_eq!(state.sidecar_phase(), ("starting", None));
    }

    #[test]
    fn a_sidecar_that_fails_its_health_check_is_failed_with_that_reason() {
        let state = make_state(BackendMode::Ollama, None);
        assert!(state.fail_if_current(0, SIDECAR_UNHEALTHY_MESSAGE.to_string()).is_none());
        assert_eq!(state.sidecar_phase(), ("failed", Some(SIDECAR_UNHEALTHY_MESSAGE.to_string())));
    }

    #[test]
    fn a_replaced_sidecars_failed_health_check_leaves_the_current_one_starting() {
        let state = make_state(BackendMode::Ollama, None);
        let replaced = 0;
        state.next_sidecar_generation();
        state.fail_if_current(replaced, SIDECAR_UNHEALTHY_MESSAGE.to_string());
        assert_eq!(state.sidecar_phase(), ("starting", None));
    }

    #[test]
    fn a_starting_or_running_sidecar_may_hold_the_database() {
        assert_eq!(
            [make_state(BackendMode::Ollama, None).may_hold_database(), make_state(BackendMode::Ollama, Some(4242)).may_hold_database()],
            [true, true]
        );
    }

    #[test]
    fn an_exited_sidecar_no_longer_holds_the_database() {
        let state = make_state(BackendMode::Ollama, Some(4242));
        state.mark_terminated_if_current(0, Some(1));
        assert!(!state.may_hold_database());
    }

    #[test]
    fn a_refusal_is_not_overwritten_by_the_stopped_sidecars_exit() {
        let state = make_state(BackendMode::Byok, None);
        state.record_sidecar_failure(BYOK_KEY_MISSING.to_string());
        state.mark_terminated_if_current(0, Some(0));
        assert_eq!(state.sidecar_phase().1, Some(BYOK_KEY_MISSING.to_string()));
    }

    // --- resolve_url: the per-mode routing table ---

    const LOCAL_MODES: [BackendMode; 2] = [BackendMode::Ollama, BackendMode::Byok];

    #[test]
    fn local_modes_route_sidecar_paths_to_the_sidecar() {
        for mode in LOCAL_MODES {
            let state = make_state(mode.clone(), Some(11435));
            for path in ["/health", "/chats", "/chats/abc-123/message", "/draft", "/billing", "/search", "/some-future-endpoint"] {
                assert_eq!(
                    state.resolve_url(path).unwrap().url,
                    format!("http://127.0.0.1:11435{}", path),
                    "{:?} {}",
                    mode,
                    path
                );
            }
        }
    }

    #[test]
    fn local_modes_refuse_the_cloud_contract() {
        for mode in LOCAL_MODES {
            let state = make_state(mode.clone(), Some(11435));
            for path in ["/api/v1", "/api/v1/", "/api/v1/search/keyword", "/api/v1/billing/subscription"] {
                assert_eq!(state.resolve_url(path), Err(PREMIUM_REQUIRED.to_string()), "{:?} {}", mode, path);
            }
        }
    }

    #[test]
    fn local_modes_do_not_treat_lookalike_prefixes_as_cloud() {
        let state = make_state(BackendMode::Ollama, Some(11435));
        for path in ["/api/v10/x", "/api/v1x", "/api"] {
            assert_eq!(state.resolve_url(path).unwrap().url, format!("http://127.0.0.1:11435{}", path));
        }
    }

    #[test]
    fn local_modes_error_when_the_sidecar_is_not_running() {
        for mode in LOCAL_MODES {
            let state = make_state(mode, None);
            assert_eq!(state.resolve_url("/chats"), Err("sidecar not running".to_string()));
        }
    }

    #[test]
    fn the_cloud_refusal_names_elefant_cloud_and_the_business_and_enterprise_plans() {
        assert_eq!(
            PREMIUM_REQUIRED,
            "This feature needs Elefant cloud, coming later with the Business and Enterprise plans."
        );
    }

    #[test]
    fn premium_refuses_every_path_until_the_payload_contract_lands() {
        let state = make_state(BackendMode::Premium, Some(11435));
        for path in ["/chats", "/health", "/api/v1/search/keyword"] {
            assert_eq!(state.resolve_url(path), Err(PREMIUM_REQUIRED.to_string()), "{}", path);
        }
    }

    #[test]
    fn resolve_url_never_returns_a_non_loopback_url() {
        let paths = ["/chats", "/billing", "/api/v1/me", "/api/v1", "https://api.elefant.com/x", "/me"];
        for mode in [BackendMode::Ollama, BackendMode::Byok, BackendMode::Premium] {
            let state = make_state(mode, Some(11435));
            for path in paths {
                if let Ok(Target { url, .. }) = state.resolve_url(path) {
                    assert!(url.starts_with("http://127.0.0.1:11435"), "{}", url);
                }
            }
        }
    }

    #[test]
    fn a_path_that_would_change_the_host_is_refused() {
        let state = make_state(BackendMode::Ollama, Some(11435));
        for path in ["@evil.example/x", "evil.example/x", "//evil.example/x", "//api/v1/me", ".evil.example/x"] {
            assert!(state.resolve_url(path).is_err(), "{}", path);
            assert!(state.sidecar_url(path).is_err(), "{}", path);
        }
    }

    #[test]
    fn the_cloud_contract_is_judged_on_the_parsed_case_folded_path() {
        let state = make_state(BackendMode::Byok, Some(11435));
        for path in [
            "/api/v1?x=1",
            "/API/v1/me",
            "/Api/V1",
            "/./api/v1/me",
            "/x/../api/v1/me",
            "/api/v1#frag",
            "/api%2Fv1/me",
            "/%61pi/v1/me",
            "/api/v1%2Fme",
            "/api/v1;x",
            "/api//v1/me",
            "/api;x/v1/me",
        ] {
            assert_eq!(state.resolve_url(path), Err(PREMIUM_REQUIRED.to_string()), "{}", path);
        }
    }

    #[test]
    fn sidecar_url_accepts_an_empty_path_for_callers_that_append_their_own() {
        let state = make_state(BackendMode::Ollama, Some(11435));
        assert_eq!(state.sidecar_url("").unwrap(), "http://127.0.0.1:11435");
    }

    // --- is_sidecar_url: parsed host and port, not a prefix ---

    #[test]
    fn only_http_127_0_0_1_at_the_sidecar_port_is_the_sidecar() {
        assert!(is_sidecar_url("http://127.0.0.1:11435/chats", Some(11435)));
        for url in [
            "http://127.0.0.1:11435@evil.example/x",
            "http://127.0.0.1.evil.example:11435/x",
            "http://evil.example/?h=127.0.0.1:11435",
            "http://127.0.0.1:9999/chats",
            "https://127.0.0.1:11435/chats",
            "http://127.0.0.1/chats",
            "not a url",
        ] {
            assert!(!is_sidecar_url(url, Some(11435)), "{}", url);
        }
        assert!(!is_sidecar_url("http://127.0.0.1:11435/chats", None));
    }

    // --- request_credentials (#72) ---

    fn target(url: &str, sidecar_port: Option<u16>) -> Target {
        Target { url: url.to_string(), sidecar_port }
    }

    fn never_read_token() -> Option<String> {
        panic!("the keychain must not be read for a sidecar request")
    }

    #[test]
    fn sidecar_requests_carry_the_secret_and_never_read_the_token() {
        let (token, secret) =
            request_credentials(&target("http://127.0.0.1:11435/chats", Some(11435)), "s3cret", never_read_token);
        assert_eq!((token, secret), (None, Some("s3cret")));
    }

    #[test]
    fn a_respawn_after_resolving_does_not_turn_a_sidecar_request_into_a_cloud_one() {
        let state = make_state(BackendMode::Ollama, Some(11435));
        let resolved = state.resolve_url("/chats").unwrap();
        kill_sidecar(&state);
        *state.sidecar_port.lock().unwrap() = Some(22222);
        let (token, secret) = request_credentials(&resolved, &state.secret, never_read_token);
        assert_eq!((token, secret), (None, Some("test-secret")));
    }

    #[test]
    fn cloud_requests_carry_the_bearer_and_never_the_secret() {
        let (token, secret) =
            request_credentials(&target("https://api.elefant.com/api/v1/me", None), "s3cret", || Some("bearer".to_string()));
        assert_eq!((token, secret), (Some("bearer".to_string()), None));
    }

    #[test]
    fn a_lookalike_sidecar_url_never_gets_the_secret() {
        let (_, secret) =
            request_credentials(&target("http://127.0.0.1:11435@evil.example/x", Some(11435)), "s3cret", || None);
        assert_eq!(secret, None);
    }

    // --- set_backend_mode: BYOK and Premium only where selectable ---

    #[test]
    fn selectable_mode_refuses_byok_when_not_selectable() {
        assert_eq!(selectable_mode("byok", false, false), Err(BYOK_NOT_SELECTABLE.to_string()));
    }

    #[test]
    fn selectable_mode_refuses_premium_when_not_selectable() {
        assert_eq!(selectable_mode("premium", false, false), Err(PREMIUM_REQUIRED.to_string()));
        assert_eq!(selectable_mode("premium", true, false), Err(PREMIUM_REQUIRED.to_string()));
    }

    #[test]
    fn selectable_mode_allows_byok_and_premium_only_when_selectable() {
        assert_eq!(selectable_mode("byok", true, false), Ok(BackendMode::Byok));
        assert_eq!(selectable_mode("premium", false, true), Ok(BackendMode::Premium));
        assert_eq!(selectable_mode("ollama", false, false), Ok(BackendMode::Ollama));
        assert_eq!(selectable_mode("nope", true, true), Err("unknown backend mode: nope".to_string()));
    }

    // --- IPC surface: no filesystem walk or raw secrets for the webview ---

    #[test]
    fn invoke_handler_exposes_no_home_filesystem_or_raw_secret_commands() {
        let source = include_str!("lib.rs");
        let start = source.find(concat!("generate_handler", "![")).unwrap();
        let handlers = &source[start..start + source[start..].find("])").unwrap()];
        for removed in [
            "scan_folder",
            "move_to_trash",
            "auth_get_token",
            "auth_store_token",
            "auth_clear_token",
            "get_api_key",
            "sidecar_secret",
        ] {
            assert!(!handlers.contains(removed), "{} is still an IPC command", removed);
        }
        assert!(handlers.contains("has_api_key"));
        assert!(handlers.contains("restart_sidecar"));
    }

    #[test]
    fn has_api_key_refuses_an_unknown_provider_before_touching_the_keychain() {
        assert_eq!(has_api_key("evil".to_string()), Err("unknown provider: evil".to_string()));
    }

    // --- parse_mode ---

    #[test]
    fn parse_mode_maps_each_mode_name() {
        assert_eq!(parse_mode("ollama"), Ok(BackendMode::Ollama));
        assert_eq!(parse_mode("byok"), Ok(BackendMode::Byok));
        assert_eq!(parse_mode("premium"), Ok(BackendMode::Premium));
        assert_eq!(parse_mode("Ollama"), Err("unknown backend mode: Ollama".to_string()));
    }

    // --- sidecar_mode_env: the BYOK key reaches the sidecar only in byok mode ---

    fn env_value(env: &[(&'static str, String)], key: &str) -> Option<String> {
        env.iter().find(|(k, _)| *k == key).map(|(_, v)| v.clone())
    }

    #[test]
    fn byok_env_carries_the_mode_and_the_key() {
        let env = sidecar_mode_env(&BackendMode::Byok, Some("sk-test".to_string())).unwrap();
        assert_eq!(env_value(&env, "RUMBLE_BACKEND_MODE").as_deref(), Some("byok"));
        assert_eq!(env_value(&env, "BYOK_API_KEY").as_deref(), Some("sk-test"));
    }

    #[test]
    fn byok_without_a_key_is_refused() {
        for key in [None, Some(String::new())] {
            assert_eq!(sidecar_mode_env(&BackendMode::Byok, key), Err(BYOK_KEY_MISSING.to_string()));
        }
    }

    #[test]
    fn ollama_and_premium_envs_run_the_sidecar_in_ollama_mode_with_the_key_blanked() {
        for mode in [BackendMode::Ollama, BackendMode::Premium] {
            let env = sidecar_mode_env(&mode, Some("sk-leak".to_string())).unwrap();
            assert_eq!(env_value(&env, "RUMBLE_BACKEND_MODE").as_deref(), Some("ollama"), "{:?}", mode);
            assert_eq!(env_value(&env, "BYOK_API_KEY").as_deref(), Some(""), "{:?}", mode);
            assert!(env.iter().all(|(_, v)| !v.contains("sk-leak")), "{:?}", mode);
        }
    }

    // --- apply_mode: respawn on change ---

    #[test]
    fn same_mode_does_not_respawn() {
        let state = make_state(BackendMode::Ollama, Some(11435));
        let mut respawns = 0;
        let changed = apply_mode(&state, BackendMode::Ollama, || {
            respawns += 1;
            Ok(())
        });
        assert_eq!((changed, respawns), (Ok(false), 0));
    }

    #[test]
    fn a_mode_change_respawns_once_with_the_new_mode_already_set() {
        let state = make_state(BackendMode::Ollama, Some(11435));
        let mut seen = Vec::new();
        let changed = apply_mode(&state, BackendMode::Byok, || {
            seen.push(state.mode.lock().unwrap().clone());
            Ok(())
        });
        assert_eq!(changed, Ok(true));
        assert_eq!(seen, vec![BackendMode::Byok]);
        assert_eq!(*state.mode.lock().unwrap(), BackendMode::Byok);
    }

    #[test]
    fn a_failed_respawn_restores_the_previous_mode() {
        let state = make_state(BackendMode::Ollama, Some(11435));
        let result = apply_mode(&state, BackendMode::Byok, || Err(BYOK_KEY_MISSING.to_string()));
        assert_eq!(result, Err(BYOK_KEY_MISSING.to_string()));
        assert_eq!(*state.mode.lock().unwrap(), BackendMode::Ollama);
    }

    // --- after_key_change: a byok sidecar follows its key ---

    fn key_change(mode: BackendMode, provider: &str, change: KeyChange) -> (u32, BackendMode) {
        let state = make_state(mode, Some(11435));
        let mut respawns = 0;
        after_key_change(&state, provider, change, || {
            respawns += 1;
            Ok(())
        })
        .unwrap();
        let mode = state.mode.lock().unwrap().clone();
        (respawns, mode)
    }

    #[test]
    fn storing_the_openai_key_in_byok_respawns_the_sidecar() {
        assert_eq!(key_change(BackendMode::Byok, "openai", KeyChange::Stored), (1, BackendMode::Byok));
    }

    #[test]
    fn deleting_the_openai_key_in_byok_drops_to_ollama_and_respawns() {
        assert_eq!(key_change(BackendMode::Byok, "openai", KeyChange::Deleted), (1, BackendMode::Ollama));
    }

    #[test]
    fn key_changes_outside_byok_or_for_other_providers_leave_the_sidecar_alone() {
        for change in [KeyChange::Stored, KeyChange::Deleted] {
            assert_eq!(key_change(BackendMode::Ollama, "openai", change), (0, BackendMode::Ollama));
            assert_eq!(key_change(BackendMode::Byok, "anthropic", change), (0, BackendMode::Byok));
        }
    }

    #[test]
    fn a_failed_respawn_after_a_key_change_says_the_key_change_happened() {
        for (change, done) in [(KeyChange::Stored, "Key saved"), (KeyChange::Deleted, "Key removed")] {
            let state = make_state(BackendMode::Byok, Some(11435));
            let result = after_key_change(&state, "openai", change, || Err("spawn failed".to_string()));
            assert_eq!(
                result,
                Err(format!("{}, but the local AI service didn't restart: spawn failed", done))
            );
        }
    }

    // --- set_port_if_current: the generation guard ---

    #[test]
    fn the_current_generation_publishes_and_clears_the_port() {
        let state = make_state(BackendMode::Ollama, None);
        let generation = state.next_sidecar_generation();
        assert!(state.set_port_if_current(generation, Some(9999)));
        assert_eq!(state.sidecar_port(), Some(9999));
        assert!(state.set_port_if_current(generation, None));
        assert_eq!(state.sidecar_port(), None);
    }

    #[test]
    fn a_replaced_sidecar_cannot_publish_or_clear_the_port() {
        let state = make_state(BackendMode::Ollama, None);
        let old = state.next_sidecar_generation();
        let new = state.next_sidecar_generation();
        assert!(state.set_port_if_current(new, Some(11435)));
        assert!(!state.set_port_if_current(old, Some(9999)));
        assert!(!state.set_port_if_current(old, None));
        assert_eq!(state.sidecar_port(), Some(11435));
    }

    // --- the health checks send the shared secret (#69) ---

    async fn health_server() -> MockServer {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/health"))
            .and(header(SECRET_HEADER, "test-secret"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({"status": "ok", "mode": "ollama"})))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/health"))
            .respond_with(ResponseTemplate::new(401))
            .mount(&server)
            .await;
        server
    }

    #[tokio::test]
    async fn sidecar_status_reports_health_asked_with_the_secret() {
        let server = health_server().await;
        let port = server.address().port();
        let status = sidecar_status_value(&http_client(), Some(port), "test-secret").await;
        assert_eq!(
            status,
            serde_json::json!({"running": true, "port": port, "health": {"status": "ok", "mode": "ollama"}})
        );
    }

    #[tokio::test]
    async fn sidecar_status_without_a_port_reports_not_running() {
        let status = sidecar_status_value(&http_client(), None, "test-secret").await;
        assert_eq!(status, serde_json::json!({"running": false, "port": null}));
    }

    #[tokio::test]
    async fn the_spawn_health_poll_sends_the_secret() {
        let server = health_server().await;
        let result = poll_health(&http_client(), server.address().port(), "test-secret").await;
        assert_eq!(result, Ok(()));
    }

    // --- BackendMode serde ---

    #[test]
    fn backend_mode_serializes_to_lowercase() {
        assert_eq!(
            serde_json::to_string(&BackendMode::Ollama).unwrap(),
            "\"ollama\""
        );
        assert_eq!(
            serde_json::to_string(&BackendMode::Byok).unwrap(),
            "\"byok\""
        );
        assert_eq!(
            serde_json::to_string(&BackendMode::Premium).unwrap(),
            "\"premium\""
        );
    }

    #[test]
    fn backend_mode_deserializes_from_lowercase() {
        let ollama: BackendMode = serde_json::from_str("\"ollama\"").unwrap();
        assert_eq!(ollama, BackendMode::Ollama);
        let byok: BackendMode = serde_json::from_str("\"byok\"").unwrap();
        assert_eq!(byok, BackendMode::Byok);
        let premium: BackendMode = serde_json::from_str("\"premium\"").unwrap();
        assert_eq!(premium, BackendMode::Premium);
    }

    #[test]
    fn backend_mode_invalid_string_errors() {
        let result: Result<BackendMode, _> = serde_json::from_str("\"invalid\"");
        assert!(result.is_err());
    }

    // --- write_atomically ---

    fn entries(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
        std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect()
    }

    #[test]
    fn write_atomically_failed_write_leaves_nothing_behind() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("draft.docx");

        let result = write_atomically(&dest, |_file| Err("write failed".to_string()));

        assert!(result.is_err());
        assert!(!dest.exists());
        assert!(entries(dir.path()).is_empty());
    }

    #[test]
    fn write_atomically_success_writes_content_and_cleans_up_temp() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("draft.docx");

        let result = write_atomically(&dest, |mut file| {
            use std::io::Write;
            file.write_all(b"hello docx").map_err(|e| e.to_string())
        });

        assert!(result.is_ok());
        assert_eq!(std::fs::read(&dest).unwrap(), b"hello docx");
        assert_eq!(entries(dir.path()), vec![dest]);
    }

    #[test]
    fn write_atomically_syncs_and_places_content_when_write_does_not_sync() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("draft.docx");
        std::fs::write(&dest, b"old draft").unwrap();

        write_atomically(&dest, |mut file| {
            file.write_all(b"replacement draft")
                .map_err(|e| e.to_string())
        })
        .unwrap();

        assert_eq!(std::fs::read(&dest).unwrap(), b"replacement draft");
        assert_eq!(entries(dir.path()), vec![dest]);
    }

    #[test]
    fn write_atomically_failed_write_leaves_existing_destination_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("draft.docx");
        std::fs::write(&dest, b"original content").unwrap();

        let result = write_atomically(&dest, |_file| Err("write failed".to_string()));

        assert!(result.is_err());
        assert_eq!(std::fs::read(&dest).unwrap(), b"original content");
    }

    // --- open_exported_docx path pinning ---

    #[test]
    fn resolve_exported_docx_refuses_when_nothing_exported_in_session() {
        let state = make_state(BackendMode::Ollama, None);
        let err = resolve_exported_docx_for_open(&state).unwrap_err();
        assert!(err.contains("Export a draft to Word"));
    }

    #[test]
    fn resolve_exported_docx_allows_only_recorded_existing_docx_file() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("Employment Agreement.docx");
        let bytes = docx_export::markdown_to_docx_bytes("# Employment Agreement\n\nBody.").unwrap();
        std::fs::write(&dest, &bytes).unwrap();

        let state = make_state(BackendMode::Ollama, None);
        record_exported_docx(&state, dest.clone());

        assert_eq!(resolve_exported_docx_for_open(&state).unwrap(), dest);
    }

    #[test]
    fn resolve_exported_docx_rejects_missing_non_docx_and_directory_paths() {
        let dir = tempfile::tempdir().unwrap();
        let state = make_state(BackendMode::Ollama, None);

        // Missing file
        record_exported_docx(&state, dir.path().join("missing.docx"));
        assert!(resolve_exported_docx_for_open(&state).is_err());

        // Non-.docx file
        let txt = dir.path().join("notes.txt");
        std::fs::write(&txt, b"plain").unwrap();
        record_exported_docx(&state, txt);
        assert!(resolve_exported_docx_for_open(&state).is_err());

        // Directory masquerading as .docx
        let fake_dir = dir.path().join("dir.docx");
        std::fs::create_dir(&fake_dir).unwrap();
        record_exported_docx(&state, fake_dir);
        assert!(resolve_exported_docx_for_open(&state).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn resolve_exported_docx_rejects_symlink_swapped_after_export() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target.docx");
        std::fs::write(&target, b"placeholder").unwrap();
        let link = dir.path().join("exported.docx");
        std::os::unix::fs::symlink(&target, &link).unwrap();

        let state = make_state(BackendMode::Ollama, None);
        record_exported_docx(&state, link);
        assert!(resolve_exported_docx_for_open(&state).is_err());
    }

    #[test]
    fn open_exported_docx_command_takes_no_path_argument_and_is_registered() {
        let source = include_str!("lib.rs");
        let start = source.find(concat!("generate_handler", "![")).unwrap();
        let handlers = &source[start..start + source[start..].find("])").unwrap()];
        assert!(handlers.contains("open_exported_docx"));
        assert!(handlers.contains("export_review_docx"));
        assert!(source.contains("fn open_exported_docx(app: AppHandle, state: State<'_, AppState>)"));
    }

    // --- export_review_docx filename, job id, and multipart proxy ---

    #[test]
    fn suggested_reviewed_docx_filename_sanitizes_and_appends_reviewed_suffix() {
        assert_eq!(
            suggested_reviewed_docx_filename("Master Services Agreement.docx"),
            "Master Services Agreement-reviewed.docx"
        );
        assert_eq!(
            suggested_reviewed_docx_filename("Contract.DOCX"),
            "Contract-reviewed.docx"
        );
        assert_eq!(
            suggested_reviewed_docx_filename("../../etc/passwd.docx"),
            "passwd-reviewed.docx"
        );
        assert_eq!(
            suggested_reviewed_docx_filename(r"..\..\Windows\System32\contract.docx"),
            "contract-reviewed.docx"
        );
        assert_eq!(
            suggested_reviewed_docx_filename("bad\"\r\nX-Injected: 1/draft.docx"),
            "draft-reviewed.docx"
        );
        assert_eq!(
            suggested_reviewed_docx_filename("....docx"),
            "document-reviewed.docx"
        );
        assert_eq!(
            suggested_reviewed_docx_filename("CON.docx"),
            "document-reviewed.docx"
        );
        assert_eq!(
            suggested_reviewed_docx_filename("合同.docx"),
            "合同-reviewed.docx"
        );
        assert_eq!(
            suggested_reviewed_docx_filename(""),
            "document-reviewed.docx"
        );
    }

    #[test]
    fn is_valid_job_id_accepts_safe_ids_and_rejects_path_traversal() {
        assert!(is_valid_job_id("job-123_abc"));
        assert!(is_valid_job_id("550e8400-e29b-41d4-a716-446655440000"));
        for bad in [
            "",
            "../other",
            "a/b",
            r"a\b",
            "job?foo=1",
            "job#frag",
            "job id",
            "%2e%2e",
        ] {
            assert!(!is_valid_job_id(bad), "expected rejection for {bad:?}");
        }
        assert!(!is_valid_job_id(&"a".repeat(129)));
    }

    #[tokio::test]
    async fn review_export_posts_to_job_route_and_parses_comment_headers() {
        let server = MockServer::start().await;
        let fake_annotated = b"PK\x03\x04annotated-docx-bytes".to_vec();
        Mock::given(method("POST"))
            .and(path("/review/job-42/export-docx"))
            .and(header(SECRET_HEADER, "test-secret"))
            .and(body_string_contains("filename=\"Master Agreement.docx\""))
            .and(body_string_contains("original-docx-bytes"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header(COMMENTS_ADDED_HEADER, "5")
                    .insert_header(COMMENTS_ANCHORED_HEADER, "4")
                    .insert_header(COMMENTS_FALLBACK_HEADER, "1")
                    .set_body_bytes(fake_annotated.clone()),
            )
            .expect(1)
            .mount(&server)
            .await;

        let exported = post_review_export_docx_multipart(
            &http_client(),
            &server.uri(),
            "test-secret",
            Some("job-42"),
            "Master Agreement.docx",
            b"original-docx-bytes".to_vec(),
            None,
            None,
            Duration::from_secs(5),
        )
        .await
        .unwrap();

        assert_eq!(exported.bytes, fake_annotated);
        assert_eq!(exported.comments_added, 5);
        assert_eq!(exported.anchored_count, 4);
        assert_eq!(exported.fallback_count, 1);
    }

    #[tokio::test]
    async fn review_export_direct_route_sends_findings_and_author() {
        let server = MockServer::start().await;
        let findings = r#"[{"kind":"risk","message":"Uncapped liability."}]"#;
        Mock::given(method("POST"))
            .and(path("/review/export-docx"))
            .and(header(SECRET_HEADER, "test-secret"))
            .and(body_string_contains("Uncapped liability."))
            .and(body_string_contains("Legal Reviewer"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header(COMMENTS_ADDED_HEADER, "1")
                    .insert_header(COMMENTS_ANCHORED_HEADER, "1")
                    .insert_header(COMMENTS_FALLBACK_HEADER, "0")
                    .set_body_bytes(b"PK\x03\x04ok".to_vec()),
            )
            .expect(1)
            .mount(&server)
            .await;

        let exported = post_review_export_docx_multipart(
            &http_client(),
            &server.uri(),
            "test-secret",
            None,
            "nda.docx",
            b"PK\x03\x04src".to_vec(),
            Some(findings),
            Some("Legal Reviewer"),
            Duration::from_secs(5),
        )
        .await
        .unwrap();

        assert_eq!(exported.comments_added, 1);
        assert_eq!(exported.anchored_count, 1);
        assert_eq!(exported.fallback_count, 0);
    }

    #[tokio::test]
    async fn review_export_rejects_invalid_job_id_missing_inputs_and_oversize_before_sending() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"PK\x03\x04".to_vec()))
            .expect(0)
            .mount(&server)
            .await;
        let http = http_client();

        assert_eq!(
            post_review_export_docx_multipart(
                &http,
                &server.uri(),
                "test-secret",
                Some("../escape"),
                "a.docx",
                b"PK\x03\x04".to_vec(),
                None,
                None,
                Duration::from_secs(5),
            )
            .await
            .unwrap_err(),
            "invalid review job id"
        );

        assert_eq!(
            post_review_export_docx_multipart(
                &http,
                &server.uri(),
                "test-secret",
                None,
                "a.docx",
                b"PK\x03\x04".to_vec(),
                None,
                None,
                Duration::from_secs(5),
            )
            .await
            .unwrap_err(),
            "missing review job id or findings"
        );

        assert_eq!(
            post_review_export_docx_multipart(
                &http,
                &server.uri(),
                "test-secret",
                Some("job-1"),
                "huge.docx",
                vec![0; MAX_UPLOAD_BYTES + 1],
                None,
                None,
                Duration::from_secs(5),
            )
            .await
            .unwrap_err(),
            "This file is larger than the 50 MB upload limit."
        );
    }

    #[tokio::test]
    async fn review_export_surfaces_expected_client_errors_and_hides_5xx_body() {
        let server = MockServer::start().await;
        for (status, job_id, detail) in [
            (404u16, "missing", "review job not found"),
            (409u16, "queued", "Review job is not completed yet."),
            (413u16, "big", "This file is larger than the 50 MB upload limit."),
            (422u16, "bad", "This Word file could not be read."),
        ] {
            Mock::given(method("POST"))
                .and(path(format!("/review/{job_id}/export-docx")))
                .respond_with(
                    ResponseTemplate::new(status)
                        .set_body_json(serde_json::json!({"detail": detail})),
                )
                .mount(&server)
                .await;

            let err = post_review_export_docx_multipart(
                &http_client(),
                &server.uri(),
                "test-secret",
                Some(job_id),
                "a.docx",
                b"PK\x03\x04".to_vec(),
                None,
                None,
                Duration::from_secs(5),
            )
            .await
            .unwrap_err();
            assert_eq!(err, detail);
        }

        Mock::given(method("POST"))
            .and(path("/review/boom/export-docx"))
            .respond_with(
                ResponseTemplate::new(500).set_body_string("Traceback: internal secret details"),
            )
            .mount(&server)
            .await;

        let err = post_review_export_docx_multipart(
            &http_client(),
            &server.uri(),
            "test-secret",
            Some("boom"),
            "a.docx",
            b"PK\x03\x04".to_vec(),
            None,
            None,
            Duration::from_secs(5),
        )
        .await
        .unwrap_err();
        assert_eq!(err, "Word export failed");
        assert!(!err.contains("Traceback"));
    }

    #[tokio::test]
    async fn review_export_timeout_surfaces_timeout_message() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/review/slow/export-docx"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_bytes(b"PK\x03\x04".to_vec())
                    .set_delay(Duration::from_millis(500)),
            )
            .mount(&server)
            .await;

        let err = post_review_export_docx_multipart(
            &http_client(),
            &server.uri(),
            "test-secret",
            Some("slow"),
            "a.docx",
            b"PK\x03\x04".to_vec(),
            None,
            None,
            Duration::from_millis(50),
        )
        .await
        .unwrap_err();
        assert_eq!(err, REVIEW_EXPORT_TIMEOUT_MESSAGE);
    }

    #[test]
    fn atomic_review_docx_write_and_host_pinned_open_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join(suggested_reviewed_docx_filename("MSA.docx"));
        assert_eq!(dest.file_name().unwrap().to_str().unwrap(), "MSA-reviewed.docx");

        write_atomically(&dest, |mut file| {
            file.write_all(b"PK\x03\x04reviewed-docx")
                .map_err(|e| e.to_string())
        })
        .unwrap();

        let state = make_state(BackendMode::Ollama, None);
        record_exported_docx(&state, dest.clone());
        assert_eq!(resolve_exported_docx_for_open(&state).unwrap(), dest);
        assert_eq!(std::fs::read(&dest).unwrap(), b"PK\x03\x04reviewed-docx");
    }

    // --- settings ---

    fn sample_settings() -> Settings {
        serde_json::json!({
            "appearance": {"theme": "dark", "showChatSidebarByDefault": false},
            "workspace": {"briefcases": ["Matter A"]},
        })
        .as_object()
        .unwrap()
        .clone()
    }

    fn settings_of(value: serde_json::Value) -> Settings {
        value.as_object().unwrap().clone()
    }

    fn corrupt_asides(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
        entries(dir)
            .into_iter()
            .filter(|p| p.to_string_lossy().contains(".corrupt-"))
            .collect()
    }

    #[test]
    fn settings_path_is_settings_json_in_the_given_dir() {
        assert_eq!(
            settings_path_in(Path::new("/data/legal.elefant.rumble")),
            Path::new("/data/legal.elefant.rumble/settings.json")
        );
    }

    #[test]
    fn settings_survive_a_save_and_a_fresh_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = settings_path_in(dir.path());

        save_settings_to(&path, sample_settings()).unwrap();

        assert_eq!(read_settings(&path).unwrap(), Some(sample_settings()));
    }

    #[test]
    fn settings_missing_file_reads_as_nothing_saved() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(read_settings(&settings_path_in(dir.path())).unwrap(), None);
    }

    #[test]
    fn settings_corrupt_file_is_an_error_not_a_reset() {
        let dir = tempfile::tempdir().unwrap();
        let path = settings_path_in(dir.path());
        std::fs::write(&path, b"{not json").unwrap();

        let err = read_settings(&path).unwrap_err();

        assert!(err.contains("failed to parse"), "got: {}", err);
    }

    #[test]
    fn settings_non_object_json_is_corrupt() {
        let dir = tempfile::tempdir().unwrap();
        let path = settings_path_in(dir.path());
        std::fs::write(&path, b"[1, 2]").unwrap();

        assert!(read_settings(&path).is_err());
    }

    #[test]
    fn settings_save_keeps_top_level_groups_it_was_not_sent() {
        let dir = tempfile::tempdir().unwrap();
        let path = settings_path_in(dir.path());
        std::fs::write(&path, br#"{"backendMode": "byok", "appearance": {"theme": "light"}}"#).unwrap();

        save_settings_to(&path, settings_of(serde_json::json!({"appearance": {"theme": "dark"}}))).unwrap();

        assert_eq!(
            read_settings(&path).unwrap(),
            Some(settings_of(serde_json::json!({
                "backendMode": "byok",
                "appearance": {"theme": "dark"},
            })))
        );
    }

    #[test]
    fn settings_save_moves_a_corrupt_file_aside_instead_of_overwriting_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = settings_path_in(dir.path());
        std::fs::write(&path, b"{not json").unwrap();

        let aside = save_settings_to(&path, sample_settings()).unwrap().unwrap();

        assert_eq!(std::fs::read(&aside).unwrap(), b"{not json");
        assert_eq!(corrupt_asides(dir.path()), vec![aside]);
        assert_eq!(read_settings(&path).unwrap(), Some(sample_settings()));
    }

    #[test]
    fn settings_invalid_utf8_file_is_moved_aside_like_any_corrupt_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = settings_path_in(dir.path());
        std::fs::write(&path, b"{\"a\": \"\xff\xfe\"}").unwrap();

        assert!(read_settings(&path).unwrap_err().contains("failed to parse"));
        let aside = save_settings_to(&path, sample_settings()).unwrap().unwrap();

        assert_eq!(std::fs::read(&aside).unwrap(), b"{\"a\": \"\xff\xfe\"}");
        assert_eq!(read_settings(&path).unwrap(), Some(sample_settings()));
    }

    #[test]
    fn settings_two_corrupt_saves_keep_two_asides() {
        let dir = tempfile::tempdir().unwrap();
        let path = settings_path_in(dir.path());

        std::fs::write(&path, b"first").unwrap();
        save_settings_to(&path, sample_settings()).unwrap();
        std::fs::write(&path, b"second").unwrap();
        save_settings_to(&path, sample_settings()).unwrap();

        let mut kept: Vec<Vec<u8>> =
            corrupt_asides(dir.path()).iter().map(|p| std::fs::read(p).unwrap()).collect();
        kept.sort();
        assert_eq!(kept, vec![b"first".to_vec(), b"second".to_vec()]);
    }

    #[test]
    fn settings_save_over_a_valid_file_moves_nothing_aside() {
        let dir = tempfile::tempdir().unwrap();
        let path = settings_path_in(dir.path());
        save_settings_to(&path, sample_settings()).unwrap();

        assert_eq!(save_settings_to(&path, sample_settings()).unwrap(), None);
        assert!(corrupt_asides(dir.path()).is_empty());
    }

    #[test]
    fn settings_save_refuses_to_write_over_an_unreadable_path() {
        let dir = tempfile::tempdir().unwrap();
        let path = settings_path_in(dir.path());
        std::fs::create_dir(&path).unwrap();

        let err = save_settings_to(&path, sample_settings()).unwrap_err();

        assert!(err.starts_with(&format!("couldn't save settings to {}: ", path.display())), "got: {}", err);
        assert!(path.is_dir());
    }

    #[test]
    fn settings_write_leaves_only_the_settings_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = settings_path_in(dir.path());

        save_settings_to(&path, sample_settings()).unwrap();

        assert_eq!(entries(dir.path()), vec![path]);
    }

    #[cfg(unix)]
    #[test]
    fn settings_write_replaces_the_file_rather_than_rewriting_it_in_place() {
        use std::io::Read;
        let dir = tempfile::tempdir().unwrap();
        let path = settings_path_in(dir.path());
        std::fs::write(&path, b"{}").unwrap();
        let mut held = std::fs::File::open(&path).unwrap();

        save_settings_to(&path, sample_settings()).unwrap();

        let mut seen = String::new();
        held.read_to_string(&mut seen).unwrap();
        assert_eq!(seen, "{}");
    }

    #[test]
    fn settings_write_creates_missing_parent_dir() {
        let dir = tempfile::tempdir().unwrap();
        let path = settings_path_in(&dir.path().join("not-yet-created"));

        save_settings_to(&path, sample_settings()).unwrap();

        assert_eq!(read_settings(&path).unwrap(), Some(sample_settings()));
    }

    #[test]
    fn settings_write_error_names_settings_and_the_path() {
        let dir = tempfile::tempdir().unwrap();
        let blocker = dir.path().join("a-file");
        std::fs::write(&blocker, b"").unwrap();
        let path = settings_path_in(&blocker);

        let err = write_settings(&path, &sample_settings()).unwrap_err();

        assert!(err.starts_with("couldn't save settings to "), "got: {}", err);
        assert!(err.contains(&path.display().to_string()), "got: {}", err);
    }

    #[cfg(unix)]
    #[test]
    fn settings_write_is_owner_only_0600() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = settings_path_in(dir.path());

        save_settings_to(&path, sample_settings()).unwrap();

        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn save_templates_folder_persists_path_and_keeps_other_settings() {
        let dir = tempfile::tempdir().unwrap();
        let path = settings_path_in(dir.path());
        save_settings_to(
            &path,
            settings_of(serde_json::json!({"localConfig": {"host": "http://127.0.0.1", "port": "11434"}})),
        )
        .unwrap();

        save_templates_folder_to(&path, "/firm/templates").unwrap();

        let stored = read_settings(&path).unwrap().unwrap();
        assert_eq!(
            stored.get("workspace").and_then(|w| w.get("templatesPath")).and_then(|v| v.as_str()),
            Some("/firm/templates")
        );
        assert_eq!(
            stored.get("localConfig").and_then(|c| c.get("port")).and_then(|v| v.as_str()),
            Some("11434")
        );
    }

    #[test]
    fn save_settings_ignores_webview_templates_path_and_preserves_host_picked_path() {
        let dir = tempfile::tempdir().unwrap();
        let path = settings_path_in(dir.path());

        // First: no host-picked path yet -> webview cannot inject one via save_settings.
        save_settings_to(
            &path,
            settings_of(serde_json::json!({
                "workspace": {"templatesPath": "/etc"},
                "localConfig": {"host": "http://127.0.0.1", "port": "11434"}
            })),
        )
        .unwrap();
        let stored = read_settings(&path).unwrap().unwrap();
        assert_eq!(templates_folder(&stored), None);

        // Second: host picks a folder -> subsequent save_settings with arbitrary path keeps host path.
        save_templates_folder_to(&path, "/firm/templates").unwrap();
        save_settings_to(
            &path,
            settings_of(serde_json::json!({
                "workspace": {"templatesPath": "/etc/passwd"},
                "localConfig": {"host": "http://localhost", "port": "11435", "model": "llama3.2"}
            })),
        )
        .unwrap();
        let stored = read_settings(&path).unwrap().unwrap();
        assert_eq!(templates_folder(&stored), Some(PathBuf::from("/firm/templates")));
        assert_eq!(
            stored.get("localConfig").and_then(|c| c.get("model")).and_then(|v| v.as_str()),
            Some("llama3.2")
        );

        // Third: malformed non-object workspace cannot wipe templatesPath.
        save_settings_to(&path, settings_of(serde_json::json!({"workspace": "evil"}))).unwrap();
        let stored = read_settings(&path).unwrap().unwrap();
        assert_eq!(templates_folder(&stored), Some(PathBuf::from("/firm/templates")));
    }

    // --- make_http_request (wiremock) ---

    use wiremock::matchers::{bearer_token, body_json, body_string_contains, header, method, path, query_param};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[test]
    fn llm_route_timeout_outlasts_default() {
        assert!(LLM_TIMEOUT_SECS > DEFAULT_TIMEOUT_SECS);
        assert_eq!(REQUEST_TIMEOUTS.default, Duration::from_secs(30));
        for path in [
            "/clarify", "/translate", "/translate/", "/summarise/text",
            "/summarise/document", "/chats/123/message",
        ] {
            assert_eq!(timeout_for_path(path, &REQUEST_TIMEOUTS), REQUEST_TIMEOUTS.llm, "{path}");
        }
        for path in [
            "/health", "/documents", "/extract", "/translate-extra",
            "/summarise-extra/text", "/chats", "/chats/123/messages",
            "/chats/123/stream", "/chats//message", "/chats/123/message/extra",
        ] {
            assert_eq!(timeout_for_path(path, &REQUEST_TIMEOUTS), REQUEST_TIMEOUTS.default, "{path}");
        }
    }

    #[tokio::test]
    async fn llm_route_slow_model_outlasts_default() {
        let server = MockServer::start().await;
        for route in ["/translate", "/health"] {
            Mock::given(method("POST"))
                .and(path(route))
                .respond_with(
                    ResponseTemplate::new(200)
                        .set_body_json(serde_json::json!({"text": "translated"}))
                        .set_delay(Duration::from_millis(250)),
                )
                .expect(1)
                .mount(&server)
                .await;
        }
        let timeouts = RequestTimeouts {
            default: Duration::from_millis(50),
            llm: Duration::from_secs(5),
        };
        // Both requests must override the client's own shorter default.
        install_tls_crypto_provider();
        let http = Client::builder()
            .no_proxy()
            .timeout(Duration::from_millis(10))
            .build()
            .unwrap();
        let translated = make_http_request(
            &http, &format!("{}/translate?language=fr", server.uri()), "POST",
            None, None, None, None, &timeouts,
        ).await;
        assert_eq!(translated.unwrap(), serde_json::json!({"text": "translated"}));
        let started = std::time::Instant::now();
        let ordinary = make_http_request(
            &http, &format!("{}/health", server.uri()), "POST",
            None, None, None, None, &timeouts,
        ).await;
        assert!(ordinary.unwrap_err().contains("error sending request"));
        assert!(started.elapsed() >= timeouts.default);
    }

    #[tokio::test]
    async fn http_get_returns_json() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/data"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({"ok": true})))
            .mount(&server)
            .await;

        let http = http_client();
        let url = format!("{}/data", server.uri());
        let result = make_http_request(&http, &url, "GET", None, None, None, None, &REQUEST_TIMEOUTS).await;
        assert_eq!(result.unwrap(), serde_json::json!({"ok": true}));
    }

    #[tokio::test]
    async fn http_post_sends_json_body() {
        let server = MockServer::start().await;
        let payload = serde_json::json!({"name": "test"});
        Mock::given(method("POST"))
            .and(path("/items"))
            .and(body_json(&payload))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({"id": "1"})))
            .mount(&server)
            .await;

        let http = http_client();
        let url = format!("{}/items", server.uri());
        let result = make_http_request(&http, &url, "POST", Some(payload), None, None, None, &REQUEST_TIMEOUTS).await;
        assert_eq!(result.unwrap(), serde_json::json!({"id": "1"}));
    }

    #[tokio::test]
    async fn http_put_forwards_method() {
        let server = MockServer::start().await;
        Mock::given(method("PUT"))
            .and(path("/items/1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({"updated": true})))
            .mount(&server)
            .await;

        let http = http_client();
        let url = format!("{}/items/1", server.uri());
        let result = make_http_request(&http, &url, "PUT", None, None, None, None, &REQUEST_TIMEOUTS).await;
        assert_eq!(result.unwrap(), serde_json::json!({"updated": true}));
    }

    #[tokio::test]
    async fn http_patch_forwards_method() {
        let server = MockServer::start().await;
        Mock::given(method("PATCH"))
            .and(path("/items/1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({"patched": true})))
            .mount(&server)
            .await;

        let http = http_client();
        let url = format!("{}/items/1", server.uri());
        let result = make_http_request(&http, &url, "PATCH", None, None, None, None, &REQUEST_TIMEOUTS).await;
        assert_eq!(result.unwrap(), serde_json::json!({"patched": true}));
    }

    #[tokio::test]
    async fn http_delete_forwards_method() {
        let server = MockServer::start().await;
        Mock::given(method("DELETE"))
            .and(path("/items/1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({"deleted": true})))
            .mount(&server)
            .await;

        let http = http_client();
        let url = format!("{}/items/1", server.uri());
        let result = make_http_request(&http, &url, "DELETE", None, None, None, None, &REQUEST_TIMEOUTS).await;
        assert_eq!(result.unwrap(), serde_json::json!({"deleted": true}));
    }

    #[tokio::test]
    async fn http_unsupported_method_returns_error() {
        let http = http_client();
        let result = make_http_request(&http, "http://localhost", "TRACE", None, None, None, None, &REQUEST_TIMEOUTS).await;
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("unsupported HTTP method"));
    }

    #[tokio::test]
    async fn http_query_params_appended() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/search"))
            .and(query_param("foo", "bar"))
            .and(query_param("n", "42"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({"found": true})))
            .mount(&server)
            .await;

        let http = http_client();
        let url = format!("{}/search", server.uri());
        let params = serde_json::json!({"foo": "bar", "n": 42});
        let result = make_http_request(&http, &url, "GET", None, Some(params), None, None, &REQUEST_TIMEOUTS).await;
        assert_eq!(result.unwrap(), serde_json::json!({"found": true}));
    }

    #[tokio::test]
    async fn http_auth_token_injected_as_bearer() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/secure"))
            .and(bearer_token("test-token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({"auth": true})))
            .mount(&server)
            .await;

        let http = http_client();
        let url = format!("{}/secure", server.uri());
        let result =
            make_http_request(&http, &url, "GET", None, None, Some("test-token"), None, &REQUEST_TIMEOUTS).await;
        assert_eq!(result.unwrap(), serde_json::json!({"auth": true}));
    }

    #[tokio::test]
    async fn http_no_auth_omits_header() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/open"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({"open": true})))
            .expect(1)
            .mount(&server)
            .await;

        let http = http_client();
        let url = format!("{}/open", server.uri());
        let result = make_http_request(&http, &url, "GET", None, None, None, None, &REQUEST_TIMEOUTS).await;
        assert_eq!(result.unwrap(), serde_json::json!({"open": true}));
        // Verify the mock was hit (no auth header required)
    }

    #[tokio::test]
    async fn http_4xx_returns_error_with_status() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/missing"))
            .respond_with(ResponseTemplate::new(404).set_body_string("not found"))
            .mount(&server)
            .await;

        let http = http_client();
        let url = format!("{}/missing", server.uri());
        let result = make_http_request(&http, &url, "GET", None, None, None, None, &REQUEST_TIMEOUTS).await;
        let err = result.unwrap_err();
        assert!(err.contains("API error 404"), "got: {}", err);
        assert!(err.contains("not found"), "got: {}", err);
    }

    #[tokio::test]
    async fn http_5xx_returns_error_with_body() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/crash"))
            .respond_with(ResponseTemplate::new(500).set_body_string("internal failure"))
            .mount(&server)
            .await;

        let http = http_client();
        let url = format!("{}/crash", server.uri());
        let result = make_http_request(&http, &url, "GET", None, None, None, None, &REQUEST_TIMEOUTS).await;
        let err = result.unwrap_err();
        assert!(err.contains("API error 500"), "got: {}", err);
        assert!(err.contains("internal failure"), "got: {}", err);
    }

    #[tokio::test]
    async fn http_connection_refused_returns_error() {
        let http = http_client();
        // Use a port that's almost certainly not listening
        let result =
            make_http_request(&http, "http://127.0.0.1:1", "GET", None, None, None, None, &REQUEST_TIMEOUTS).await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn http_empty_body_returns_empty_json_object() {
        let server = MockServer::start().await;
        Mock::given(method("DELETE"))
            .and(path("/items/1"))
            .respond_with(ResponseTemplate::new(200).set_body_string(""))
            .mount(&server)
            .await;

        let http = http_client();
        let url = format!("{}/items/1", server.uri());
        let result = make_http_request(&http, &url, "DELETE", None, None, None, None, &REQUEST_TIMEOUTS).await;
        assert_eq!(result.unwrap(), serde_json::json!({}));
    }

    // --- decode_filename ---

    #[test]
    fn decode_filename_passes_through_ascii() {
        assert_eq!(decode_filename("contract.pdf").unwrap(), "contract.pdf");
    }

    #[test]
    fn decode_filename_decodes_percent_encoded_unicode() {
        // encodeURIComponent("合同.pdf") on the TS side
        assert_eq!(
            decode_filename("%E5%90%88%E5%90%8C.pdf").unwrap(),
            "合同.pdf"
        );
    }

    // --- post_extract_multipart (wiremock) ---

    const TEST_EXTRACT_TIMEOUT: Duration = Duration::from_secs(5);

    #[tokio::test]
    async fn extract_sends_file_part_and_secret_header() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/extract"))
            .and(header(SECRET_HEADER, "test-secret"))
            .and(body_string_contains("filename=\"contract.pdf\""))
            .and(body_string_contains("Clause one."))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(serde_json::json!({"text": "Clause one."})),
            )
            .mount(&server)
            .await;

        let http = http_client();
        let result = post_extract_multipart(
            &http,
            &server.uri(),
            "test-secret",
            "contract.pdf",
            b"Clause one.".to_vec(),
            TEST_EXTRACT_TIMEOUT,
        )
        .await;
        assert_eq!(result.unwrap(), "Clause one.");
    }

    #[tokio::test]
    async fn extract_422_surfaces_detail_message() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/extract"))
            .respond_with(ResponseTemplate::new(422).set_body_json(
                serde_json::json!({"detail": "Unsupported file type: contract.doc"}),
            ))
            .mount(&server)
            .await;

        let http = http_client();
        let result = post_extract_multipart(
            &http,
            &server.uri(),
            "test-secret",
            "contract.doc",
            b"anything".to_vec(),
            TEST_EXTRACT_TIMEOUT,
        )
        .await;
        assert_eq!(
            result.unwrap_err(),
            "Unsupported file type: contract.doc"
        );
    }

    #[tokio::test]
    async fn extract_500_surfaces_generic_message_not_raw_body() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/extract"))
            .respond_with(
                ResponseTemplate::new(500)
                    .set_body_string("<html>Internal Server Error - stack trace here</html>"),
            )
            .mount(&server)
            .await;

        let http = http_client();
        let result = post_extract_multipart(
            &http,
            &server.uri(),
            "test-secret",
            "contract.pdf",
            b"bytes".to_vec(),
            TEST_EXTRACT_TIMEOUT,
        )
        .await;
        let err = result.unwrap_err();
        assert_eq!(err, "extraction failed");
        assert!(!err.contains("stack trace"), "must not leak raw body: {}", err);
    }

    #[tokio::test]
    async fn extract_413_surfaces_upload_limit_message() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/extract"))
            .respond_with(ResponseTemplate::new(413).set_body_json(
                serde_json::json!({"detail": "This file is larger than the 50 MB upload limit."}),
            ))
            .mount(&server)
            .await;

        let http = http_client();
        let result = post_extract_multipart(
            &http,
            &server.uri(),
            "test-secret",
            "bundle.pdf",
            b"bytes".to_vec(),
            TEST_EXTRACT_TIMEOUT,
        )
        .await;
        assert_eq!(
            result.unwrap_err(),
            "This file is larger than the 50 MB upload limit."
        );
    }

    #[tokio::test]
    async fn extract_over_upload_limit_is_refused_before_sending() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/extract"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(serde_json::json!({"text": "sent"})),
            )
            .expect(0)
            .mount(&server)
            .await;

        let http = http_client();
        let result = post_extract_multipart(
            &http,
            &server.uri(),
            "test-secret",
            "bundle.pdf",
            vec![0; MAX_UPLOAD_BYTES + 1],
            TEST_EXTRACT_TIMEOUT,
        )
        .await;
        assert_eq!(
            result.unwrap_err(),
            "This file is larger than the 50 MB upload limit."
        );
    }

    #[tokio::test]
    async fn extract_at_upload_limit_is_sent() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/extract"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(serde_json::json!({"text": "sent"})),
            )
            .expect(1)
            .mount(&server)
            .await;

        let http = http_client();
        let result = post_extract_multipart(
            &http,
            &server.uri(),
            "test-secret",
            "bundle.pdf",
            vec![0; MAX_UPLOAD_BYTES],
            TEST_EXTRACT_TIMEOUT,
        )
        .await;
        assert_eq!(result.unwrap(), "sent");
    }

    #[tokio::test]
    async fn extract_timeout_says_extraction_is_slow_not_unreachable() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/extract"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({"text": "late"}))
                    .set_delay(Duration::from_millis(500)),
            )
            .mount(&server)
            .await;

        let http = http_client();
        let result = post_extract_multipart(
            &http,
            &server.uri(),
            "test-secret",
            "bundle.pdf",
            b"bytes".to_vec(),
            Duration::from_millis(50),
        )
        .await;
        assert_eq!(result.unwrap_err(), EXTRACT_TIMEOUT_MESSAGE);
    }

    // --- migrate_data_dir ---

    fn write_files(dir: &Path, names: &[&str], tag: &str) {
        std::fs::create_dir_all(dir).unwrap();
        for name in names {
            std::fs::write(dir.join(name), format!("{} {}", tag, name)).unwrap();
        }
    }

    fn read(path: PathBuf) -> String {
        std::fs::read_to_string(path).unwrap()
    }

    fn names_in(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> =
            entries(dir).iter().map(|p| p.file_name().unwrap().to_string_lossy().into_owned()).collect();
        names.sort();
        names
    }

    fn roaming_and_local() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let old = root.path().join("Roaming").join("legal.elefant.rumble");
        let new = root.path().join("Local").join("legal.elefant.rumble");
        (root, old, new)
    }

    /// A non-empty directory where rumble.db should land: the WAL and SHM get placed, the database doesn't.
    fn block_db_placement(new: &Path) {
        std::fs::create_dir_all(new.join("rumble.db").join("occupied")).unwrap();
    }

    #[test]
    fn migration_copies_db_wal_and_shm_then_clears_the_old_dir() {
        let (_root, old, new) = roaming_and_local();
        write_files(&old, DB_FILES, "old");
        write_files(&old, &[SIDECAR_PIDFILE], "old");

        assert_eq!(
            migrate_data_dir(&old, &new).unwrap(),
            Migration::Copied { files: DB_FILES.to_vec(), left_behind: vec![] }
        );
        for name in DB_FILES {
            assert_eq!(read(new.join(name)), format!("old {}", name));
        }
        assert!(names_in(&old).is_empty(), "left in old: {:?}", names_in(&old));
    }

    #[test]
    fn migration_run_twice_is_a_no_op_the_second_time() {
        let (_root, old, new) = roaming_and_local();
        write_files(&old, DB_FILES, "old");
        migrate_data_dir(&old, &new).unwrap();

        assert_eq!(migrate_data_dir(&old, &new).unwrap(), Migration::NotNeeded);
        assert_eq!(read(new.join("rumble.db")), "old rumble.db");
    }

    #[test]
    fn failed_migration_leaves_the_old_dir_untouched_and_no_debris_in_the_new() {
        let (_root, old, new) = roaming_and_local();
        write_files(&old, DB_FILES, "old");
        block_db_placement(&new);

        assert!(migrate_data_dir(&old, &new).is_err());
        for name in DB_FILES {
            assert_eq!(read(old.join(name)), format!("old {}", name));
        }
        assert_eq!(names_in(&new), vec!["rumble.db"]); // only the obstacle
        assert_eq!(active_data_dir(&old, &new), old);
    }

    #[test]
    fn a_stale_wal_in_the_new_dir_is_never_replayed_over_the_migrated_db() {
        let (_root, old, new) = roaming_and_local();
        write_files(&old, &["rumble.db"], "old"); // cleanly closed: no WAL
        write_files(&new, &["rumble.db-wal", "rumble.db-shm"], "stale");

        migrate_data_dir(&old, &new).unwrap();

        assert_eq!(read(new.join("rumble.db")), "old rumble.db");
        assert!(!new.join("rumble.db-wal").exists());
        assert!(!new.join("rumble.db-shm").exists());
    }

    #[test]
    fn a_retry_after_a_crash_that_placed_a_wal_migrates_the_old_wal_intact() {
        let (_root, old, new) = roaming_and_local();
        write_files(&old, DB_FILES, "old");
        // An earlier run crashed after placing its WAL; this run fails too; then one succeeds.
        write_files(&new, &["rumble.db-wal"], "stale");
        block_db_placement(&new);
        assert!(migrate_data_dir(&old, &new).is_err());
        assert_eq!(read(old.join("rumble.db-wal")), "old rumble.db-wal");

        std::fs::remove_dir_all(new.join("rumble.db")).unwrap();
        migrate_data_dir(&old, &new).unwrap();
        for name in DB_FILES {
            assert_eq!(read(new.join(name)), format!("old {}", name));
        }
    }

    #[test]
    fn a_crash_after_placing_the_db_but_before_clearing_old_uses_the_new_copy() {
        let (_root, old, new) = roaming_and_local();
        write_files(&old, DB_FILES, "old");
        write_files(&new, DB_FILES, "old"); // the copy completed; the old files were not yet removed

        assert_eq!(migrate_data_dir(&old, &new).unwrap(), Migration::BothPresent);
        assert_eq!(active_data_dir(&old, &new), new);
        assert_eq!(names_in(&old).len(), 3, "the old copy is left alone");
    }

    #[test]
    fn migration_removes_temp_copies_left_by_an_earlier_run() {
        let (_root, old, new) = roaming_and_local();
        write_files(&old, &["rumble.db"], "old");
        write_files(&new, &["rumble.db.migrating-0000"], "stale");

        migrate_data_dir(&old, &new).unwrap();

        assert_eq!(names_in(&new), vec!["rumble.db"]);
    }

    #[test]
    fn migration_is_a_no_op_when_both_dirs_are_the_same() {
        let (_root, old, _new) = roaming_and_local();
        write_files(&old, DB_FILES, "old");

        assert_eq!(migrate_data_dir(&old, &old).unwrap(), Migration::NotNeeded);
        assert_eq!(names_in(&old).len(), 3);
    }

    #[test]
    fn migration_ignores_a_local_dir_that_exists_without_a_db() {
        let (_root, old, new) = roaming_and_local();
        write_files(&old, &["rumble.db"], "old");
        std::fs::create_dir_all(new.join("EBWebView")).unwrap();

        assert_eq!(
            migrate_data_dir(&old, &new).unwrap(),
            Migration::Copied { files: vec!["rumble.db"], left_behind: vec![] }
        );
        assert_eq!(names_in(&new), vec!["EBWebView", "rumble.db"]);
    }

    #[test]
    fn migration_is_a_no_op_when_the_old_dir_has_no_db() {
        let (_root, old, new) = roaming_and_local();

        assert_eq!(migrate_data_dir(&old, &new).unwrap(), Migration::NotNeeded);
        assert!(!new.exists());
        assert_eq!(active_data_dir(&old, &new), new);
    }

    // --- bundled_helper ---

    #[test]
    fn the_macos_sidecar_is_the_helper_sealed_in_the_app_bundle() {
        let exe = Path::new("/Applications/Elefant - Rumble.app/Contents/MacOS/elefant_rumble");
        assert_eq!(
            bundled_helper(exe),
            Some(PathBuf::from(
                "/Applications/Elefant - Rumble.app/Contents/Helpers/rumble-sidecar.app/Contents/MacOS/rumble-sidecar"
            ))
        );
    }

    // --- delete_local_data_files / delete_after_sidecar_exit ---

    #[test]
    fn delete_local_data_files_removes_db_files_pidfile_and_temps_only() {
        let dir = tempfile::tempdir().unwrap();
        write_files(dir.path(), DB_FILES, "x");
        write_files(dir.path(), &[SIDECAR_PIDFILE, "rumble.db.migrating-1", "unrelated.txt"], "x");

        delete_local_data_files(dir.path()).unwrap();

        assert_eq!(names_in(dir.path()), vec!["unrelated.txt"]);
    }

    #[test]
    fn delete_local_data_files_succeeds_when_nothing_is_there() {
        let dir = tempfile::tempdir().unwrap();
        assert!(delete_local_data_files(&dir.path().join("never-created")).is_ok());
    }

    #[test]
    fn delete_is_refused_while_the_sidecar_is_starting() {
        let dir = tempfile::tempdir().unwrap();
        let pidfile = dir.path().join(SIDECAR_PIDFILE);
        std::fs::write(&pidfile, "123").unwrap();
        assert_eq!(check_ready_to_delete(true, false, &pidfile).unwrap_err(), SIDECAR_STARTING_MESSAGE);
    }

    #[test]
    fn delete_is_refused_when_the_running_sidecar_has_no_pidfile() {
        let dir = tempfile::tempdir().unwrap();
        let pidfile = dir.path().join(SIDECAR_PIDFILE);
        assert_eq!(check_ready_to_delete(true, true, &pidfile).unwrap_err(), SIDECAR_PIDFILE_MISSING_MESSAGE);
    }

    #[test]
    fn delete_may_proceed_once_the_sidecar_runs_with_its_pidfile() {
        let dir = tempfile::tempdir().unwrap();
        let pidfile = dir.path().join(SIDECAR_PIDFILE);
        std::fs::write(&pidfile, "123").unwrap();
        assert!(check_ready_to_delete(true, true, &pidfile).is_ok());
    }

    #[tokio::test]
    async fn delete_waits_for_the_sidecar_to_release_the_db_then_deletes() {
        let dir = tempfile::tempdir().unwrap();
        write_files(dir.path(), DB_FILES, "x");
        let pidfile = dir.path().join(SIDECAR_PIDFILE);
        std::fs::write(&pidfile, "123").unwrap();
        let exiting_sidecar = {
            let pidfile = pidfile.clone();
            tokio::spawn(async move {
                tokio::time::sleep(SIDECAR_STOP_POLL * 2).await;
                std::fs::remove_file(pidfile).unwrap();
            })
        };

        delete_after_sidecar_exit(&pidfile, &[dir.path()], SIDECAR_STOP_TIMEOUT).await.unwrap();

        assert!(names_in(dir.path()).is_empty());
        exiting_sidecar.await.unwrap();
    }

    #[tokio::test]
    async fn delete_deletes_nothing_when_the_sidecar_never_lets_go() {
        let dir = tempfile::tempdir().unwrap();
        write_files(dir.path(), DB_FILES, "x");
        let pidfile = dir.path().join(SIDECAR_PIDFILE);
        std::fs::write(&pidfile, "123").unwrap();

        let result = delete_after_sidecar_exit(&pidfile, &[dir.path()], SIDECAR_STOP_POLL * 3).await;

        assert_eq!(result.unwrap_err(), SIDECAR_STOP_TIMEOUT_MESSAGE);
        assert_eq!(names_in(dir.path()).len(), 4);
    }

    // --- Real child-process graceful shutdown & pidfile cleanup (P0-1) ---

    struct TestStdChild {
        child: std::process::Child,
        exit_status: Option<std::process::ExitStatus>,
    }

    impl StoppableChild for TestStdChild {
        fn pid(&self) -> u32 {
            self.child.id()
        }

        fn close_stdin(&mut self) {
            let _ = self.child.stdin.take();
        }

        fn has_exited(&mut self) -> bool {
            if self.exit_status.is_some() {
                return true;
            }
            if let Ok(Some(status)) = self.child.try_wait() {
                self.exit_status = Some(status);
                return true;
            }
            false
        }

        fn wait_exited(&mut self, timeout: Duration) -> bool {
            let deadline = std::time::Instant::now() + timeout;
            while !self.has_exited() {
                if std::time::Instant::now() >= deadline {
                    return false;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            true
        }

        fn force_kill(&mut self) {
            let _ = self.child.kill();
            if let Ok(status) = self.child.wait() {
                self.exit_status = Some(status);
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn graceful_stop_lets_real_child_remove_pidfile_and_delete_local_data() {
        use std::io::BufRead;
        let dir = tempfile::tempdir().unwrap();
        write_files(dir.path(), DB_FILES, "x");
        let pidfile = dir.path().join(SIDECAR_PIDFILE);

        // Real child process that writes sidecar.pid, traps SIGTERM to close cleanly
        // and remove sidecar.pid (just like FastAPI's lifespan finally block), then waits.
        let mut child = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                "pidfile=\"$1\"; \
                 echo $$ > \"$pidfile\"; \
                 trap 'rm -f \"$pidfile\"; exit 0' TERM; \
                 echo READY; \
                 while true; do sleep 1; done",
                "--",
                pidfile.to_str().unwrap(),
            ])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();

        let stdout = child.stdout.take().unwrap();
        let mut line = String::new();
        std::io::BufReader::new(stdout).read_line(&mut line).unwrap();
        assert_eq!(line.trim(), "READY");
        assert!(pidfile.is_file(), "child must have written sidecar.pid");

        let mut managed = TestStdChild { child, exit_status: None };
        let stopped = stop_child_gracefully(&mut managed, Some(&pidfile), Duration::from_secs(5));
        assert!(stopped, "real child must stop gracefully on SIGTERM");
        assert_eq!(
            managed.exit_status.and_then(|s| s.code()),
            Some(0),
            "child must exit cleanly via SIGTERM trap, not SIGKILL"
        );
        assert!(!pidfile.exists(), "child's SIGTERM handler must remove sidecar.pid");

        delete_after_sidecar_exit(&pidfile, &[dir.path()], SIDECAR_STOP_TIMEOUT)
            .await
            .unwrap();
        assert!(names_in(dir.path()).is_empty(), "all DB files must be deleted after clean stop");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn graceful_stop_escalates_to_sigkill_and_cleans_stale_pidfile_when_child_ignores_term() {
        use std::io::BufRead;
        let dir = tempfile::tempdir().unwrap();
        write_files(dir.path(), DB_FILES, "x");
        let pidfile = dir.path().join(SIDECAR_PIDFILE);

        // Real child process that ignores SIGTERM so stop_child_gracefully must escalate.
        let mut child = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                "pidfile=\"$1\"; \
                 trap '' TERM; \
                 echo $$ > \"$pidfile\"; \
                 echo READY; \
                 while true; do sleep 1; done",
                "--",
                pidfile.to_str().unwrap(),
            ])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();

        let stdout = child.stdout.take().unwrap();
        let mut line = String::new();
        std::io::BufReader::new(stdout).read_line(&mut line).unwrap();
        assert_eq!(line.trim(), "READY");
        assert!(pidfile.is_file());

        let mut managed = TestStdChild { child, exit_status: None };
        let stopped = stop_child_gracefully(&mut managed, Some(&pidfile), Duration::from_millis(200));
        assert!(stopped, "hung child must be force-killed after graceful timeout");
        assert!(
            managed.exit_status.and_then(|s| s.code()).is_none(),
            "escalated child should be terminated by signal"
        );
        assert!(!pidfile.exists(), "stale sidecar.pid must be removed once child is confirmed dead");

        delete_after_sidecar_exit(&pidfile, &[dir.path()], SIDECAR_STOP_TIMEOUT)
            .await
            .unwrap();
        assert!(names_in(dir.path()).is_empty());
    }

    #[test]
    fn remove_stale_pidfile_never_unlinks_another_instances_pidfile() {
        let dir = tempfile::tempdir().unwrap();
        let pidfile = dir.path().join(SIDECAR_PIDFILE);
        std::fs::write(&pidfile, "999999\n").unwrap();
        remove_stale_pidfile(Some(&pidfile), 123456);
        assert!(pidfile.exists(), "must not remove pidfile belonging to a different pid");
        remove_stale_pidfile(Some(&pidfile), 999999);
        assert!(!pidfile.exists(), "must remove pidfile matching the confirmed dead pid");
    }

    #[test]
    fn start_sidecar_stops_previous_sidecar_before_spawning_replacement() {
        let source = include_str!("lib.rs");
        let start = source.find("fn start_sidecar(").unwrap();
        let body = &source[start..start + source[start..].find("\nfn signal_sidecar_exited(").unwrap()];
        let kill_pos = body.find("kill_sidecar(&state);").unwrap();
        let spawn_pos = body.find(".spawn()").unwrap();
        assert!(
            kill_pos < spawn_pos,
            "start_sidecar must stop the old sidecar before spawning the replacement"
        );
    }

    // --- resolve_database_key ---

    const STORED_KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    /// Resolves with no keychain entry for a data dir whose rumble.db holds `db`
    /// (None: no rumble.db), returning the result and every key stored.
    fn resolve_with_no_entry(db: Option<&[u8]>) -> (Result<String, String>, Vec<String>) {
        let dir = tempfile::tempdir().unwrap();
        if let Some(bytes) = db {
            std::fs::write(dir.path().join(DB_MAIN_FILE), bytes).unwrap();
        }
        let mut stored = Vec::new();
        let result = resolve_database_key(Err(keyring::Error::NoEntry), dir.path(), |key| {
            stored.push(key.to_string());
            Ok(())
        });
        (result, stored)
    }

    #[test]
    fn osrng_secret_is_minted_distinct() {
        let first = resolve_with_no_entry(None).0.unwrap();
        let second = resolve_with_no_entry(None).0.unwrap();
        for key in [&first, &second] {
            assert_eq!(key.len(), 64);
            assert!(key.bytes().all(|byte| byte.is_ascii_hexdigit()));
        }
        assert_ne!(first, second);
    }

    #[test]
    fn a_missing_key_is_never_minted_over_an_encrypted_database() {
        let (result, stored) = resolve_with_no_entry(Some(&[0x5a; 4096]));
        assert_eq!((result, stored), (Err(DB_KEY_MISSING_MESSAGE.to_string()), vec![]));
    }

    #[test]
    fn a_missing_key_is_minted_and_stored_when_there_is_no_database() {
        let (result, stored) = resolve_with_no_entry(None);
        let key = result.unwrap();
        assert_eq!((key.len(), stored), (64, vec![key]));
    }

    #[test]
    fn a_missing_key_is_minted_for_a_plaintext_database_awaiting_encryption() {
        let mut plaintext = PLAINTEXT_SQLITE_HEADER.to_vec();
        plaintext.extend_from_slice(&[0; 4080]);
        let (result, stored) = resolve_with_no_entry(Some(&plaintext));
        assert_eq!(stored, vec![result.unwrap()]);
    }

    #[test]
    fn a_missing_key_is_minted_for_an_empty_database_file() {
        let (result, stored) = resolve_with_no_entry(Some(b""));
        assert_eq!(stored, vec![result.unwrap()]);
    }

    #[test]
    fn a_missing_key_is_never_minted_when_the_database_cannot_be_read() {
        let dir = tempfile::tempdir().unwrap();
        // A directory where the database belongs: present, but reading it fails.
        std::fs::create_dir(dir.path().join(DB_MAIN_FILE)).unwrap();
        let result = resolve_database_key(Err(keyring::Error::NoEntry), dir.path(), |_| panic!("stored a key"));
        assert_eq!(result.unwrap_err(), DB_KEY_MISSING_MESSAGE);
    }

    #[test]
    fn a_stored_key_is_used_as_is_and_nothing_is_stored() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(DB_MAIN_FILE), [0x5a; 4096]).unwrap();
        let result = resolve_database_key(Ok(STORED_KEY.to_string()), dir.path(), |_| panic!("stored a key"));
        assert_eq!(result.unwrap(), STORED_KEY);
    }

    #[test]
    fn keychain_read_failure_platform_failure_is_named() {
        let dir = tempfile::tempdir().unwrap();
        let result = resolve_database_key(
            Err(keyring::Error::PlatformFailure(Box::new(std::io::Error::other("User canceled the operation")))),
            dir.path(),
            |_| panic!("stored a key"),
        );
        assert_eq!(result, Err(DB_KEY_UNREADABLE_MESSAGE.to_string()));
        assert_eq!(
            DB_KEY_UNREADABLE_MESSAGE,
            "Rumble couldn't read its encryption key from the keychain. Quit and reopen Rumble, \
             and click Always Allow if macOS asks. Settings → Open logs folder has the details."
        );
    }

    #[test]
    fn keychain_read_failure_no_storage_access_is_named() {
        let dir = tempfile::tempdir().unwrap();
        let result = resolve_database_key(
            Err(keyring::Error::NoStorageAccess(Box::new(std::io::Error::other("keychain access denied")))),
            dir.path(),
            |_| panic!("stored a key"),
        );
        assert_eq!(result, Err(DB_KEY_UNREADABLE_MESSAGE.to_string()));
    }

    // --- resolve_sealed_database_key ---

    const OTHER_KEY: &str = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

    fn not_found() -> std::io::Result<Vec<u8>> {
        Err(std::io::Error::from(std::io::ErrorKind::NotFound))
    }

    fn opens_to(key: &str) -> impl FnOnce(&[u8]) -> Result<Zeroizing<Vec<u8>>, String> + '_ {
        move |_| Ok(Zeroizing::new(key.as_bytes().to_vec()))
    }

    #[test]
    fn a_sealed_key_is_used_without_touching_the_keychain() {
        let key = resolve_sealed_database_key(
            Ok(b"sealed".to_vec()),
            opens_to(STORED_KEY),
            || panic!("read the keychain"),
            |_| panic!("sealed again"),
        )
        .unwrap();
        assert_eq!((key.key.as_str(), key.sealed), (STORED_KEY, true));
    }

    #[test]
    fn a_sealed_key_that_will_not_open_never_falls_back_to_the_keychain() {
        let result = resolve_sealed_database_key(
            Ok(b"sealed".to_vec()),
            |_| Err("Secure Enclave open: interrupted".into()),
            || panic!("fell back to the keychain"),
            |_| panic!("sealed a key"),
        );
        assert_eq!(result.err(), Some(DB_KEY_UNREADABLE_MESSAGE.to_string()));
    }

    #[test]
    fn a_sealed_file_that_cannot_be_read_never_falls_back_to_the_keychain() {
        let result = resolve_sealed_database_key(
            Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied)),
            |_| panic!("opened"),
            || panic!("fell back to the keychain"),
            |_| panic!("sealed a key"),
        );
        assert_eq!(result.err(), Some(DB_KEY_UNREADABLE_MESSAGE.to_string()));
    }

    #[test]
    fn a_sealed_key_that_opens_to_something_else_is_refused() {
        let result = resolve_sealed_database_key(
            Ok(b"sealed".to_vec()),
            opens_to("not a database key"),
            || panic!("fell back to the keychain"),
            |_| panic!("sealed a key"),
        );
        assert_eq!(result.err(), Some(DB_KEY_UNREADABLE_MESSAGE.to_string()));
    }

    #[test]
    fn the_keychain_key_is_sealed_exactly_as_it_is() {
        let mut sealed = Vec::new();
        let key = resolve_sealed_database_key(not_found(), |_| panic!("opened"), || Ok(STORED_KEY.to_string()), |key| {
            sealed.push(key.to_string());
            Ok(())
        })
        .unwrap();
        assert_eq!((key.key.as_str(), key.sealed, sealed), (STORED_KEY, true, vec![STORED_KEY.to_string()]));
    }

    #[test]
    fn a_failed_seal_keeps_the_keychain_key_in_use_and_unretired() {
        let key = resolve_sealed_database_key(
            not_found(),
            |_| panic!("opened"),
            || Ok(STORED_KEY.to_string()),
            |_| Err("no hardware key, and software keys are not enabled".into()),
        )
        .unwrap();
        assert_eq!((key.key.as_str(), key.sealed), (STORED_KEY, false));
    }

    #[test]
    fn a_keychain_refusal_seals_nothing() {
        let result = resolve_sealed_database_key(
            not_found(),
            |_| panic!("opened"),
            || Err(DB_KEY_MISSING_MESSAGE.into()),
            |_| panic!("sealed a key"),
        );
        assert_eq!(result.err(), Some(DB_KEY_MISSING_MESSAGE.to_string()));
    }

    #[test]
    fn a_missing_key_over_an_encrypted_database_is_never_minted_or_sealed() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(DB_MAIN_FILE), [0x5a; 4096]).unwrap();
        let result = resolve_sealed_database_key(
            not_found(),
            |_| panic!("opened"),
            || resolve_database_key(Err(keyring::Error::NoEntry), dir.path(), |_| panic!("stored a key")),
            |_| panic!("sealed a key"),
        );
        assert_eq!(result.err(), Some(DB_KEY_MISSING_MESSAGE.to_string()));
    }

    /// Every Apple Silicon Mac has a Secure Enclave.
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    #[test]
    fn a_database_key_sealed_by_the_secure_enclave_reopens_on_the_next_start() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("keys").join(SEALED_DB_KEY_FILE);
        seal_database_key(STORED_KEY, &path).unwrap();
        let key = resolve_sealed_database_key(
            std::fs::read(&path),
            |sealed| keywrap::open(sealed).map(|(_, key)| key),
            || panic!("read the keychain"),
            |_| panic!("sealed again"),
        )
        .unwrap();
        assert_eq!((key.key.as_str(), key.sealed), (STORED_KEY, true));
    }

    #[test]
    fn a_sealed_file_is_resolved_without_opening_the_keychain() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(SEALED_DB_KEY_FILE), b"not a sealed key").unwrap();
        let result = database_key_with(dir.path(), dir.path(), || panic!("opened the keychain"));
        assert_eq!(result.err(), Some(DB_KEY_UNREADABLE_MESSAGE.to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn a_secret_file_is_owner_only_from_creation() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join(SEALED_DB_KEY_FILE);
        let mut mode_while_writing = 0;
        write_secret_atomically(&dest, |file| {
            mode_while_writing = file.metadata().unwrap().permissions().mode() & 0o777;
            Ok(())
        })
        .unwrap();
        let mode = std::fs::metadata(&dest).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode_while_writing, mode), (0o600, 0o600));
    }

    #[test]
    fn the_keychain_copy_is_retired_only_when_it_is_the_key_in_use() {
        assert!(keychain_copy_is_retirable(Ok(STORED_KEY.to_string()), STORED_KEY));
        assert!(!keychain_copy_is_retirable(Ok(OTHER_KEY.to_string()), STORED_KEY));
        assert!(!keychain_copy_is_retirable(Err(keyring::Error::NoEntry), STORED_KEY));
    }

    #[test]
    fn the_sealed_key_lives_beside_settings_in_the_local_data_dir_not_with_the_database() {
        assert!(!DB_FILES.contains(&SEALED_DB_KEY_FILE));
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(SEALED_DB_KEY_FILE), b"sealed").unwrap();
        delete_local_data_files(dir.path()).unwrap();
        assert!(dir.path().join(SEALED_DB_KEY_FILE).exists(), "deleting local data removed the sealed key");
    }

    #[tokio::test]
    async fn delete_may_proceed_when_no_sidecar_was_spawned() {
        let dir = tempfile::tempdir().unwrap();
        let pidfile = dir.path().join(SIDECAR_PIDFILE);
        assert!(check_ready_to_delete(false, false, &pidfile).is_ok());
    }

    // --- SseLines ---

    #[test]
    fn sse_lines_yields_data_payloads_from_crlf_lines() {
        let mut lines = SseLines::default();
        let payloads = lines.push(b"event: message\r\ndata: {\"a\":1}\r\n\r\n");
        assert_eq!(payloads, vec!["{\"a\":1}".to_string()]);
    }

    #[test]
    fn sse_lines_holds_a_partial_line_until_it_completes() {
        let mut lines = SseLines::default();
        assert!(lines.push(b"data: {\"type\":\"del").is_empty());
        assert_eq!(lines.push(b"ta\"}\n"), vec!["{\"type\":\"delta\"}".to_string()]);
    }

    #[test]
    fn sse_lines_keeps_a_utf8_character_split_across_chunks() {
        let mut lines = SseLines::default();
        let line = "data: 合同\n".as_bytes();
        // Split inside the three-byte encoding of 合.
        assert!(lines.push(&line[..7]).is_empty());
        assert_eq!(lines.push(&line[7..]), vec!["合同".to_string()]);
    }

    // --- relay_sse (wiremock) ---

    fn sse_body(events: &[serde_json::Value]) -> String {
        events
            .iter()
            .map(|e| format!("event: message\r\ndata: {}\r\n\r\n", e))
            .collect()
    }

    async fn relay_against(body: String, status: u16) -> (Result<String, String>, Vec<String>, MockServer) {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/chats/c/stream"))
            .respond_with(
                ResponseTemplate::new(status)
                    .insert_header("content-type", "text/event-stream")
                    .set_body_string(body),
            )
            .mount(&server)
            .await;
        let mut deltas = Vec::new();
        let result = relay_sse(
            &http_client(),
            &format!("{}/chats/c/stream", server.uri()),
            "test-secret",
            serde_json::json!({"text": "hi"}),
            &STREAM_TIMEOUTS,
            |d| {
                deltas.push(d);
                Ok(())
            },
        )
        .await;
        (result, deltas, server)
    }

    #[tokio::test]
    async fn relay_forwards_deltas_in_order_and_returns_done_text() {
        let body = sse_body(&[
            serde_json::json!({"type": "status", "value": "generating"}),
            serde_json::json!({"type": "delta", "value": "Hel"}),
            serde_json::json!({"type": "delta", "value": "lo"}),
            serde_json::json!({"type": "done", "value": "Hello"}),
        ]);
        let (result, deltas, _server) = relay_against(body, 200).await;
        assert_eq!(deltas, vec!["Hel".to_string(), "lo".to_string()]);
        assert_eq!(result.unwrap(), "Hello");
    }

    #[tokio::test]
    async fn relay_sends_secret_header_and_no_bearer_token() {
        let body = sse_body(&[serde_json::json!({"type": "done", "value": ""})]);
        let (_result, _deltas, server) = relay_against(body, 200).await;
        let requests = server.received_requests().await.unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].headers.get(SECRET_HEADER).unwrap(), "test-secret");
        assert!(requests[0].headers.get("authorization").is_none());
    }

    #[tokio::test]
    async fn relay_error_event_becomes_err_with_its_message() {
        let body = sse_body(&[
            serde_json::json!({"type": "delta", "value": "par"}),
            serde_json::json!({"type": "error", "value": "ollama unreachable"}),
        ]);
        let (result, _deltas, _server) = relay_against(body, 200).await;
        assert_eq!(result.unwrap_err(), "ollama unreachable");
    }

    #[tokio::test]
    async fn relay_non_success_status_becomes_err_with_status() {
        let (result, deltas, _server) =
            relay_against("{\"detail\":\"chat not found\"}".to_string(), 404).await;
        let err = result.unwrap_err();
        assert!(err.contains("(404)"), "got: {}", err);
        assert!(err.contains("chat not found"), "got: {}", err);
        assert!(deltas.is_empty());
    }

    #[tokio::test]
    async fn relay_stream_ending_without_terminal_event_is_err() {
        let body = sse_body(&[serde_json::json!({"type": "delta", "value": "cut"})]);
        let (result, _deltas, _server) = relay_against(body, 200).await;
        assert_eq!(result.unwrap_err(), "stream ended before completion");
    }

    /// A channel that records every message it is sent, as the JSON the webview would receive.
    fn recording_channel() -> (Channel<StreamEvent>, std::sync::Arc<Mutex<Vec<serde_json::Value>>>) {
        let sent = std::sync::Arc::new(Mutex::new(Vec::new()));
        let sink = sent.clone();
        let channel = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                sink.lock().unwrap().push(serde_json::from_str(&json).unwrap());
            }
            Ok(())
        });
        (channel, sent)
    }

    const CHAT_ID: &str = "78072e58-05d6-496b-820d-9e09d9e7d0cc";

    #[tokio::test]
    async fn stream_chat_sends_deltas_then_exactly_one_done() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path(format!("/chats/{}/stream", CHAT_ID)))
            .respond_with(ResponseTemplate::new(200).set_body_string(sse_body(&[
                serde_json::json!({"type": "delta", "value": "Hel"}),
                serde_json::json!({"type": "delta", "value": "lo"}),
                serde_json::json!({"type": "done", "value": "Hello"}),
            ])))
            .mount(&server)
            .await;
        let state = make_state(BackendMode::Ollama, Some(server.address().port()));
        let (channel, sent) = recording_channel();

        stream_chat(&state, CHAT_ID.into(), "hi".into(), None, &channel).await.unwrap();

        assert_eq!(
            *sent.lock().unwrap(),
            vec![
                serde_json::json!({"type": "delta", "value": "Hel"}),
                serde_json::json!({"type": "delta", "value": "lo"}),
                serde_json::json!({"type": "done", "value": "Hello"}),
            ]
        );
    }

    #[tokio::test]
    async fn stream_chat_rejects_a_non_uuid_chat_id_with_one_error_event() {
        let state = make_state(BackendMode::Ollama, Some(1));
        let (channel, sent) = recording_channel();

        stream_chat(&state, "../health".into(), "hi".into(), None, &channel).await.unwrap();

        assert_eq!(
            *sent.lock().unwrap(),
            vec![serde_json::json!({"type": "error", "value": "invalid chat id"})]
        );
    }

    #[tokio::test]
    async fn stream_chat_without_a_sidecar_sends_one_error_event() {
        let state = make_state(BackendMode::Ollama, None);
        let (channel, sent) = recording_channel();

        stream_chat(&state, CHAT_ID.into(), "hi".into(), None, &channel).await.unwrap();

        assert_eq!(
            *sent.lock().unwrap(),
            vec![serde_json::json!({"type": "error", "value": "sidecar not running"})]
        );
    }

    /// A one-shot SSE server that writes each (delay, event) chunk after its
    /// delay, so a test can control the gaps between chunks.
    fn slow_sse_server(chunks: Vec<(u64, serde_json::Value)>) -> String {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/chats/c/stream", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = [0u8; 8192];
            let _ = socket.read(&mut request);
            let _ = socket.write_all(
                b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n",
            );
            for (delay_ms, event) in chunks {
                std::thread::sleep(Duration::from_millis(delay_ms));
                let data = format!("data: {}\r\n\r\n", event);
                let _ = socket.write_all(format!("{:x}\r\n{}\r\n", data.len(), data).as_bytes());
            }
            let _ = socket.write_all(b"0\r\n\r\n");
        });
        url
    }

    const TEST_TIMEOUTS: StreamTimeouts = StreamTimeouts {
        idle: Duration::from_millis(300),
        total: Duration::from_secs(10),
    };

    #[tokio::test]
    async fn relay_stream_that_keeps_sending_outlasts_the_idle_timeout() {
        // Six gaps of 100ms: 600ms in all, twice the idle timeout, never idle.
        let mut chunks: Vec<(u64, serde_json::Value)> = (0..5)
            .map(|i| (100, serde_json::json!({"type": "delta", "value": i.to_string()})))
            .collect();
        chunks.push((100, serde_json::json!({"type": "done", "value": "01234"})));
        let url = slow_sse_server(chunks);

        let result =
            relay_sse(&http_client(), &url, "s", serde_json::json!({}), &TEST_TIMEOUTS, |_| Ok(())).await;

        assert_eq!(result.unwrap(), "01234");
    }

    #[tokio::test]
    async fn relay_stream_that_goes_silent_ends_with_the_idle_message() {
        let url = slow_sse_server(vec![
            (0, serde_json::json!({"type": "status", "value": "generating"})),
            (1000, serde_json::json!({"type": "done", "value": "too late"})),
        ]);

        let result =
            relay_sse(&http_client(), &url, "s", serde_json::json!({}), &TEST_TIMEOUTS, |_| Ok(())).await;

        assert_eq!(result.unwrap_err(), STREAM_IDLE_MESSAGE);
    }

    #[tokio::test]
    async fn stream_chat_posts_the_text_and_model_to_the_sidecar() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path(format!("/chats/{}/stream", CHAT_ID)))
            .and(body_json(serde_json::json!({"text": "hi", "model": "llama3.2"})))
            .respond_with(ResponseTemplate::new(200).set_body_string(sse_body(&[
                serde_json::json!({"type": "done", "value": "ok"}),
            ])))
            .mount(&server)
            .await;
        let state = make_state(BackendMode::Ollama, Some(server.address().port()));
        let (channel, sent) = recording_channel();

        stream_chat(&state, CHAT_ID.into(), "hi".into(), Some("llama3.2".into()), &channel)
            .await
            .unwrap();

        assert_eq!(
            *sent.lock().unwrap(),
            vec![serde_json::json!({"type": "done", "value": "ok"})]
        );
    }

    #[test]
    fn stream_event_serializes_as_type_and_value() {
        assert_eq!(
            serde_json::to_value(StreamEvent::Delta("x".into())).unwrap(),
            serde_json::json!({"type": "delta", "value": "x"})
        );
        assert_eq!(
            serde_json::to_value(StreamEvent::Error("e".into())).unwrap(),
            serde_json::json!({"type": "error", "value": "e"})
        );
    }

    fn settings_with_templates_path(path: &str) -> Settings {
        serde_json::from_value(serde_json::json!({"workspace": {"templatesPath": path}})).unwrap()
    }

    #[test]
    fn templates_folder_comes_from_the_saved_workspace_setting() {
        assert_eq!(
            templates_folder(&settings_with_templates_path("/firm/templates")),
            Some(PathBuf::from("/firm/templates"))
        );
    }

    #[test]
    fn templates_folder_expands_a_leading_tilde_to_home() {
        assert_eq!(
            templates_folder(&settings_with_templates_path("~/Templates")),
            Some(dirs::home_dir().unwrap().join("Templates"))
        );
    }

    #[test]
    fn templates_folder_is_none_when_blank() {
        assert_eq!(templates_folder(&settings_with_templates_path("  ")), None);
    }

    #[test]
    fn template_files_lists_only_allowlisted_files_sorted() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["b.pdf", "A.DOCX", "notes.md", "plain.txt", "macro.docm", "link.lnk", "page.html", ".hidden.docx", "~$lock.docx"] {
            std::fs::write(dir.path().join(name), b"x").unwrap();
        }
        std::fs::create_dir(dir.path().join("folder.docx")).unwrap();

        assert_eq!(
            template_files(dir.path()).unwrap(),
            vec!["A.DOCX", "b.pdf", "notes.md", "plain.txt"]
        );
    }

    #[test]
    fn template_files_of_a_missing_folder_is_an_error_naming_it() {
        let err = template_files(Path::new("/nonexistent/templates")).unwrap_err();
        assert!(err.contains("/nonexistent/templates wasn't found"), "{err}");
    }

    #[test]
    fn template_bytes_reads_an_allowlisted_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("nda.docx"), b"docx bytes").unwrap();
        assert_eq!(template_bytes(dir.path(), "nda.docx").unwrap(), b"docx bytes");
    }

    #[test]
    fn template_bytes_refuses_a_name_outside_the_folder() {
        let dir = tempfile::tempdir().unwrap();
        let outside = dir.path().join("outside.docx");
        std::fs::write(&outside, b"x").unwrap();
        std::fs::create_dir(dir.path().join("templates")).unwrap();
        let err = template_bytes(&dir.path().join("templates"), outside.to_str().unwrap()).unwrap_err();
        assert!(err.contains("isn't a template Rumble can read"), "{err}");
    }

    #[test]
    fn template_bytes_refuses_a_type_off_the_allowlist() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("macro.docm"), b"x").unwrap();
        let err = template_bytes(dir.path(), "macro.docm").unwrap_err();
        assert!(err.contains("isn't a template Rumble can read"), "{err}");
    }

    #[test]
    #[cfg(unix)]
    fn template_bytes_of_an_unreadable_file_suggests_making_it_available_offline() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("locked.docx");
        std::fs::write(&path, b"x").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
        let err = template_bytes(dir.path(), "locked.docx").unwrap_err();
        assert!(err.contains("make it available offline"), "{err}");
    }

    #[test]
    fn template_bytes_of_a_file_gone_since_listing_says_so() {
        let dir = tempfile::tempdir().unwrap();
        let err = template_bytes(dir.path(), "gone.docx").unwrap_err();
        assert_eq!(err, "gone.docx is no longer in the templates folder.");
    }

    #[test]
    #[cfg(unix)]
    fn template_bytes_refuses_a_symlink_out_of_the_folder() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("secret"), b"x").unwrap();
        std::fs::create_dir(dir.path().join("templates")).unwrap();
        std::os::unix::fs::symlink(dir.path().join("secret"), dir.path().join("templates/link.txt")).unwrap();
        let err = template_bytes(&dir.path().join("templates"), "link.txt").unwrap_err();
        assert!(err.contains("isn't a template Rumble can read"), "{err}");
    }

    #[test]
    #[cfg(unix)]
    fn template_bytes_refuses_a_dangling_symlink_via_o_nofollow() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("templates")).unwrap();
        std::os::unix::fs::symlink(dir.path().join("missing.txt"), dir.path().join("templates/dangling.txt")).unwrap();
        let err = template_bytes(&dir.path().join("templates"), "dangling.txt").unwrap_err();
        assert!(err.contains("isn't a template Rumble can read"), "{err}");
    }

    #[test]
    #[cfg(unix)]
    fn template_files_skips_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("secret"), b"x").unwrap();
        std::fs::create_dir(dir.path().join("templates")).unwrap();
        std::os::unix::fs::symlink(dir.path().join("secret"), dir.path().join("templates/link.txt")).unwrap();
        assert!(template_files(&dir.path().join("templates")).unwrap().is_empty());
    }

    #[test]
    fn template_names_with_a_colon_are_refused() {
        assert!(!is_template_name("nda.docx:stream.txt"));
    }

    #[test]
    fn template_bytes_refuses_a_file_over_the_upload_limit_before_reading_it() {
        let dir = tempfile::tempdir().unwrap();
        let file = std::fs::File::create(dir.path().join("huge.pdf")).unwrap();
        file.set_len(MAX_UPLOAD_BYTES as u64 + 1).unwrap();
        let err = template_bytes(dir.path(), "huge.pdf").unwrap_err();
        assert!(err.contains("upload limit"), "{err}");
    }

    // --- TLS provider (rustls + aws-lc-rs + DPI fallback) ---

    fn client_hello_bytes(disable_pq: bool) -> Vec<u8> {
        use std::sync::Arc;
        let provider = Arc::new(tls_crypto_provider(disable_pq));
        let config = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(rustls::RootCertStore::empty())
            .with_no_client_auth();
        let server_name = rustls::pki_types::ServerName::try_from("api.elefant.com").unwrap();
        let mut conn = rustls::ClientConnection::new(Arc::new(config), server_name).unwrap();
        let mut out = Vec::new();
        conn.write_tls(&mut out).unwrap();
        out
    }

    #[test]
    fn tls_default_provider_prefers_x25519mlkem768_and_tls13() {
        let provider = tls_crypto_provider(false);
        let group_names: Vec<rustls::NamedGroup> =
            provider.kx_groups.iter().map(|g| g.name()).collect();
        assert_eq!(
            group_names.first(),
            Some(&rustls::NamedGroup::X25519MLKEM768),
            "default provider must prefer X25519MLKEM768, got {group_names:?}"
        );
        assert!(group_names.contains(&rustls::NamedGroup::X25519));
        assert!(group_names.contains(&rustls::NamedGroup::secp256r1));
        assert!(
            provider
                .cipher_suites
                .iter()
                .any(|cs| cs.version() == &rustls::version::TLS13),
            "default provider must include TLS 1.3 cipher suites"
        );
        assert_eq!(
            provider.cipher_suites.first().map(|cs| cs.version()),
            Some(&rustls::version::TLS13),
            "default provider must prefer TLS 1.3 cipher suites"
        );
    }

    #[test]
    fn tls_disable_pq_strips_post_quantum_kx_groups() {
        let provider = tls_crypto_provider(true);
        let group_names: Vec<rustls::NamedGroup> =
            provider.kx_groups.iter().map(|g| g.name()).collect();
        assert!(!group_names.is_empty());
        assert!(
            group_names.iter().all(|g| !is_pq_kx_group(*g)),
            "PQ kx groups must be stripped when disabled, got {group_names:?}"
        );
        assert_eq!(group_names.first(), Some(&rustls::NamedGroup::X25519));
        assert!(
            provider
                .cipher_suites
                .iter()
                .any(|cs| cs.version() == &rustls::version::TLS13),
            "TLS 1.3 cipher suites must remain enabled when PQ kx is disabled"
        );
    }

    #[test]
    fn tls_disable_pq_env_parsing_only_enables_on_one() {
        assert!(tls_disable_pq_from_value(Some("1")));
        assert!(tls_disable_pq_from_value(Some(" 1 ")));
        for val in [None, Some(""), Some("0"), Some("false"), Some("true"), Some("yes")] {
            assert!(!tls_disable_pq_from_value(val), "unexpected true for {val:?}");
        }
    }

    #[test]
    fn tls_client_hello_offers_x25519mlkem768_by_default_and_omits_when_pq_disabled() {
        let pq_id = u16::from(rustls::NamedGroup::X25519MLKEM768).to_be_bytes();

        let pq_hello = client_hello_bytes(false);
        assert!(
            pq_hello.windows(2).any(|w| w == pq_id),
            "default ClientHello must offer X25519MLKEM768 (0x11ec)"
        );
        assert!(
            pq_hello.len() > 1200,
            "default ClientHello should include ML-KEM-768 key share, got {} bytes",
            pq_hello.len()
        );

        let classical_hello = client_hello_bytes(true);
        assert!(
            !classical_hello.windows(2).any(|w| w == pq_id),
            "DPI fallback ClientHello must omit X25519MLKEM768 (0x11ec)"
        );
        assert!(
            classical_hello.len() < 600,
            "DPI fallback ClientHello should fit in a single TCP segment, got {} bytes",
            classical_hello.len()
        );
    }

    #[tokio::test]
    async fn tls_http_client_sends_pq_client_hello_and_warns_on_tls_failure() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let n = socket.read(&mut chunk).await.unwrap();
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
                if buf.len() >= 5 {
                    let record_len = u16::from_be_bytes([buf[3], buf[4]]) as usize;
                    if buf.len() >= 5 + record_len {
                        break;
                    }
                }
            }
            // Reply with plaintext HTTP so rustls aborts with a real TLS protocol error.
            let _ = socket.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n").await;
            buf
        });

        let err = http_client()
            .get(format!("https://127.0.0.1:{port}/ping"))
            .send()
            .await
            .unwrap_err();
        let hello = server.await.unwrap();

        let pq_id = u16::from(rustls::NamedGroup::X25519MLKEM768).to_be_bytes();
        assert_eq!(hello.first().copied(), Some(0x16), "expected TLS handshake record");
        assert!(
            hello.windows(2).any(|w| w == pq_id),
            "http_client() ClientHello must offer X25519MLKEM768 (0x11ec)"
        );

        assert!(is_tls_error(&err), "expected rustls error in chain: {err:?}");
        let warning = tls_failure_warning(&err, false)
            .expect("TLS failure must emit a DPI fallback warning when PQ is enabled");
        assert!(
            warning.contains("RUMBLE_TLS_DISABLE_PQ=1"),
            "warning must name RUMBLE_TLS_DISABLE_PQ=1, got: {warning}"
        );
        assert!(
            tls_failure_warning(&err, true).is_none(),
            "warning should be suppressed when RUMBLE_TLS_DISABLE_PQ=1 is already active"
        );
    }

    #[tokio::test]
    async fn tls_dpi_handshake_eof_triggers_fallback_warning() {
        use tokio::io::AsyncReadExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            // Read the ClientHello first so closing the socket sends a clean FIN
            // (tls handshake eof) rather than an OS RST for unread bytes.
            let mut buf = [0u8; 4096];
            let _ = socket.read(&mut buf).await;
            drop(socket);
        });

        let err = http_client()
            .get(format!("https://127.0.0.1:{port}/ping"))
            .send()
            .await
            .unwrap_err();
        server.await.unwrap();

        let warning = tls_failure_warning(&err, false)
            .expect("TLS handshake EOF must emit DPI fallback warning");
        assert!(
            warning.contains("RUMBLE_TLS_DISABLE_PQ=1"),
            "warning must name RUMBLE_TLS_DISABLE_PQ=1, got: {warning}"
        );
    }

    #[tokio::test]
    async fn tls_plain_http_connect_error_does_not_emit_tls_warning() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);

        let err = http_client()
            .get(format!("http://127.0.0.1:{port}/ping"))
            .send()
            .await
            .unwrap_err();
        assert!(
            tls_failure_warning(&err, false).is_none(),
            "plain HTTP connection refusal must not emit a TLS DPI warning"
        );
    }
}
