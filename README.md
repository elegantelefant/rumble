# Elefant Rumble

A private, on-device legal assistant. Document review, drafting, research, and translation — all running locally via Ollama. Your data never leaves your machine — see [NETWORK.md](NETWORK.md) for exactly what that means and how to verify it.

Your chats and documents are encrypted on your computer; the key lives in your keychain.

Runs on **macOS** (Apple Silicon and Intel), **Windows**, and **Linux** (unsigned preview builds).

**End users:** See [Getting Started](agent_docs/2026-03-05-getting-started.md) for installation and usage.
**Build maintainers:** See [Installation Guide](agent_docs/2026-03-05-installation-guide.md) for CI/CD and build-from-source.
**Security reviewers:** See [SECURITY.md](SECURITY.md) and [NETWORK.md](NETWORK.md).

---

## Architecture

```
┌──────────────────────────────────────────────┐
│  Tauri Shell (Rust)                          │
│  - window management, tray, IPC commands     │
│  - spawns sidecar, proxies frontend ↔ AI     │
├──────────────┬───────────────────────────────┤
│  Vue 3 UI    │  Python Sidecar (FastAPI)     │
│  Tailwind    │  PydanticAI + Ollama          │
│  Vue Router  │  SQLCipher (aiosqlite)        │
│  Composables │  SSE streaming                │
└──────────────┴───────────────────────────────┘
```

- **`src/`** — Vue 3 frontend (TypeScript, Tailwind, Vue Router)
- **`src-tauri/src/`** — Rust backend (Tauri v2 commands, tray, sidecar management)
- **`src-tauri/sidecar/`** — Python FastAPI server (AI, chat, jobs, document processing)

## Developer Setup

### Prerequisites

- Node 20+ and [pnpm](https://pnpm.io/)
- Rust stable (via [rustup](https://rustup.rs/))
- Python 3.12+ and [uv](https://docs.astral.sh/uv/)
- [Ollama](https://ollama.com/) running locally

### Install & Run

```bash
# From the repo root:
pnpm install                          # frontend deps

# Sidecar deps, then build the sidecar. It is required before the first dev
# run — Tauri setup() spawns it directly and will not pick up a manually-run
# pnpm dev:sidecar process. On macOS this builds dist/rumble-sidecar.app, which
# the app uses from there in dev and bundles as a helper (tauri.macos.conf.json);
# elsewhere it builds a single binary, copied into binaries/.
cd src-tauri/sidecar
uv sync
uv run pyinstaller sidecar.spec --noconfirm
# Linux and Windows only:
mkdir -p ../binaries
cp dist/rumble-sidecar ../binaries/rumble-sidecar-$(rustc -vV | grep host | cut -d' ' -f2)
cd ../..

# Dev mode:
pnpm tauri dev                        # starts Tauri + Vite, and spawns the sidecar

# Optional, in a second terminal: run the sidecar from source instead, so Python
# changes take effect without rebuilding the binary. Supply RUMBLE_DB_KEY in
# this process environment: 64 hex characters, matching the database key.
# The packaged app gets this from the OS keychain automatically.
pnpm dev:sidecar
```

### Linux System Dependencies

```bash
sudo apt-get install -y \
  libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev \
  patchelf libxdo-dev libssl-dev
```

### Build Distributable

On macOS (Apple Silicon or Intel), run from the root of a clean checkout:

```bash
pnpm install
cd src-tauri/sidecar
uv sync
uv run pyinstaller sidecar.spec --noconfirm   # dist/rumble-sidecar.app, bundled as a helper

cd ../..
pnpm tauri build
```

The macOS installer is `src-tauri/target/release/bundle/dmg/Elefant - Rumble_<version>_aarch64.dmg` on Apple Silicon (or `Elefant - Rumble_<version>_x64.dmg` on Intel), where `<version>` is the version in `package.json`.
If `pnpm tauri build` stops at `bundle_dmg.sh`, the `.app` is already built. Rerun with `CI=true pnpm tauri build` to skip the Finder window layout step.
Builds are unsigned; signing and notarization are tracked in #102.

Or push a version tag to build all platforms via GitHub Actions:

```bash
git tag v<version> && git push origin v<version>
```

### Tests

```bash
pnpm vitest run
pnpm test:e2e
cd src-tauri/sidecar && uv run pytest -q
cd src-tauri && cargo test
```

## License

Apache-2.0; see LICENSE and NOTICE
