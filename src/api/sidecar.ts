// ABOUTME: Typed wrappers around sidecar HTTP endpoints routed through Tauri IPC.
// ABOUTME: Each function calls apiClient() which invokes the Rust api_call command.

import { Channel, invoke } from "@tauri-apps/api/core";

import apiClient from "./client";
import type { ClarifyRequest } from "./models/clarifyRequest";
import type { ClarifyResponse } from "./models/clarifyResponse";
import type { DraftRequest } from "./models/draftRequest";
import type { JobCreatedResponse } from "./models/jobCreatedResponse";
import type { JobListResponse } from "./models/jobListResponse";
import type { JobResponse } from "./models/jobResponse";
import type { JobResultResponse } from "./models/jobResultResponse";
import type { ModelAdvisory } from "./models/modelAdvisory";
import type { RecommendedModelInfo } from "./models/recommendedModelInfo";
import type { ResearchRequest } from "./models/researchRequest";
import type { ResearchResponse } from "./models/researchResponse";
import type { ResearchResultResponse } from "./models/researchResultResponse";
import type { ReviewExportFinding } from "./models/reviewExportFinding";
import type { ReviewRequest } from "./models/reviewRequest";
import type { TranslateRequest } from "./models/translateRequest";
import type { TranslateResponse } from "./models/translateResponse";

// ---------------------------------------------------------------------------
// Chat CRUD & messaging
// ---------------------------------------------------------------------------

export type SidecarChat = { id: string };

export type SidecarMessage = {
  id: string;
  chat_id: string;
  role: "user" | "assistant";
  content: string;
  created_at: string;
};

export type SidecarChatDetail = SidecarChat & {
  title: string | null;
  created_at: string;
  messages: SidecarMessage[];
};

export async function createChat(title?: string, reviewJobId?: string): Promise<SidecarChat> {
  return apiClient<SidecarChat>("/chats", {
    method: "POST",
    body: JSON.stringify({ ...(title ? { title } : {}), ...(reviewJobId ? { review_job_id: reviewJobId } : {}) }),
  });
}

export async function getChat(chatId: string): Promise<SidecarChatDetail> {
  return apiClient<SidecarChatDetail>(`/chats/${chatId}`, { method: "GET" });
}

export async function sendMessage(
  chatId: string,
  text: string,
  model?: string,
): Promise<SidecarMessage> {
  return apiClient<SidecarMessage>(`/chats/${chatId}/message`, {
    method: "POST",
    body: JSON.stringify({ text, ...(model ? { model } : {}) }),
  });
}

/** Store context as a user turn without a model call; later turns see it. */
export async function seedContext(chatId: string, text: string): Promise<SidecarMessage> {
  return apiClient<SidecarMessage>(`/chats/${chatId}/context`, {
    method: "POST",
    body: JSON.stringify({ text }),
  });
}

/** One event of a chat stream, as the host's stream_message command sends it. */
type StreamEvent = { type: "delta" | "done" | "error"; value: string };

/**
 * Stream a chat reply, calling onDelta for each text chunk in order, and
 * resolve with the complete text.
 *
 * The host's stream_message command makes the sidecar SSE request itself,
 * attaching the shared secret host-side, and relays events over a Tauri IPC
 * channel — so the secret never reaches webview JavaScript and there is no
 * cross-origin fetch (#55). The promise settles on the channel's terminal
 * event, never on invoke resolving: Tauri orders channel messages among
 * themselves, not against the command's own response. Rejects with the host's
 * error message (a string), or with invoke's own rejection if the command
 * cannot be invoked at all.
 */
export function streamMessage(
  chatId: string,
  text: string,
  onDelta: (chunk: string) => void,
  model?: string,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const onEvent = new Channel<StreamEvent>();
    onEvent.onmessage = (event) => {
      if (event.type === "delta") onDelta(event.value);
      else if (event.type === "done") resolve(event.value);
      else if (event.type === "error") reject(event.value);
    };
    invoke("stream_message", { chatId, text, model: model ?? null, onEvent }).catch(reject);
  });
}

// ---------------------------------------------------------------------------
// Document extraction
// ---------------------------------------------------------------------------

const EXTRACT_FILENAME_HEADER = "X-Rumble-Filename";

// Must equal MAX_UPLOAD_MB in src-tauri/sidecar/routes/extract.py, which
// rejects larger uploads with a 413; a sidecar test holds the two in step.
export const MAX_UPLOAD_MB = 50;
const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;

/**
 * Extract text from an uploaded file via the host's extract_document command,
 * which posts the bytes to the sidecar's /extract endpoint as multipart form
 * data. Supports PDF, DOCX, and plain text; rejects with the sidecar's
 * human-readable message for anything else (scanned PDF, unsupported type).
 *
 * The filename travels in a header, and header values must be Latin-1, so a
 * non-ASCII name (e.g. "合同.pdf") is percent-encoded here; the host decodes it.
 *
 * A file over the upload limit is refused before its bytes are read, rejecting
 * with a string as the host's commands do.
 */
export async function extractDocument(file: File): Promise<string> {
  if (file.size > MAX_UPLOAD_BYTES) {
    throw `${file.name} is larger than the ${MAX_UPLOAD_MB} MB upload limit.`;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  return invoke<string>("extract_document", bytes, {
    headers: { [EXTRACT_FILENAME_HEADER]: encodeURIComponent(file.name) },
  });
}

// ---------------------------------------------------------------------------
// Review DOCX margin-comment export
// ---------------------------------------------------------------------------

const EXPORT_JOB_ID_HEADER = "X-Rumble-Job-Id";
const EXPORT_AUTHOR_HEADER = "X-Rumble-Author";
const EXPORT_FINDINGS_HEADER = "X-Rumble-Findings";

export type ReviewDocxExportResult = {
  saved: boolean;
  commentsAdded: number;
  anchoredCount: number;
  fallbackCount: number;
};

export type ExportReviewDocxOptions = {
  filename: string;
  bytes: Uint8Array;
  jobId?: string;
  findings?: ReviewExportFinding[];
  author?: string;
};

/**
 * Export a copy of a reviewed `.docx` with native Word OOXML margin comments
 * via the host's `export_review_docx` command. The host calls the sidecar,
 * writes the annotated copy atomically via the native Save dialog, and pins
 * the written path for `open_exported_docx`.
 */
export async function exportReviewDocx(
  options: ExportReviewDocxOptions,
): Promise<ReviewDocxExportResult> {
  const { filename, bytes, jobId, findings, author } = options;
  if (bytes.byteLength > MAX_UPLOAD_BYTES) {
    throw `${filename} is larger than the ${MAX_UPLOAD_MB} MB upload limit.`;
  }
  const headers: Record<string, string> = {
    [EXTRACT_FILENAME_HEADER]: encodeURIComponent(filename),
  };
  if (jobId) {
    headers[EXPORT_JOB_ID_HEADER] = jobId;
  }
  if (findings !== undefined) {
    headers[EXPORT_FINDINGS_HEADER] = encodeURIComponent(JSON.stringify(findings));
  }
  if (author?.trim()) {
    headers[EXPORT_AUTHOR_HEADER] = encodeURIComponent(author.trim());
  }
  return invoke<ReviewDocxExportResult>("export_review_docx", bytes, { headers });
}

// ---------------------------------------------------------------------------
// Stateless AI endpoints
// ---------------------------------------------------------------------------

export async function clarify(
  payload: ClarifyRequest,
): Promise<ClarifyResponse> {
  return apiClient<ClarifyResponse>("/clarify", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export type TranslateJobRequest = TranslateRequest & {
  model?: string;
};

export async function translate(
  payload: TranslateJobRequest,
): Promise<TranslateResponse> {
  return apiClient<TranslateResponse>("/translate", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

// ---------------------------------------------------------------------------
// Job endpoints (draft, review, research)
// ---------------------------------------------------------------------------

export async function createDraftJob(
  payload: DraftRequest,
): Promise<JobCreatedResponse> {
  return apiClient<JobCreatedResponse>("/draft", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export type ReviewJobRequest = ReviewRequest & {
  model?: string;
};

export async function createReviewJob(
  payload: ReviewJobRequest,
): Promise<JobCreatedResponse> {
  return apiClient<JobCreatedResponse>("/review", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export type ReviewFile = {
  id: string;
  name: string;
  size: number;
  lastReviewedAt: string;
  prompt?: string;
  isSample?: boolean;
};

export type SavedReviewSession = {
  job_id: string;
  status: string;
  file: ReviewFile;
  text: string;
  chat_id: string | null;
};

/** Review documents and chat links still inside the job retention window. */
export async function listReviewSessions(): Promise<SavedReviewSession[]> {
  const response = await apiClient<{ sessions: SavedReviewSession[] }>("/review/sessions", { method: "GET" });
  return response.sessions;
}

export async function createResearchJob(
  payload: ResearchRequest,
): Promise<ResearchResponse> {
  return apiClient<ResearchResponse>("/research", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

/**
 * Poll a draft or review job result by job ID.
 * The poll_url from JobCreatedResponse is `/{type}/{id}/result`.
 */
export async function pollJobResult(
  type: "draft" | "review",
  jobId: string,
): Promise<JobResultResponse> {
  return apiClient<JobResultResponse>(`/${type}/${jobId}/result`, {
    method: "GET",
  });
}

/** Prior jobs of one type still inside the sidecar's retention window, newest first. */
export async function listJobs(type: "draft" | "research" | "translate"): Promise<JobResponse[]> {
  const response = await apiClient<JobListResponse>(`/jobs?type=${type}`, { method: "GET" });
  return response.jobs ?? [];
}

export async function getJobResult(jobId: string): Promise<JobResultResponse> {
  return apiClient<JobResultResponse>(`/jobs/${jobId}/result`, { method: "GET" });
}

export async function pollResearchResult(
  jobId: string,
): Promise<ResearchResultResponse> {
  return apiClient<ResearchResultResponse>(`/research/${jobId}/result`, {
    method: "GET",
  });
}

// ---------------------------------------------------------------------------
// Polling helper — waits for a job to finish
// ---------------------------------------------------------------------------

const POLL_INTERVAL_MS = 1500;
// The sidecar's own job timeout is 300s (services/jobs.py's
// JOB_TIMEOUT_SECONDS) -- wait at least that long plus a margin, so the
// client never gives up before the server would have told us the job
// failed on its own. A retried draft on a slow template has been measured
// past 200s (rumble#46 validation), well past the old 120-attempt/3-minute
// limit.
const SERVER_JOB_TIMEOUT_MS = 300_000;
const POLL_MARGIN_MS = 30_000;
const MAX_POLL_ATTEMPTS = Math.ceil((SERVER_JOB_TIMEOUT_MS + POLL_MARGIN_MS) / POLL_INTERVAL_MS); // 220, ~5.5 min

async function cancelAbandonedJob(jobId: string): Promise<void> {
  try {
    await apiClient(`/jobs/${jobId}/cancel`, { method: "POST" });
  } catch {
    // Preserve the original polling error if the sidecar is unreachable.
  }
}

export async function waitForJob(
  type: "draft" | "review",
  jobId: string,
  onElapsed?: (ms: number) => void,
): Promise<JobResultResponse> {
  try {
    const startedAt = Date.now();
    let failures = 0;
    for (let i = 0; i < MAX_POLL_ATTEMPTS; i++) {
      onElapsed?.(Date.now() - startedAt);
      try {
        const result = await pollJobResult(type, jobId);
        failures = 0;
        if (result.status === "completed" || result.status === "failed") return result;
      } catch (error) {
        // A brief IPC/transport interruption must not abandon a running job.
        if (++failures >= 3) {
          throw error instanceof Error ? error : new Error(typeof error === "string" ? error : String(error));
        }
      }
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    }
    // No job ID in either message: it's an internal detail the user can't
    // act on, and a user-facing error shouldn't read like a stack trace.
    throw new Error(
      type === "draft"
        ? "Drafting took too long. Please try again."
        : "Review took too long. Please try again.",
    );
  } catch (error) {
    await cancelAbandonedJob(jobId);
    throw error;
  }
}

export async function waitForResearch(
  jobId: string,
): Promise<ResearchResultResponse> {
  try {
    for (let i = 0; i < MAX_POLL_ATTEMPTS; i++) {
      const result = await pollResearchResult(jobId);
      if (result.status === "completed" || result.status === "failed") {
        return result;
      }
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    }
    throw new Error(
      `Research ${jobId} did not complete within polling timeout`,
    );
  } catch (error) {
    await cancelAbandonedJob(jobId);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

export type HealthResponse = { status: string; mode: string };
export type ReadyResponse = {
  status: string;
  mode: string;
  error?: string;
  checks?: Record<string, string>;
};
export type ModelsResponse = {
  models: { id: string; provider: string; name: string; default: boolean }[];
  error?: string | null;
  recommended?: RecommendedModelInfo[] | null;
  advisory?: ModelAdvisory | null;
};

export async function health(): Promise<HealthResponse> {
  return apiClient<HealthResponse>("/health", { method: "GET" });
}

export async function ready(): Promise<ReadyResponse> {
  return apiClient<ReadyResponse>("/ready", { method: "GET" });
}

/** The host's view of its sidecar: "failed" carries why it refused to start or exited. */
export type SidecarStatus = {
  state: "starting" | "running" | "failed";
  error: string | null;
};

export async function sidecarStatus(): Promise<SidecarStatus> {
  return invoke<SidecarStatus>("sidecar_status");
}

export async function listModels(): Promise<ModelsResponse> {
  return apiClient<ModelsResponse>("/models", { method: "GET" });
}
