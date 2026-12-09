<script setup lang="ts">
defineOptions({ name: "TranslationView" });
import { computed, onActivated, onMounted, ref, watch } from "vue";
import { backendRegistry } from "../modules/backend/backendClient";
import { getJobResult, listJobs, translate } from "../api/sidecar";
import type { JobResponse } from "../api/models/jobResponse";
import { useToast } from "../composables/toast";
import { useModels } from "../composables/models";
import ModelDriftBanner from "../components/ModelDriftBanner.vue";
import ModelSelector from "../components/ModelSelector.vue";
import { generateId } from "../utils/ids";
import BreathMark from "../components/BreathMark.vue";

type TranslationJob = {
  id: string;
  // Unknown for a restored job: the job list carries only its source text.
  targetLanguage?: string;
  inputText: string;
  outputText: string;
  status: "draft" | "complete";
  createdAt: string;
  lastUpdated: string;
  restored?: boolean;
};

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

const targetLanguage = ref("es");
const sourceText = ref("");
const translatedText = ref("");
let editorRevision = 0;
watch([sourceText, targetLanguage], () => {
  editorRevision++;
  translatedText.value = "";
}, { flush: "sync" });
const IS_DEV_BUILD = import.meta.env.DEV;
const showApiDocs = ref(false);
const isTranslating = ref(false);

const jobs = ref<TranslationJob[]>([]);

const sampleJobIds = new Set(jobs.value.map((job) => job.id));

const activeJobId = ref(jobs.value[0]?.id ?? null);

const activeJob = computed(() =>
  activeJobId.value ? jobs.value.find((job) => job.id === activeJobId.value) ?? null : null,
);

function updateEditorFromJob(job: TranslationJob | null) {
  if (!job) return;
  if (job.targetLanguage) targetLanguage.value = job.targetLanguage;
  sourceText.value = job.inputText;
  translatedText.value = job.outputText;
}

watch(activeJobId, () => {
  editorRevision++;
  translatedText.value = "";
  updateEditorFromJob(activeJob.value);
}, { flush: "sync" });

const pendingJob = ref<TranslationJob | null>(null);
const copiedTranslation = ref(false);

function activateJob(job: TranslationJob) {
  if (sourceText.value.trim() && sourceText.value !== job.inputText) {
    pendingJob.value = job;
    return;
  }
  pendingJob.value = null;
  activeJobId.value = job.id;
  updateEditorFromJob(job);
}

function confirmLoadPendingJob() {
  if (!pendingJob.value) return;
  const job = pendingJob.value;
  pendingJob.value = null;
  activeJobId.value = job.id;
  updateEditorFromJob(job);
}

function cancelLoadPendingJob() {
  pendingJob.value = null;
}

async function copyTranslation() {
  if (!translatedText.value.trim()) return;
  try {
    await navigator.clipboard.writeText(translatedText.value);
    copiedTranslation.value = true;
    setTimeout(() => {
      copiedTranslation.value = false;
    }, 2000);
  } catch (error) {
    toast.addToast(
      `Could not copy translation: ${typeof error === "string" ? error : String(error)}`,
      "error",
    );
  }
}

const translationDocs = computed(() =>
  backendRegistry.value.filter((doc) => doc.command.includes("translation")),
);

const toast = useToast();

async function storedTranslation(job: JobResponse): Promise<string> {
  if (job.status !== "completed") return "";
  try {
    const result = (await getJobResult(job.id)).result as { translated_text?: unknown } | undefined;
    return typeof result?.translated_text === "string" ? result.translated_text : "";
  } catch (error) {
    // One unreadable job keeps its source text in the list rather than failing the whole history.
    console.error(`Failed to load translation for job ${job.id}:`, error);
    return "";
  }
}

async function restoredTranslation(job: JobResponse): Promise<TranslationJob> {
  return {
    id: job.id,
    inputText: job.query ?? "",
    outputText: await storedTranslation(job),
    status: job.status === "completed" ? "complete" : "draft",
    createdAt: job.created_at,
    lastUpdated: job.completed_at ?? job.created_at,
    restored: true,
  };
}

// Stored translations come from the sidecar's job store, rebuilt on every load so
// deleted or expired ones disappear.
async function loadHistory() {
  const revision = editorRevision;
  try {
    const restored = await Promise.all((await listJobs("translate")).map(restoredTranslation));
    const live = jobs.value.filter((job) => !job.restored);
    jobs.value = [
      ...live.filter((job) => !sampleJobIds.has(job.id)),
      ...restored,
      ...live.filter((job) => sampleJobIds.has(job.id)),
    ];
    if (revision === editorRevision && !jobs.value.some((job) => job.id === activeJobId.value)) activeJobId.value = jobs.value[0]?.id ?? null;
  } catch (error) {
    // Kept as it was; the next load retries, as the model list does.
    console.error("Failed to load translation history from sidecar:", error);
  }
}

// A kept-alive view runs both hooks on its first mount; one load at a time.
let historyLoad: Promise<void> | null = null;
function reloadHistory() {
  historyLoad ??= loadHistory().finally(() => {
    historyLoad = null;
  });
}
onMounted(reloadHistory);
onActivated(() => {
  void loadModels();
  reloadHistory();
});

async function runTranslation() {
  const input = sourceText.value.trim();
  if (!input || isTranslating.value) return;
  const revision = editorRevision;
  const language = targetLanguage.value;
  translatedText.value = "";
  isTranslating.value = true;
  try {
    const response = await translate({
      text: input,
      target_lang: language,
      ...(selectedModel.value ? { model: selectedModel.value } : {}),
    });
    const output = response.translated_text;

    const newJob: TranslationJob = {
      id: generateId(),
      targetLanguage: language,
      inputText: input,
      outputText: output,
      status: "complete",
      createdAt: new Date().toISOString(),
      lastUpdated: new Date().toISOString(),
    };

    jobs.value.unshift(newJob);
    if (revision === editorRevision) {
      activeJobId.value = newJob.id;
      translatedText.value = output;
    }
    toast.addToast("Translation complete.", "success");
  } catch (error) {
    const message = typeof error === "string" ? error : error instanceof Error ? error.message : "Translation failed. Check sidecar logs.";
    console.error("Translation error:", error);
    toast.addToast(message, "error");
  } finally {
    isTranslating.value = false;
  }
}

const dashboardNotes = computed(() => [
  "History keeps translations per matter.",
  ...(IS_DEV_BUILD ? ["Hosted models require API keys saved in Settings."] : []),
  "Copy output text to share for external counsel review or certified requests.",
]);
</script>

<template>
  <div class="space-y-6">
    <header class="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
      <div>
        <h1 class="h1">Translation</h1>
        <p class="body-muted">
          Draft-quality translations for legal review workflows. Verify with certified professionals before filing.
        </p>
      </div>
      <div class="badge-trust border-[var(--warning)] bg-[color:color-mix(in_srgb,var(--warning)_5%,transparent)] text-[var(--warning)]">
        Draft Quality • Verify before filing
      </div>
    </header>

    <ModelDriftBanner />

    <button v-if="IS_DEV_BUILD" class="btn-secondary text-xs" type="button" @click="showApiDocs = !showApiDocs">
      {{ showApiDocs ? "Hide API surface" : "API surface" }}
    </button>

    <section v-if="showApiDocs" class="card space-y-3 text-xs text-[var(--primary-600)]">
      <header class="flex items-center justify-between">
        <h2 class="text-sm font-semibold text-[var(--primary-800)]">Backend expectations</h2>
        <span v-if="!translationDocs.length" class="text-[var(--primary-500)]">No translation-specific commands documented.</span>
      </header>
      <ul class="space-y-2">
        <li v-for="doc in translationDocs" :key="doc.command" class="rounded border border-[var(--primary-200)] bg-[var(--card)] p-3">
          <div class="text-sm font-semibold text-[var(--primary-800)]">{{ doc.command }}</div>
          <p class="mt-1 font-medium text-[var(--primary-700)]">{{ doc.description }}</p>
          <pre class="mt-2 overflow-auto rounded bg-[var(--primary-100)] p-2 text-[10px]">{{ JSON.stringify(doc.expectedPayload, null, 2) }}</pre>
          <p class="mt-2 text-[var(--primary-500)]">{{ doc.notes }}</p>
        </li>
      </ul>
    </section>

    <div class="grid gap-6 xl:grid-cols-[320px,1fr]">
      <aside class="card space-y-4">
        <div>
          <h2 class="text-sm font-semibold uppercase tracking-wide text-[var(--primary-500)]">
            Translation history
          </h2>
          <p class="text-xs text-[var(--primary-500)]">Resume prior jobs for consistency across matters.</p>
        </div>
        <div
          v-if="pendingJob"
          role="alertdialog"
          aria-label="Discard unsaved text confirmation"
          class="space-y-2 rounded-lg border border-[var(--warning)] bg-[var(--primary-50)] p-3 text-xs text-[var(--primary-700)]"
        >
          <p>You have unsaved text. Load this history entry and discard changes?</p>
          <div class="flex flex-wrap gap-2">
            <button type="button" class="btn-primary text-xs" @click="confirmLoadPendingJob">
              Discard and load
            </button>
            <button type="button" class="btn-secondary text-xs" @click="cancelLoadPendingJob">
              Cancel
            </button>
          </div>
        </div>
        <ul class="space-y-2">
          <li v-for="job in jobs" :key="job.id">
            <button
              type="button"
              class="group flex w-full flex-col rounded-lg border bg-[var(--card)] px-3 py-2 text-left transition hover:border-[var(--accent-400)]"
              :class="activeJob?.id === job.id ? 'border-[var(--accent-500)] shadow-sm' : 'border-transparent'"
              @click="activateJob(job)"
            >
              <div class="flex items-center justify-between text-sm font-semibold text-[var(--primary-800)]">
                <span>{{ job.targetLanguage ? `→ ${job.targetLanguage.toUpperCase()}` : "Restored" }}</span>
                <span class="text-xs text-[var(--primary-500)]">{{ new Date(job.lastUpdated).toLocaleString() }}</span>
              </div>
              <p class="mt-1 text-xs text-[var(--primary-600)]">
                {{ job.inputText.slice(0, 90) }}{{ job.inputText.length > 90 ? "..." : "" }}
              </p>
            </button>
          </li>
        </ul>

        <section class="rounded-lg border border-[var(--primary-200)] bg-[var(--primary-50)] p-3 text-xs text-[var(--primary-600)]">
          <h3 class="mb-2 text-xs font-semibold uppercase tracking-wide text-[var(--primary-500)]">
            Workflow tips
          </h3>
          <ul class="space-y-2">
            <li v-for="note in dashboardNotes" :key="note">{{ note }}</li>
          </ul>
        </section>
      </aside>

      <section class="card flex h-full flex-col space-y-4">
        <div class="flex flex-wrap items-end gap-4">
          <div class="w-full max-w-xs">
            <label class="text-sm font-medium text-[var(--primary-700)]">
              Target language
              <select v-model="targetLanguage" class="input mt-1">
                <option value="en">English</option>
                <option value="es">Spanish</option>
                <option value="fr">French</option>
                <option value="de">German</option>
                <option value="zh">Chinese</option>
              </select>
            </label>
          </div>
          <ModelSelector v-model="selectedModel" :refresh-on-focus="true" label="Model" />
        </div>

        <div class="grid gap-4 md:grid-cols-2">
          <label class="text-sm font-medium text-[var(--primary-700)]">
            Source text
            <textarea
              v-model="sourceText"
              class="input mt-1 h-64 resize-none"
              placeholder="Paste or type the passage you need translated..."
            />
          </label>
          <div class="text-sm font-medium text-[var(--primary-700)]">
            <div class="flex items-center justify-between gap-2">
              <label for="translation-output">Translation</label>
              <button
                type="button"
                class="btn-secondary text-xs"
                :disabled="!translatedText.trim()"
                @click="copyTranslation"
              >
                {{ copiedTranslation ? "Copied" : "Copy translation" }}
              </button>
            </div>
            <textarea id="translation-output" v-model="translatedText" class="input mt-1 h-64 resize-none" readonly />
          </div>
        </div>

        <div class="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <button class="btn-primary md:w-auto" type="button" @click="runTranslation" :disabled="isTranslating">
            <span v-if="isTranslating" class="flex items-center gap-2"><BreathMark />Translating...</span>
            <span v-else>Translate</span>
          </button>
          <div class="rounded-md border border-[var(--info)] bg-[var(--card)] px-3 py-2 text-xs text-[var(--info)]">
            Translation notes: terminology varies across jurisdictions. Engage a sworn translator for filings.
          </div>
        </div>
      </section>
    </div>
  </div>
</template>
