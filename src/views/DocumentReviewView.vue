<script setup lang="ts">
defineOptions({ name: "DocumentReviewView" });
import { computed, onActivated, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { invoke } from "@tauri-apps/api/core";
import sampleNda from "../assets/sample-nda.txt?raw";
import { backendRegistry } from "../modules/backend/backendClient";
import { createChat, createReviewJob, exportReviewDocx, extractDocument, getChat, listReviewSessions, seedContext, streamMessage, waitForJob } from "../api/sidecar";
import type { ReviewDocxExportResult, ReviewFile, SavedReviewSession } from "../api/sidecar";
import { useToast } from "../composables/toast";
import { backendMode, CONFIDENTIALITY, confidentialityOf, loadBackendMode } from "../composables/backendMode";
import { useModels } from "../composables/models";
import ModelDriftBanner from "../components/ModelDriftBanner.vue";
import ModelSelector from "../components/ModelSelector.vue";
import type { ChatMessage } from "../types/chat";
import { generateId, formatTimestamp } from "../utils/ids";
import { formatSize } from "../utils";
import type { ReviewResponse } from "../api/models/reviewResponse";
import type { ReviewIssue } from "../api/models/reviewIssue";
import type { ReviewIssueKind } from "../api/models/reviewIssueKind";
import BreathMark from "../components/BreathMark.vue";

const toasts = useToast();
const router = useRouter();
const { availableModels, loadModels } = useModels();
const selectedModel = ref("");

watch(
  availableModels,
  (list) => {
    if (!list.length) {
      selectedModel.value = "";
    } else if (!selectedModel.value || !list.some((m) => m.id === selectedModel.value)) {
      selectedModel.value = list[0].id;
    }
  },
  { immediate: true },
);

// Only local (Ollama) mode keeps a document local; BYOK and Premium
// send its text to a provider for review. Read the same mode as TopBar's pill
// and make no claim until it is known, including when reading it fails.
// Shared rather than read on mount: this view is kept alive, so a mount-time
// read would go stale after a switch in Settings.
const confidentiality = computed(() => CONFIDENTIALITY[confidentialityOf(backendMode.value)]);
const isLocalMode = computed(() => confidentialityOf(backendMode.value) === "local");
// Hidden until the mode is known rather than flashing "Mode unavailable"
// while it's still loading -- the same gate as SidebarNav's tagline.
const modeKnown = computed(() => backendMode.value !== null);
onMounted(loadBackendMode);

type ReviewStatus = "idle" | "running" | "ready";

type UploadedFile = ReviewFile;

type ExportSummary = {
  commentsAdded: number;
  anchoredCount: number;
  fallbackCount: number;
};

type ReviewSession = {
  file: UploadedFile;
  messages: ChatMessage[];
  summary: string;
  reviewStatus: ReviewStatus;
  elapsedMs: number;
  chatId: string | null;
  fileText: string;
  reviewJobId?: string;
  issues?: ReviewIssue[];
  hasSourceDocx?: boolean;
  exportedComments?: ExportSummary | null;
  hydrated?: boolean;
  hydrating?: boolean;
  chatReady?: boolean;
  chatPending?: boolean;
  chatError?: string;
};

// Keep raw .docx bytes outside Vue's reactive proxy so large binaries are never deeply wrapped.
const sessionDocxBytes = new Map<string, Uint8Array>();

const fileInputRef = ref<HTMLInputElement | null>(null);
const customPrompt = ref("");
const question = ref("");
const syncingCount = ref(0);
const isSyncingBackend = computed(() => syncingCount.value > 0);
const sendingCount = ref(0);
const isSending = computed(() => sendingCount.value > 0);
const isExportingDocx = ref(false);
const isOpeningWord = ref(false);
const lastExportedSessionId = ref<string | null>(null);
const IS_DEV_BUILD = import.meta.env.DEV;
const showApiDocs = ref(false);

const sessions = ref<Record<string, ReviewSession>>({});

const activeSessionId = ref<string | null>(null);

const orderedSessions = computed(() =>
  Object.values(sessions.value).sort((a, b) =>
    a.file.lastReviewedAt < b.file.lastReviewedAt ? 1 : -1,
  ),
);

const activeSession = computed(() =>
  activeSessionId.value ? sessions.value[activeSessionId.value] ?? null : null,
);

const activeMessages = computed(() => activeSession.value?.messages ?? []);

async function loadReviewSessions() {
  const existingIdsAtStart = new Set(Object.keys(sessions.value));
  let savedList: SavedReviewSession[];
  try {
    savedList = await listReviewSessions();
  } catch (error) {
    console.error("Failed to load review history from sidecar:", error);
    return;
  }
  if (!Array.isArray(savedList)) return;

  const savedByFileId = new Map<string, SavedReviewSession>();
  for (const saved of savedList) {
    // Retries share a file id; listReviewSessions returns newest first.
    if (!savedByFileId.has(saved.file.id)) {
      savedByFileId.set(saved.file.id, saved);
    }
  }

  // Drop sessions whose sidecar records were removed (e.g. after Delete all local data),
  // while keeping newly uploaded sessions added while this load was in flight.
  for (const fileId of existingIdsAtStart) {
    if (savedByFileId.has(fileId)) continue;
    const existing = sessions.value[fileId];
    if (!existing) continue;
    const uploadingInFlight = existing.reviewStatus === "running" && !existing.reviewJobId;
    if (!uploadingInFlight) {
      delete sessions.value[fileId];
      sessionDocxBytes.delete(fileId);
      if (lastExportedSessionId.value === fileId) {
        lastExportedSessionId.value = null;
      }
      if (activeSessionId.value === fileId) {
        activeSessionId.value = null;
      }
    }
  }

  for (const saved of savedByFileId.values()) {
    // A late history response must keep uploads made while it was loading.
    if (sessions.value[saved.file.id]) continue;
    const isFailed = saved.status === "failed";
    const isCompleted = saved.status === "completed";
    sessions.value[saved.file.id] = {
      file: saved.file,
      messages: [],
      summary: "",
      reviewStatus: isFailed ? "idle" : isCompleted ? "ready" : "running",
      elapsedMs: 0,
      chatId: saved.chat_id,
      fileText: saved.text,
      reviewJobId: isFailed ? undefined : saved.job_id,
      hydrated: !isCompleted,
    };
    // Avoid parallel re-polling bursts for completed reviews on mount:
    // resume in-flight reviews immediately, and hydrate completed ones on demand.
    if (!isFailed && !isCompleted) {
      void queueInitialReview(saved.file, saved.text, saved.job_id);
    }
  }
}

// A kept-alive view runs both onMounted and onActivated on first mount; one load at a time.
let sessionsLoad: Promise<void> | null = null;
function reloadReviewSessions() {
  sessionsLoad ??= loadReviewSessions().finally(() => {
    sessionsLoad = null;
  });
}

onMounted(reloadReviewSessions);
onActivated(() => {
  void loadBackendMode();
  void loadModels();
  reloadReviewSessions();
});

function triggerFilePicker() {
  fileInputRef.value?.click();
}

function isDocxFilename(name: string): boolean {
  return /\.docx$/i.test(name.trim());
}

async function registerFile(file: File, isSample = false) {
  let fileText: string;
  try {
    fileText = await extractDocument(file);
  } catch (err) {
    const message = typeof err === "string" ? err : err instanceof Error ? err.message : `Could not read ${file.name}.`;
    toasts.addToast(message, "error");
    return;
  }
  if (!fileText.trim()) {
    toasts.addToast(`${file.name} appears to be empty.`, "error");
    return;
  }

  let sourceDocx: Uint8Array | null = null;
  if (isDocxFilename(file.name)) {
    try {
      sourceDocx = new Uint8Array(await file.arrayBuffer());
    } catch {
      sourceDocx = null;
    }
  }

  const id = generateId();
  const details: UploadedFile = {
    id,
    name: file.name,
    size: file.size,
    lastReviewedAt: new Date().toISOString(),
    prompt: customPrompt.value.trim() || undefined,
    isSample,
  };

  if (sourceDocx) {
    sessionDocxBytes.set(id, sourceDocx);
  }

  sessions.value[id] = {
    file: details,
    reviewStatus: "idle",
    elapsedMs: 0,
    summary: "",
    messages: [],
    chatId: null,
    fileText,
    hasSourceDocx: sourceDocx !== null,
    exportedComments: null,
    hydrated: true,
  };

  customPrompt.value = "";
  openSession(id);
}

function handleFiles(files: FileList | null) {
  if (!files) return;
  const accepted: File[] = [];
  const rejected: string[] = [];
  for (const file of Array.from(files)) {
    if (/\.(pdf|docx|txt)$/i.test(file.name)) {
      accepted.push(file);
    } else {
      rejected.push(file.name);
    }
  }
  if (rejected.length > 0) {
    toasts.addToast(
      `Unsupported file type (${rejected.join(", ")}). Please upload PDF, DOCX, or TXT files.`,
      "error",
    );
  }
  for (const file of accepted) {
    registerFile(file);
  }
}

function handleInputChange(event: Event) {
  const input = event.target as HTMLInputElement | null;
  handleFiles(input?.files ?? null);
  // Reset so picking the identical file again still changes the input's
  // value and fires `change`; otherwise the browser never re-fires it.
  if (input) input.value = "";
}

function handleDrop(event: DragEvent) {
  event.preventDefault();
  handleFiles(event.dataTransfer?.files ?? null);
}

function beginInitialReview(session: ReviewSession) {
  if (session.reviewStatus === "ready" || session.reviewStatus === "running") return;

  session.messages.push({
    id: generateId(),
    role: "assistant",
    content: `Starting initial review for ${session.file.name}.`,
    timestamp: formatTimestamp(),
  });

  session.reviewStatus = "running";
  session.elapsedMs = 0;
  session.messages.push({
    id: generateId(),
    role: "assistant",
    content: "Preparing initial summary using backend.",
    timestamp: formatTimestamp(),
  });

  // Kick off (or retry) the backend work. Without this, a session left in
  // "idle" by a failed review would show "Reviewing" forever with nothing
  // actually running.
  void queueInitialReview(session.file, session.fileText);
}

function openSession(id: string) {
  activeSessionId.value = id;
  const session = sessions.value[id];
  if (!session) return;
  if (!session.hydrated && session.reviewJobId && !session.hydrating) {
    session.hydrating = true;
    void queueInitialReview(session.file, session.fileText, session.reviewJobId).finally(() => {
      session.hydrating = false;
    });
    return;
  }
  beginInitialReview(session);
}

// Consume the request so returning to this kept-alive view does not queue it again.
watch(() => router?.currentRoute.value.query.sample, (sample) => {
  if (sample !== "nda") return;
  const query = { ...router.currentRoute.value.query };
  delete query.sample;
  void router.replace({ query });
  void registerFile(new File([sampleNda], "Sample NDA (fictional parties).txt", { type: "text/plain" }), true);
}, { immediate: true });

// ReviewIssue's actual contract fields (sidecar-openapi.json): kind, message,
// location, suggestion. "other" is the contract's own default for an
// unrecognised kind -- labelled the same as any kind value we don't
// recognise here, rather than as a separate case.
const ISSUE_KIND_LABELS: Record<string, string> = {
  risk: "Risk",
  ambiguity: "Ambiguity",
  missing: "Missing clause",
  style: "Style",
  other: "Note",
};

function issueKindLabel(kind: ReviewIssueKind | undefined): string {
  return kind !== undefined && kind in ISSUE_KIND_LABELS ? ISSUE_KIND_LABELS[kind] : "Note";
}

function formatReviewIssue(issue: ReviewIssue, index: number): string {
  // message is the contract's only required field, and get_review_result now
  // returns the server's _safe_construct(ReviewResponse, ...) payload (#49) --
  // a missing/wrong-typed message there 502s the whole poll rather than
  // reaching the client, so this can trust the contract instead of falling
  // back to JSON.stringify(issue).
  const message = issue.message;
  // No markdown rendering here (plain-text <p>), so "**" would show up as
  // literal asterisks rather than bold -- the label alone, undecorated,
  // reads better than fake-bold markup that never renders as bold.
  const lines = [`${index + 1}. ${issueKindLabel(issue.kind)} - ${message}`];
  if (issue.location) {
    lines.push(`   Location: ${issue.location}`);
  }
  if (issue.suggestion) {
    lines.push(`   Suggestion: ${issue.suggestion}`);
  }
  return lines.join("\n");
}

async function queueInitialReview(file: UploadedFile, fileText: string, savedJobId?: string) {
  try {
    syncingCount.value++;

    // 1. Create a review job with the document text
    const jobResponse = savedJobId ? { job_id: savedJobId } : await createReviewJob({
      text: fileText,
      instructions: file.prompt ?? undefined,
      context: { review_session: file },
      ...(selectedModel.value ? { model: selectedModel.value } : {}),
    });

    const session = sessions.value[file.id];
    if (!session) return;
    session.reviewJobId = jobResponse.job_id;

    // 2. Poll until the job completes
    const result = await waitForJob("review", jobResponse.job_id, (ms) => {
      session.elapsedMs = ms;
    });
    session.elapsedMs = 0;

    if (result.status === "failed") {
      throw new Error("Review failed: the AI could not process this document.");
    }

    // 3. Extract summary and issues from result. get_review_result now
    // returns the server's validated ReviewResponse (#49) instead of the raw
    // payload, so this can parse once at the boundary and trust the type
    // inside rather than re-guarding each field with typeof/Array.isArray.
    const payload = result.result as ReviewResponse | null | undefined;
    const summary = payload?.summary ?? "Review complete.";
    const issues = payload?.issues ?? [];

    session.summary = summary;
    session.issues = issues;

    // Build assistant messages from the review result
    if (summary) {
      session.messages.push({
        id: generateId(),
        role: "assistant",
        content: summary,
        timestamp: formatTimestamp(),
      });
    }
    if (issues.length) {
      const issueText = issues.map((issue, i) => formatReviewIssue(issue, i)).join("\n");
      session.messages.push({
        id: generateId(),
        role: "assistant",
        content: `Issues found:\n${issueText}`,
        timestamp: formatTimestamp(),
      });
    }

    session.reviewStatus = "ready";
    session.reviewJobId = jobResponse.job_id;
    session.hydrated = true;
    if (!savedJobId) session.file.lastReviewedAt = new Date().toISOString();
    await prepareChat(session);
  } catch (error) {
    console.error(error);
    const session = sessions.value[file.id];
    if (session) {
      session.reviewStatus = "idle";
      session.messages.push({
        id: generateId(),
        role: "assistant",
        content: "Initial review failed. Select this session again to retry.",
        timestamp: formatTimestamp(),
      });
    }
    const reason = typeof error === "string" ? error : error instanceof Error ? error.message : "Please try again.";
    toasts.addToast(`Failed to start initial review: ${reason}`, "error");
  } finally {
    const session = sessions.value[file.id];
    if (session) session.elapsedMs = 0;
    syncingCount.value--;
  }
}

// Chat availability is independent of the completed review. Retry only this step.
async function prepareChat(session: ReviewSession) {
  if (session.chatPending || session.chatReady) return;
  session.chatPending = true;
  session.chatError = "";
  try {
    // 4. Create a chat session for follow-up questions
    const chat = session.chatId ? await getChat(session.chatId) : null;
    session.chatId = chat?.id ?? (await createChat(session.file.name, session.reviewJobId)).id;

    // Seed the chat with the document context so follow-ups have context,
    // without a second model call over the whole document
    const context = `I've uploaded a document called "${session.file.name}". Here is the text:\n\n${session.fileText}\n\nThe initial review summary is:\n${session.summary}`;
    if (!chat?.messages.length) {
      await seedContext(session.chatId, context);
    } else {
      // The context turn supplies the model with the document; it was never
      // shown in the workspace. Restore only the visible follow-up turns.
      const messages = chat.messages[0]?.content === context ? chat.messages.slice(1) : chat.messages;
      session.messages.push(...messages.map((message) => ({
        id: message.id,
        role: message.role,
        content: message.content,
        timestamp: new Date(message.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      })));
    }

    session.chatReady = true;
  } catch (error) {
    const reason = typeof error === "string" ? error : error instanceof Error ? error.message : "Chat setup failed.";
    session.chatError = `Review complete. Follow-up chat is unavailable: ${reason}`;
    toasts.addToast(session.chatError, "error");
  } finally {
    session.chatPending = false;
  }
}

async function askQuestion() {
  const session = activeSession.value;
  if (!session || !question.value.trim() || isSending.value) return;

  if (!session.chatId || !session.chatReady) {
    toasts.addToast("Follow-up chat is unavailable. Retry chat to continue.", "error");
    return;
  }

  sendingCount.value++;
  const now = formatTimestamp();
  const content = question.value;
  question.value = "";

  session.messages.push({
    id: generateId(),
    role: "user",
    content,
    timestamp: now,
  });

  // Add a placeholder assistant message that fills incrementally via SSE.
  // Mutate the element read back from the reactive array, not the plain
  // object pushed into it, or the deltas never re-render.
  session.messages.push({
    id: generateId(),
    role: "assistant",
    content: "",
    timestamp: formatTimestamp(),
  });
  const assistantMsg = session.messages[session.messages.length - 1];

  try {
    const onDelta = (chunk: string) => {
      assistantMsg.content += chunk;
    };
    const fullText = selectedModel.value
      ? await streamMessage(session.chatId, content, onDelta, selectedModel.value)
      : await streamMessage(session.chatId, content, onDelta);
    // Ensure final text matches in case the "done" event corrected it
    assistantMsg.content = fullText;
    session.file.lastReviewedAt = new Date().toISOString();
  } catch (error) {
    console.error(error);
    // Remove the dangling assistant placeholder and user message
    session.messages.pop();
    session.messages.pop();
    const reason = typeof error === "string" ? error : error instanceof Error ? error.message : "Please try again.";
    toasts.addToast(`Failed to get a response: ${reason}`, "error");
  } finally {
    sendingCount.value--;
  }
}

const canExportMarginComments = computed(() => {
  const session = activeSession.value;
  if (!session || isExportingDocx.value) return false;
  return (
    isDocxFilename(session.file.name) &&
    session.reviewStatus === "ready" &&
    Boolean(session.hasSourceDocx) &&
    Boolean(session.reviewJobId || session.issues)
  );
});

const exportDisabledReason = computed(() => {
  const session = activeSession.value;
  if (!session) return "";
  if (!isDocxFilename(session.file.name)) {
    return "Margin comments export is available for Word (.docx) files only.";
  }
  if (session.reviewStatus !== "ready") {
    return "Available once the initial review is complete.";
  }
  if (!session.hasSourceDocx) {
    return "Re-upload this .docx file to export margin comments (original Word files are kept in memory for the current session only).";
  }
  return "";
});

const canOpenExportedDocx = computed(() => {
  const session = activeSession.value;
  return Boolean(
    session &&
      lastExportedSessionId.value === session.file.id &&
      session.exportedComments,
  );
});

function formatExportSummary(summary: ExportSummary): string {
  const { commentsAdded, anchoredCount, fallbackCount } = summary;
  if (commentsAdded === 0) {
    return "Exported Word copy with 0 margin comments (no findings to annotate).";
  }
  const word = commentsAdded === 1 ? "comment" : "comments";
  if (fallbackCount === 0) {
    return `Exported ${commentsAdded} margin ${word} (${anchoredCount}/${commentsAdded} anchored).`;
  }
  return `Exported ${commentsAdded} margin ${word} (${anchoredCount}/${commentsAdded} anchored, ${fallbackCount} at start of document).`;
}

async function exportMarginComments() {
  const session = activeSession.value;
  if (!session || isExportingDocx.value) return;
  if (!isDocxFilename(session.file.name)) {
    toasts.addToast("Margin comments export is available for Word (.docx) files only.", "info");
    return;
  }
  if (session.reviewStatus !== "ready") {
    toasts.addToast("Wait for the initial review to finish before exporting.", "info");
    return;
  }
  const sourceBytes = sessionDocxBytes.get(session.file.id);
  if (!sourceBytes) {
    toasts.addToast("Re-upload this .docx file to export margin comments.", "info");
    return;
  }

  isExportingDocx.value = true;
  try {
    const result: ReviewDocxExportResult = await exportReviewDocx({
      filename: session.file.name,
      bytes: sourceBytes,
      ...(session.reviewJobId ? { jobId: session.reviewJobId } : { findings: session.issues ?? [] }),
    });
    if (result.saved) {
      session.exportedComments = {
        commentsAdded: result.commentsAdded,
        anchoredCount: result.anchoredCount,
        fallbackCount: result.fallbackCount,
      };
      lastExportedSessionId.value = session.file.id;
      toasts.addToast(formatExportSummary(session.exportedComments), "success");
    }
  } catch (error) {
    const message = typeof error === "string" ? error : error instanceof Error ? error.message : String(error);
    toasts.addToast(message, "error");
  } finally {
    isExportingDocx.value = false;
  }
}

async function openExportedWord() {
  if (!canOpenExportedDocx.value || isOpeningWord.value) return;
  isOpeningWord.value = true;
  try {
    await invoke("open_exported_docx");
  } catch (error) {
    const message = typeof error === "string" ? error : error instanceof Error ? error.message : String(error);
    toasts.addToast(message, "error");
  } finally {
    isOpeningWord.value = false;
  }
}

const workflowSteps = [
  {
    title: "Drop or browse for documents",
    detail: "Upload one or more files and include an optional custom prompt for the first pass.",
  },
  {
    title: "Initial review auto-starts",
    detail:
      "Selecting an active document triggers a quick outline and risk triage so you see actionable context immediately.",
  },
  {
    title: "Chat in the workspace",
    detail:
      "Follow-up questions stay threaded with the document, with the full text kept in context.",
  },
  {
    title: "Return via dashboard",
    detail:
      "All sessions appear in the active documents list. Jump back in anytime to continue the same chat.",
  },
];
</script>

<template>
  <div class="space-y-6">
    <header class="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
      <div class="space-y-1">
        <h1 class="h1">Document Review</h1>
        <p class="body-muted">Review and chat with your documents.</p>
      </div>
      <div class="flex flex-wrap items-center gap-3">
        <ModelSelector v-model="selectedModel" :refresh-on-focus="true" label="Model" />
        <span v-if="modeKnown" class="badge-trust">{{ confidentiality.label }}</span>
        <button
          v-if="IS_DEV_BUILD"
          class="btn-secondary flex items-center gap-2 text-xs"
          type="button"
          @click="() => (showApiDocs = !showApiDocs)"
        >
          API surface
        </button>
      </div>
    </header>

    <ModelDriftBanner />

    <section v-if="showApiDocs" class="card space-y-3 text-xs text-[var(--primary-600)]">
      <header class="flex items-center justify-between">
        <h2 class="text-sm font-semibold text-[var(--primary-800)]">Backend expectations</h2>
        <button class="btn-secondary text-xs" type="button" @click="showApiDocs = false">Hide</button>
      </header>
      <ul class="space-y-2">
        <li v-for="doc in backendRegistry" :key="doc.command" class="rounded border border-[var(--primary-200)] bg-[var(--card)] p-3">
          <div class="text-sm font-semibold text-[var(--primary-800)]">{{ doc.command }}</div>
          <p class="mt-1 font-medium text-[var(--primary-700)]">{{ doc.description }}</p>
          <pre class="mt-2 overflow-auto rounded bg-[var(--primary-100)] p-2 text-[10px]">{{ JSON.stringify(doc.expectedPayload, null, 2) }}</pre>
          <p class="mt-2 text-[var(--primary-500)]">{{ doc.notes }}</p>
        </li>
      </ul>
    </section>

    <div class="grid gap-6 xl:grid-cols-[340px,1fr]">
      <div class="space-y-6">
        <section class="card space-y-4">
          <header class="space-y-1">
            <h2 class="text-base font-semibold text-[var(--primary-800)]">Start a new review</h2>
            <p class="text-sm text-[var(--primary-600)]">
              Drop files or browse from disk, then tailor the first-pass analysis with your own prompt.
            </p>
          </header>

          <div
            class="flex flex-col gap-4 rounded-lg border-2 border-dashed border-[var(--primary-400)] bg-[var(--primary-200)] p-4 text-center transition hover:border-[var(--accent-500)] hover:bg-[color:color-mix(in_srgb,var(--primary-200)_40%,var(--card))]"
            @dragover.prevent
            @drop="handleDrop"
          >
            <div class="text-base font-medium">Drop files here or browse</div>
            <p class="text-xs text-[var(--primary-600)]">
              PDF, DOCX, TXT supported. <template v-if="isLocalMode">{{ confidentiality.notice }}</template>
            </p>
            <div class="flex flex-wrap items-center justify-center gap-3">
              <button class="btn-primary" type="button" @click="triggerFilePicker">Browse Files</button>
              <input
                ref="fileInputRef"
                type="file"
                class="hidden"
                accept=".pdf,.docx,.txt"
                multiple
                @change="handleInputChange"
              />
            </div>

            <label class="text-left text-sm text-[var(--primary-700)]">
              Custom prompt (optional)
              <textarea
                v-model="customPrompt"
                class="input mt-1 min-h-[80px]"
                placeholder="e.g. Focus on indemnity, renewal, and data handling clauses."
              />
            </label>
          </div>

          <p class="text-xs text-[var(--primary-500)]">
            The prompt is stored with each session so summaries and follow-up answers stay aligned with your priorities.
          </p>
        </section>

        <section class="card space-y-3">
          <header class="flex items-center justify-between">
            <div>
              <h2 class="text-sm font-semibold uppercase tracking-wide text-[var(--primary-500)]">
                Active document sessions
              </h2>
              <p class="text-xs text-[var(--primary-500)]">Select a session to resume a chat or trigger an initial review.</p>
            </div>
          </header>

          <ul class="space-y-2">
            <li v-for="session in orderedSessions" :key="session.file.id">
              <button
                type="button"
                class="group flex w-full flex-col rounded-lg border bg-[var(--card)] px-3 py-2 text-left transition hover:border-[var(--accent-400)]"
                :class="activeSession?.file.id === session.file.id ? 'border-[var(--accent-500)] shadow-sm' : 'border-[var(--primary-300)]'"
                @click="openSession(session.file.id)"
              >
                <div class="flex items-center justify-between">
                  <span class="text-sm font-semibold text-[var(--primary-800)]">{{ session.file.name }}</span>
                  <span class="text-xs text-[var(--primary-500)]">{{ formatSize(session.file.size) }}</span>
                </div>
                <div class="mt-1 flex flex-wrap items-center gap-2 text-xs text-[var(--primary-500)]">
                  <span
                    class="rounded-full px-2 py-0.5 font-semibold"
                    :class="[
                      session.reviewStatus === 'ready'
                        ? 'bg-[var(--primary-100)] text-[var(--primary-600)]'
                        : session.reviewStatus === 'running'
                          ? 'bg-[var(--accent-100)] text-[var(--accent-600)]'
                          : 'bg-[var(--primary-900)] text-[var(--primary-foreground)]',
                    ]"
                  >
                    {{
                      session.reviewStatus === "ready"
                        ? "Summary ready"
                        : session.reviewStatus === "running"
                          ? "Reviewing"
                          : "Awaiting review"
                    }}
                  </span>
                  <span>Last touched {{ new Date(session.file.lastReviewedAt).toLocaleString() }}</span>
                </div>
              </button>
            </li>
          </ul>
        </section>

        <section class="card space-y-3">
          <h2 class="text-sm font-semibold uppercase tracking-wide text-[var(--primary-500)]">Suggested workflow</h2>
          <ol class="space-y-2 text-sm text-[var(--primary-600)]">
            <li
              v-for="(step, index) in workflowSteps"
              :key="step.title"
              class="flex gap-3 rounded-md border border-[var(--primary-200)] bg-[var(--primary-100)] p-3"
            >
              <span class="flex h-6 w-6 items-center justify-center rounded-full bg-[var(--accent-500)] text-xs font-semibold text-[var(--primary-foreground)]">
                {{ index + 1 }}
              </span>
              <div>
                <div class="font-semibold text-[var(--primary-700)]">{{ step.title }}</div>
                <p class="text-xs text-[var(--primary-500)]">{{ step.detail }}</p>
              </div>
            </li>
          </ol>
        </section>
      </div>

      <section class="card flex h-full flex-col space-y-4">
        <div v-if="activeSession" class="flex flex-col space-y-4">
          <header class="flex flex-col gap-2 border-b border-[var(--primary-200)] pb-3 md:flex-row md:items-center md:justify-between">
            <div>
              <h2 class="text-lg font-semibold text-[var(--primary-800)]">
                {{ activeSession.file.name }}
              </h2>
              <p v-if="activeSession.file.isSample" class="text-sm text-[var(--primary-600)]">
                Sample document: synthetic NDA with fictional parties.
              </p>
              <p class="text-xs text-[var(--primary-500)]">
                {{ formatSize(activeSession.file.size) }} • Session since {{ new Date(activeSession.file.lastReviewedAt).toLocaleDateString() }}
              </p>
            </div>
            <div class="flex flex-wrap items-center gap-3">
              <span
                class="rounded-full px-3 py-1 text-xs font-semibold uppercase"
                :class="[
                  activeSession.reviewStatus === 'ready'
                    ? 'bg-[var(--primary-100)] text-[var(--primary-600)]'
                    : activeSession.reviewStatus === 'running'
                      ? 'bg-[var(--accent-100)] text-[var(--accent-700)]'
                      : 'bg-[var(--primary-900)] text-[var(--primary-foreground)]',
                ]"
              >
                {{
                  activeSession.reviewStatus === "ready"
                    ? "Initial review complete"
                    : activeSession.reviewStatus === "running"
                      ? "Review in progress"
                      : "Awaiting review"
                }}
              </span>
              <span v-if="isSyncingBackend" class="flex items-center gap-2 text-xs text-[var(--primary-500)]">
                <BreathMark /> Syncing with backend...
              </span>
            </div>
          </header>

          <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--primary-200)] bg-[var(--primary-50)] px-3 py-2">
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="export-margin-comments"
                class="btn-secondary text-xs"
                :disabled="!canExportMarginComments"
                :title="exportDisabledReason || undefined"
                @click="exportMarginComments"
              >
                <span v-if="!isExportingDocx">Export with Margin Comments</span>
                <span v-else class="flex items-center gap-2"><BreathMark />Exporting…</span>
              </button>
              <button
                v-if="canOpenExportedDocx"
                type="button"
                data-testid="open-in-word"
                class="btn-secondary text-xs"
                :disabled="isOpeningWord"
                @click="openExportedWord"
              >
                Open in Word
              </button>
            </div>
            <p
              v-if="activeSession.exportedComments"
              role="status"
              data-testid="review-export-status"
              class="text-xs text-[var(--primary-600)]"
            >
              {{ formatExportSummary(activeSession.exportedComments) }}
            </p>
            <p
              v-else-if="exportDisabledReason"
              data-testid="review-export-hint"
              class="text-xs text-[var(--primary-500)]"
            >
              {{ exportDisabledReason }}
            </p>
          </div>

          <p v-if="activeSession.reviewStatus === 'running' && activeSession.elapsedMs >= 60_000" role="status" class="body-muted">
            Still working, about {{ Math.floor(activeSession.elapsedMs / 60_000) }} min so far.
          </p>

          <section class="rounded-lg border border-[var(--primary-200)] bg-[var(--primary-50)] p-4 text-sm text-[var(--primary-700)]">
            <h3 class="mb-2 text-xs font-semibold uppercase tracking-wide text-[var(--primary-500)]">
              Initial review summary
            </h3>
            <p v-if="activeSession.summary">{{ activeSession.summary }}</p>
            <p v-else class="text-[var(--primary-500)]">
              Select a document to trigger its first-pass review and populate this summary.
            </p>
          </section>

          <div class="flex-1 space-y-3 overflow-auto pr-1">
            <div
              v-for="message in activeMessages"
              :key="message.id"
              :class="message.role === 'user' ? 'message-user' : 'message-assistant'"
            >
              <div class="mb-2 flex items-center justify-between text-xs text-[var(--primary-500)]">
                <span>{{ message.role === "user" ? "You" : "Elefant Assistant" }}</span>
                <span>{{ message.timestamp }}</span>
              </div>
              <p class="whitespace-pre-line">{{ message.content }}</p>
            </div>
          </div>

          <div v-if="activeSession.chatError" role="alert" class="space-y-2">
            <p>{{ activeSession.chatError }}</p>
            <button type="button" class="btn-secondary" :disabled="activeSession.chatPending" @click="prepareChat(activeSession)">Retry chat</button>
          </div>

          <form class="flex gap-2" @submit.prevent="askQuestion">
            <label class="sr-only" for="document-question">Ask a follow-up</label>
            <input
              id="document-question"
              v-model="question"
              class="input flex-1"
              placeholder="Ask about obligations, timelines, or definitions..."
            />
            <button type="submit" class="btn-primary" :disabled="isSending || !activeSession.chatReady">Send</button>
          </form>
        </div>

        <div v-else class="flex flex-1 flex-col items-center justify-center space-y-3 text-center text-sm text-[var(--primary-600)]">
          <p>Select a document session from the left to view its summary and conversation.</p>
          <p>Upload a new file or choose an existing session to resume the chat where you left off.</p>
        </div>
      </section>
    </div>
  </div>
</template>
