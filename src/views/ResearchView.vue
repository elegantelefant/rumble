<script setup lang="ts">
defineOptions({ name: "ResearchView" });
import { computed, onActivated, onMounted, ref, watch } from "vue";
import { openUrl } from "@tauri-apps/plugin-opener";
import { backendRegistry } from "../modules/backend/backendClient";
import { createResearchJob, listJobs, pollResearchResult, waitForResearch } from "../api/sidecar";
import type { JobResponse } from "../api/models/jobResponse";
import { useModels } from "../composables/models";
import { useToast } from "../composables/toast";
import type { ChatMessage } from "../types/chat";
import { generateId, formatTimestamp } from "../utils/ids";
import BreathMark from "../components/BreathMark.vue";

type ResearchThread = {
  id: string;
  title: string;
  status: "draft" | "running" | "complete";
  createdAt: string;
  lastUpdated: string;
  summary: string;
  model: string;
  messages: ChatMessage[];
  isResearching: boolean;
  // Sidecar jobs behind this thread; a restored thread is rebuilt from its one job on every load.
  jobIds: string[];
  restored?: boolean;
};

const toasts = useToast();
const ELEFANT_URL = "https://elefant.legal";

async function openExternal(url: string) {
  try {
    await openUrl(url);
  } catch (error) {
    toasts.addToast(`Could not open the link: ${typeof error === "string" ? error : String(error)}`, "error");
  }
}

const { models: modelInventory, loadModels } = useModels();

const threads = ref<ResearchThread[]>([
  {
    id: generateId(),
    title: "Tax compliance for SaaS contracts",
    status: "complete",
    createdAt: new Date(Date.now() - 1000 * 60 * 60 * 6).toISOString(),
    lastUpdated: new Date(Date.now() - 1000 * 60 * 25).toISOString(),
    summary:
      "Mapped nexus triggers for five jurisdictions and highlighted withholding obligations for digital services.",
    model: "elefant-local",
    isResearching: false,
    jobIds: [],
    messages: [
      {
        id: generateId(),
        role: "assistant",
        content: "Ask a question to expand this research thread.",
        timestamp: formatTimestamp(),
      },
    ],
  },
  {
    id: generateId(),
    title: "GDPR data retention checklist",
    status: "running",
    createdAt: new Date(Date.now() - 1000 * 60 * 15).toISOString(),
    lastUpdated: new Date(Date.now() - 1000 * 60 * 5).toISOString(),
    summary: "Compiling supervisory guidance and recent enforcement actions involving data retention.",
    model: "elefant-local",
    isResearching: false,
    jobIds: [],
    messages: [
      {
        id: generateId(),
        role: "assistant",
        content: "Working through the supervisory decisions and ENISA recommendations.",
        timestamp: formatTimestamp(),
      },
    ],
  },
]);

const sampleThreadIds = new Set(threads.value.map((thread) => thread.id));

const activeThreadId = ref(threads.value[0]?.id ?? null);
const prompt = ref("");
const selectedModel = ref(modelInventory.value.find((m) => m.available)?.id ?? "");

// Models load asynchronously from the sidecar; pick a default once they arrive.
watch(modelInventory, (list) => {
  if (!selectedModel.value || !list.some((m) => m.id === selectedModel.value)) {
    selectedModel.value = list.find((m) => m.available)?.id ?? "";
  }
}, { immediate: true });

async function restoredThread(job: JobResponse): Promise<ResearchThread> {
  const question = job.query ?? "Research question";
  const thread: ResearchThread = {
    id: job.id,
    title: question.length > 80 ? `${question.slice(0, 80)}...` : question,
    status: job.status === "completed" ? "complete" : job.status === "failed" ? "draft" : "running",
    createdAt: job.created_at,
    lastUpdated: job.completed_at ?? job.created_at,
    summary: job.status === "failed" ? `Research failed: ${job.error ?? "unknown error"}` : "",
    model: "",
    isResearching: false,
    jobIds: [job.id],
    restored: true,
    messages: [{ id: generateId(), role: "user", content: question, timestamp: formatTimestamp(new Date(job.created_at)) }],
  };
  if (job.status === "completed") {
    try {
      const result = await pollResearchResult(job.id);
      const answer = result.result ?? "No findings returned.";
      thread.messages.push({
        id: generateId(),
        role: "assistant",
        content: answer,
        timestamp: formatTimestamp(new Date(thread.lastUpdated)),
        citations: (result.sources ?? []).map((s) => s.title || s.url || s.id),
      });
      thread.summary = answer.slice(0, 180) + (answer.length > 180 ? "..." : "");
    } catch (error) {
      // One unreadable job keeps its question in the list rather than failing the whole history.
      console.error(`Failed to load research findings for job ${job.id}:`, error);
      thread.summary = "Findings couldn't be loaded.";
    }
  }
  return thread;
}

// History lives in the sidecar's job store: restore it on every load, and drop threads
// whose jobs are gone (deleted with all local data, or past retention).
async function loadHistory() {
  let stored: JobResponse[];
  try {
    stored = await listJobs("research");
  } catch (error) {
    // Kept as it was; the next load retries, as the model list does.
    console.error("Failed to load research history from sidecar:", error);
    return;
  }
  const sessionJobIds = new Set(threads.value.filter((thread) => !thread.restored).flatMap((thread) => thread.jobIds));
  const shown = new Map(threads.value.filter((thread) => thread.restored).map((thread) => [thread.id, thread]));
  const restored = await Promise.all(
    stored.filter((job) => !sessionJobIds.has(job.id)).map((job) => shown.get(job.id) ?? restoredThread(job)),
  );
  // Read the list again after the fetches: a thread started or submitted meanwhile stays.
  const storedIds = new Set(stored.map((job) => job.id));
  const live = threads.value.filter(
    (thread) => !thread.restored
      && (thread.isResearching || !thread.jobIds.length || thread.jobIds.some((id) => storedIds.has(id))),
  );
  const liveJobIds = new Set(live.flatMap((thread) => thread.jobIds));
  threads.value = [
    ...live.filter((thread) => !sampleThreadIds.has(thread.id)),
    ...restored.filter((thread) => !liveJobIds.has(thread.id)),
    ...live.filter((thread) => sampleThreadIds.has(thread.id)),
  ];
  if (!threads.value.some((thread) => thread.id === activeThreadId.value)) {
    activeThreadId.value = threads.value[0]?.id ?? null;
  }
}

// A kept-alive view runs both hooks on its first mount; one load at a time.
let historyLoad: Promise<void> | null = null;
function reloadHistory() {
  historyLoad ??= loadHistory().finally(() => {
    historyLoad = null;
  });
}

onMounted(() => {
  void loadModels();
  reloadHistory();
});
// Kept alive: after a mode switch invalidates the list, or local data is deleted, reload on return.
onActivated(() => {
  void loadModels();
  reloadHistory();
});
const showApiDocs = ref(false);
const researchDocs = computed(() =>
  backendRegistry.value.filter((doc) => doc.command.includes("research")),
);

const activeThread = computed(() =>
  activeThreadId.value ? threads.value.find((thread) => thread.id === activeThreadId.value) ?? null : null,
);

const messages = computed(() => activeThread.value?.messages ?? []);

// Model defaults to first available; no runtime re-check needed

function startNewThread() {
  const newThread: ResearchThread = {
    id: generateId(),
    title: "Untitled research thread",
    status: "draft",
    createdAt: new Date().toISOString(),
    lastUpdated: new Date().toISOString(),
    summary: "No findings yet. Submit a question to begin the research pass.",
    model: selectedModel.value || "elefant-local",
    isResearching: false,
    jobIds: [],
    messages: [
      {
        id: generateId(),
        role: "assistant",
        content: "Ready whenever you are. What would you like me to investigate?",
        timestamp: formatTimestamp(),
      },
    ],
  };
  threads.value.unshift(newThread);
  activeThreadId.value = newThread.id;
}

async function submitPrompt() {
  const thread = activeThread.value;
  if (!thread || !prompt.value.trim() || thread.isResearching) return;

  if (!selectedModel.value) {
    toasts.addToast("No models available. Check that Ollama is running with a model pulled, or add a provider key in Settings.", "error");
    return;
  }

  thread.isResearching = true;
  // A follow-up makes a restored thread this session's own, so a reload keeps it whole.
  thread.restored = false;
  const content = prompt.value.trim();
  prompt.value = "";

  thread.messages.push({
    id: generateId(),
    role: "user",
    content,
    timestamp: formatTimestamp(),
  });
  thread.status = "running";
  thread.lastUpdated = new Date().toISOString();
  thread.summary = "Research underway. Verify any cited authorities independently.";

  try {
    toasts.addToast("Research request sent to backend.", "info");
    const job = await createResearchJob({ question: content, model: selectedModel.value || undefined });
    thread.jobIds.push(job.report_id);
    const result = await waitForResearch(job.report_id);

    if (result.status === "failed") {
      throw new Error("Research failed: the AI could not process this query.");
    }

    const answer = result.result ?? "No findings returned.";
    const citations = (result.sources ?? []).map(
      (s) => s.title || s.url || s.id,
    );

    thread.messages.push({
      id: generateId(),
      role: "assistant",
      content: answer,
      timestamp: formatTimestamp(),
      citations,
    });
    thread.status = "complete";
    thread.summary = answer.slice(0, 180) + (answer.length > 180 ? "..." : "");
  } catch (error) {
    console.error(error);
    const msg = error instanceof Error ? error.message : "Research request failed.";
    toasts.addToast(msg, "error");
    thread.status = "draft";
  } finally {
    thread.lastUpdated = new Date().toISOString();
    thread.isResearching = false;
  }
}

function activateThread(id: string) {
  activeThreadId.value = id;
}

const workflowNotes = [
  {
    title: "Draft the request",
    description:
      "Frame the issue, key jurisdictions, and any known authorities. Longer prompts generate better first passes.",
  },
  {
    title: "Review generated memo",
    description:
      "Responses are AI-generated without live legal database access. Verify authorities independently and ask follow-up questions to iterate.",
  },
  {
    title: "Return via history",
    description:
      "The left-hand dashboard keeps a running audit log. Resume any matter by choosing its saved thread.",
  },
];
</script>

<template>
  <div class="space-y-6">
    <header class="flex flex-col gap-2">
      <h1 class="h1">Research Assistant</h1>
      <p class="body-muted">
        Draft research outlines and issue framing with your selected model. Responses are AI-generated without live legal database access: verify authorities independently.
        Need live legal verification?
        <a
          :href="ELEFANT_URL"
          class="underline hover:text-[var(--accent-600)]"
          @click.prevent="openExternal(ELEFANT_URL)"
        >Elefant</a>.
      </p>
      <button class="btn-secondary self-start text-xs" type="button" @click="showApiDocs = !showApiDocs">
        {{ showApiDocs ? "Hide API surface" : "API surface" }}
      </button>
    </header>

    <section v-if="showApiDocs" class="card space-y-3 text-xs text-[var(--primary-600)]">
      <header class="flex items-center justify-between">
        <h2 class="text-sm font-semibold text-[var(--primary-800)]">Backend expectations</h2>
        <span v-if="!researchDocs.length" class="text-[var(--primary-500)]">No research-specific commands documented.</span>
      </header>
      <ul class="space-y-2">
        <li v-for="doc in researchDocs" :key="doc.command" class="rounded border border-[var(--primary-200)] bg-[var(--card)] p-3">
          <div class="text-sm font-semibold text-[var(--primary-800)]">{{ doc.command }}</div>
          <p class="mt-1 font-medium text-[var(--primary-700)]">{{ doc.description }}</p>
          <pre class="mt-2 overflow-auto rounded bg-[var(--primary-100)] p-2 text-[10px]">{{ JSON.stringify(doc.expectedPayload, null, 2) }}</pre>
          <p class="mt-2 text-[var(--primary-500)]">{{ doc.notes }}</p>
        </li>
      </ul>
    </section>

    <div class="grid gap-6 xl:grid-cols-[320px,1fr]">
      <aside class="card flex flex-col gap-5">
        <div class="flex items-center justify-between">
          <div>
            <h2 class="text-sm font-semibold uppercase tracking-wide text-[var(--primary-500)]">
              Research threads
            </h2>
            <p class="text-xs text-[var(--primary-500)]">Organised by matter so you can resume without losing context.</p>
          </div>
          <button class="btn-secondary text-xs" type="button" @click="startNewThread">New Thread</button>
        </div>

        <ul class="space-y-2 overflow-auto pr-1">
          <li v-for="thread in threads" :key="thread.id">
            <button
              type="button"
              class="group flex w-full flex-col rounded-lg border border-transparent bg-[var(--card)] px-3 py-2 text-left transition hover:border-[var(--accent-400)]"
              :class="activeThread?.id === thread.id ? 'border-[var(--accent-500)] shadow-sm' : ''"
              @click="activateThread(thread.id)"
            >
              <div class="flex items-center justify-between">
                <span class="text-sm font-semibold text-[var(--primary-800)]">{{ thread.title }}</span>
                <span
                  class="rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase"
                  :class="[
                    thread.status === 'complete'
                      ? 'bg-[var(--primary-100)] text-[var(--primary-600)]'
                      : thread.status === 'running'
                        ? 'bg-[var(--accent-100)] text-[var(--accent-700)]'
                        : 'bg-[var(--primary-900)] text-[var(--primary-foreground)]',
                  ]"
                >
                  {{
                    thread.status === "complete"
                      ? "Complete"
                      : thread.status === "running"
                        ? "In Progress"
                        : "Draft"
                  }}
                </span>
              </div>
              <div class="mt-1 text-xs text-[var(--primary-500)]">
                Updated {{ new Date(thread.lastUpdated).toLocaleString() }}
              </div>
              <p class="mt-2 text-xs text-[var(--primary-600)]">{{ thread.summary }}</p>
            </button>
          </li>
        </ul>

        <section class="rounded-lg border border-[var(--primary-200)] bg-[var(--primary-50)] p-3 text-xs text-[var(--primary-600)]">
          <h3 class="mb-2 text-xs font-semibold uppercase tracking-wide text-[var(--primary-500)]">
            Common workflow
          </h3>
          <ul class="space-y-2">
            <li v-for="note in workflowNotes" :key="note.title">
              <div class="font-semibold text-[var(--primary-700)]">{{ note.title }}</div>
              <p>{{ note.description }}</p>
            </li>
          </ul>
        </section>
      </aside>

      <section class="card flex h-full flex-col space-y-5">
        <header class="space-y-3">
          <div class="flex flex-wrap items-center gap-3">
            <label class="text-sm font-medium text-[var(--primary-700)]">
              Model
              <select class="input mt-1" v-model="selectedModel">
                <option value="" disabled>Select a model (configure in Settings)</option>
                <option
                  v-for="option in modelInventory"
                  :key="option.id"
                  :value="option.id"
                  :disabled="!option.available"
                >
                  {{ option.label }} · {{ option.provider }} {{ option.available ? "" : "(add API key)" }}
                </option>
              </select>
            </label>
            <span class="text-xs text-[var(--primary-500)]">
              Hosted models unlock after you store provider API keys in Settings.
            </span>
          </div>
          <div>
            <label class="sr-only" for="research-question">Research question</label>
            <textarea
              id="research-question"
              v-model="prompt"
              class="input min-h-[140px]"
              placeholder="Draft a question for the research team. Include jurisdictions, facts, desired deliverable, and any exclusions."
            />
          </div>
          <div class="flex items-center justify-between">
            <button class="btn-primary" type="button" :disabled="activeThread?.isResearching" @click="submitPrompt">
              <BreathMark v-if="activeThread?.isResearching" />
              <span>Start Research</span>
            </button>
            <span class="text-xs text-[var(--primary-500)]">
              Verify AI-generated research notes against primary legal sources before relying on them.
            </span>
          </div>
        </header>

        <div class="flex-1 space-y-3 overflow-auto pr-1">
          <div
            v-for="message in messages"
            :key="message.id"
            :class="message.role === 'user' ? 'message-user' : 'message-assistant'"
          >
            <div class="mb-1 flex items-center justify-between text-[10px] uppercase tracking-wide text-[var(--primary-500)]">
              <span>{{ message.role === "user" ? "You" : "Research agent" }}</span>
              <span>{{ message.timestamp }}</span>
            </div>
            <p class="text-sm">{{ message.content }}</p>
            <div v-if="message.citations?.length" class="mt-2 flex flex-wrap gap-2 text-[0.65rem]">
              <span v-for="cite in message.citations" :key="cite" class="chip">
                {{ cite }}
              </span>
            </div>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>
