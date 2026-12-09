<script setup lang="ts">
defineOptions({ name: "DocumentDraftView" });
import { computed, nextTick, onActivated, onMounted, reactive, ref, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { createDraftJob, getJobResult, listJobs, waitForJob } from "../api/sidecar";
import type { JobResponse } from "../api/models/jobResponse";
import type { JobResultResponse } from "../api/models/jobResultResponse";
import type { DraftField } from "../api/models/draftField";
import { useToast } from "../composables/toast";
import { backendMode, CONFIDENTIALITY, confidentialityOf, loadBackendMode } from "../composables/backendMode";
import BreathMark from "../components/BreathMark.vue";

const toasts = useToast();

// Hidden until the mode is known rather than showing the unknown-state text
// while it's still loading.
const modeKnown = computed(() => backendMode.value !== null);
const confidentialityNotice = computed(() => CONFIDENTIALITY[confidentialityOf(backendMode.value)].notice);
onMounted(loadBackendMode);

type FieldConfig = {
  key: string;
  label: string;
  type?: string;
  placeholder?: string;
  // Alternate labels the drafting model might reasonably use in place of
  // this field's own label -- substitution (services/draft_substitution.py)
  // treats an alias exactly like the label.
  aliases?: string[];
};

const templateFields: Record<string, FieldConfig[]> = {
  employment: [
    { key: "employerName", label: "Employer Name", placeholder: "Company name", aliases: ["Employer", "Company", "Name of Employer"] },
    { key: "employeeName", label: "Employee Name", placeholder: "Full name", aliases: ["Name of Employee", "Full Name"] },
    { key: "startDate", label: "Start Date", type: "date", aliases: ["Commencement Date"] },
    { key: "salary", label: "Salary", placeholder: "$100,000", aliases: ["Compensation", "Annual Salary", "Base Salary"] },
    { key: "position", label: "Position", placeholder: "Role", aliases: ["Role", "Job Title", "Employee Title"] },
  ],
  nda: [
    { key: "disclosingParty", label: "Disclosing Party", placeholder: "Company or person", aliases: ["Discloser"] },
    { key: "receivingParty", label: "Receiving Party", placeholder: "Company or person", aliases: ["Recipient", "Receiver"] },
    { key: "effectiveDate", label: "Effective Date", type: "date", aliases: ["Start Date", "Commencement Date"] },
    { key: "duration", label: "Duration", type: "freetext", placeholder: "e.g. 2 years", aliases: ["Term", "Term Length"] },
  ],
  service: [
    { key: "serviceProvider", label: "Service Provider", placeholder: "Provider name", aliases: ["Provider", "Contractor"] },
    { key: "clientName", label: "Client Name", placeholder: "Client name", aliases: ["Client"] },
    { key: "startDate", label: "Start Date", type: "date", aliases: ["Commencement Date", "Effective Date"] },
    { key: "scopeOfWork", label: "Scope of Work", type: "freetext", placeholder: "Brief description", aliases: ["Scope", "Services"] },
  ],
};

type TemplateOption = { id: string; name: string; fileName?: string };

const builtInTemplates: TemplateOption[] = [
  { id: "employment", name: "Employment Agreement" },
  { id: "nda", name: "Non-Disclosure Agreement" },
  { id: "service", name: "Service Contract" },
];

// File names from the templates folder chosen in Settings (#144); the host reads it.
const folderTemplateNames = ref<string[]>([]);
const folderNotice = ref("");
const templates = computed<TemplateOption[]>(() => [
  ...builtInTemplates,
  ...folderTemplateNames.value.map((fileName) => ({ id: `folder:${fileName}`, name: fileName.replace(/\.[^.]+$/, ""), fileName })),
]);

async function loadFolderTemplates() {
  try {
    folderTemplateNames.value = await invoke<string[]>("list_templates");
    folderNotice.value = "";
  } catch (error) {
    folderNotice.value = typeof error === "string" ? error : String(error);
  }
}

let templatesLoad: Promise<void> | null = null;
function reloadFolderTemplates() {
  templatesLoad ??= loadFolderTemplates().finally(() => {
    templatesLoad = null;
  });
}

onMounted(reloadFolderTemplates);
onActivated(() => {
  void loadBackendMode();
  reloadFolderTemplates();
  reloadDraftHistory();
});

const selectedTemplate = ref("employment");
const draftForm = ref<HTMLFormElement | null>(null);
const formState = reactive<Record<string, string>>({});
const errors = reactive<Record<string, string>>({});
const isGenerating = ref(false);
const elapsedMs = ref(0);
const draftResult = ref("");
const draftWarnings = ref<string[]>([]);
const activeDraftTitle = ref<string | null>(null);
const hasExported = ref(false);
const isOpeningWord = ref(false);

// Drafts made earlier, from the sidecar's job store, so they survive a relaunch.
const draftHistory = ref<JobResponse[]>([]);

async function loadDraftHistory() {
  try {
    draftHistory.value = await listJobs("draft");
  } catch (error) {
    // Kept as it was; the next load retries, as the model list does.
    console.error("Failed to load draft history from sidecar:", error);
  }
}
let draftHistoryLoad: Promise<void> | null = null;
function reloadDraftHistory() {
  draftHistoryLoad ??= loadDraftHistory().finally(() => {
    draftHistoryLoad = null;
  });
}
onMounted(reloadDraftHistory);

function draftTitle(job: JobResponse): string {
  return (job.query ?? "").split("\n")[0].replace(/:$/, "").trim() || "Draft";
}

// The server's own contract doesn't guarantee these types (#49) -- a
// wrong-typed `warnings` would pass a plain `?? []` null guard, and
// iterating a string in the template's v-for renders one bullet per
// character instead of failing visibly.
function showDraft(result: JobResultResponse) {
  const payload = result.result as { draft?: unknown; warnings?: unknown } | undefined;
  draftResult.value = typeof payload?.draft === "string" ? payload.draft : "";
  draftWarnings.value = Array.isArray(payload?.warnings) ? payload.warnings : [];
}

async function openDraft(job: JobResponse) {
  try {
    showDraft(await getJobResult(job.id));
    activeDraftTitle.value = null;
    hasExported.value = false;
  } catch (error) {
    toasts.addToast(typeof error === "string" ? error : String(error), "error");
  }
}

const activeFields = computed(() => templateFields[selectedTemplate.value] ?? []);
const activeTemplate = computed(() => templates.value.find((t) => t.id === selectedTemplate.value));
const activeTemplateName = computed(() => activeTemplate.value?.name ?? "Selected");

function selectTemplate(id: string) {
  if (id === selectedTemplate.value || isGenerating.value) return;
  const dirty = Object.values(formState).some((value) => value.trim()) || !!draftResult.value;
  if (dirty && !confirm("Switch templates and discard the current draft and entered details?")) return;
  selectedTemplate.value = id;
}

watch(selectedTemplate, () => {
  draftResult.value = "";
  draftWarnings.value = [];
  activeDraftTitle.value = null;
  hasExported.value = false;
  Object.keys(formState).forEach((k) => delete formState[k]);
  Object.keys(errors).forEach((k) => delete errors[k]);
  formState.terms = "";
});

function sentenceCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

function validateField(key: string, label: string) {
  if (!formState[key]?.toString().trim()) {
    errors[key] = `${sentenceCase(label)} is required`;
  } else {
    delete errors[key];
  }
}

function validateForm() {
  for (const field of activeFields.value) {
    validateField(field.key, field.label);
  }
  return Object.keys(errors).length === 0;
}

async function generateDraft() {
  if (isGenerating.value) return;
  if (!validateForm()) {
    await nextTick();
    draftForm.value?.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus();
    return;
  }
  isGenerating.value = true;
  elapsedMs.value = 0;
  draftResult.value = "";
  draftWarnings.value = [];
  activeDraftTitle.value = null;
  hasExported.value = false;
  try {
    const fieldSummary = activeFields.value
      .map((f) => `${f.label}: ${formState[f.key] ?? ""}`)
      .filter((line) => !line.endsWith(": "))
      .join("\n");

    const fileName = activeTemplate.value?.fileName;
    const prompt = [
      fileName
        ? `Draft a document from this template (${fileName}), keeping its structure:\n\n${await invoke<string>("extract_template", { fileName })}`
        : `Draft a ${activeTemplateName.value} with the following details:`,
      fieldSummary,
      formState.terms?.trim() ? `\nAdditional terms: ${formState.terms.trim()}` : "",
    ].filter(Boolean).join("\n");

    // validateForm() above already guarantees every activeFields value is
    // non-blank before this point, so there's nothing left to filter out.
    const fields: DraftField[] = activeFields.value
      .map((f) => ({
        key: f.key,
        label: f.label,
        type: f.type,
        value: formState[f.key],
        aliases: f.aliases,
      }));

    // Additional Terms is global, not per-template, and optional -- only
    // sent when the user actually wrote something.
    if (formState.terms?.trim()) {
      fields.push({ key: "terms", label: "Additional Terms", type: "freetext", value: formState.terms.trim() });
    }

    const jobResponse = await createDraftJob({
      prompt,
      document_type: fileName ?? selectedTemplate.value,
      fields,
    });

    const result = await waitForJob("draft", jobResponse.job_id, (ms) => {
      elapsedMs.value = ms;
    });

    if (result.status === "failed") {
      throw new Error("Draft generation failed: the AI could not produce a draft.");
    }

    showDraft(result);
    activeDraftTitle.value = activeTemplateName.value;
    void loadDraftHistory();

    if (draftResult.value) {
      toasts.addToast("Draft prepared. Review before sharing with clients.", "success");
    } else {
      toasts.addToast("Draft completed but returned no content.", "info");
    }
  } catch (error) {
    // The host's extract_template rejects with a string, not an Error.
    const message = typeof error === "string" ? error : error instanceof Error ? error.message : "Failed to generate draft.";
    toasts.addToast(message, "error");
  } finally {
    elapsedMs.value = 0;
    isGenerating.value = false;
  }
}

async function exportDraft() {
  if (!draftResult.value) {
    toasts.addToast("Generate a draft before exporting.", "info");
    return;
  }

  try {
    const payload = activeDraftTitle.value
      ? { text: draftResult.value, title: activeDraftTitle.value }
      : { text: draftResult.value };
    const wrote = await invoke<boolean>("export_draft_docx", payload);
    if (wrote) {
      hasExported.value = true;
      toasts.addToast("Draft exported as Word document.", "success");
    }
  } catch (error) {
    // Tauri rejects with the raw Err(String) payload, not an Error object, so
    // `instanceof Error` never matches and the specific Rust message is lost.
    const message = typeof error === "string" ? error : String(error);
    toasts.addToast(message, "error");
  }
}

async function openExportedDocx() {
  if (!hasExported.value || isOpeningWord.value) return;

  isOpeningWord.value = true;
  try {
    await invoke("open_exported_docx");
  } catch (error) {
    const message = typeof error === "string" ? error : String(error);
    toasts.addToast(message, "error");
  } finally {
    isOpeningWord.value = false;
  }
}
</script>

<template>
  <div class="space-y-6">
    <header class="flex items-center justify-between">
      <div>
        <h1 class="h1">Document Draft</h1>
        <p class="body-muted">Generate drafts from your local templates.</p>
      </div>
    </header>

    <div class="grid gap-6 lg:grid-cols-[2fr,3fr]">
      <aside class="card">
        <h2 class="caption-uppercase">Template Library</h2>
        <div class="mt-3 space-y-2">
          <button
            v-for="template in templates"
            :key="template.id"
            class="w-full rounded-md px-3 py-2 text-left text-sm transition"
            :class="[
              selectedTemplate === template.id
                ? 'bg-[var(--primary-200)] border border-[var(--accent-500)]'
                : 'border border-transparent hover:bg-[var(--primary-100)]',
            ]"
            :disabled="isGenerating"
            @click="selectTemplate(template.id)"
          >
            {{ template.name }}
          </button>
        </div>
        <p v-if="folderNotice" class="mt-3 text-xs text-[var(--primary-500)]">{{ folderNotice }}</p>

        <h2 v-if="draftHistory.length" class="caption-uppercase mt-6">Recent Drafts</h2>
        <ul v-if="draftHistory.length" class="mt-3 space-y-2">
          <li v-for="job in draftHistory" :key="job.id">
            <button
              type="button"
              data-testid="draft-history-item"
              class="w-full rounded-md border border-transparent px-3 py-2 text-left text-sm transition hover:bg-[var(--primary-100)]"
              :disabled="job.status !== 'completed'"
              @click="openDraft(job)"
            >
              <span class="block font-medium text-[var(--primary-800)]">{{ draftTitle(job) }}</span>
              <span class="text-xs text-[var(--primary-500)]">
                {{ new Date(job.created_at).toLocaleString() }}{{ job.status === "completed" ? "" : ` · ${job.status}` }}
              </span>
            </button>
          </li>
        </ul>
      </aside>

      <section class="card space-y-4">
        <h2 class="caption-uppercase">Template: {{ activeTemplateName }}</h2>
        <form ref="draftForm" class="grid gap-4 md:grid-cols-2" @submit.prevent="generateDraft">
          <label v-for="field in activeFields" :key="field.key" class="space-y-1 text-sm">
            <span class="font-medium text-[var(--primary-700)]">{{ field.label }}</span>
            <input
              v-model="formState[field.key]"
              :type="field.type ?? 'text'"
              :aria-invalid="!!errors[field.key]"
              :aria-describedby="errors[field.key] ? `draft-error-${field.key}` : undefined"
              class="input"
              :placeholder="field.placeholder"
              @blur="validateField(field.key, field.label)"
            />
            <p v-if="errors[field.key]" :id="`draft-error-${field.key}`" class="text-xs text-[var(--error)]">{{ errors[field.key] }}</p>
          </label>
        </form>

        <div class="space-y-2">
          <span class="text-sm font-medium text-[var(--primary-700)]">Additional Terms</span>
          <textarea
            v-model="formState.terms"
            class="input h-32 resize-none"
            placeholder="Enter additional clauses or notes"
          />
          <p v-if="modeKnown" class="text-xs text-[var(--primary-500)]">{{ confidentialityNotice }}</p>
        </div>

        <div class="flex flex-wrap gap-3 pt-2">
          <button class="btn-primary" :disabled="isGenerating" @click="generateDraft">
            <span v-if="!isGenerating">Generate Draft</span>
            <span v-else class="flex items-center gap-2"><BreathMark />Preparing…</span>
          </button>
          <button class="btn-secondary" @click="exportDraft()">Export to Word</button>
          <button
            v-if="hasExported"
            type="button"
            data-testid="open-in-word"
            class="btn-secondary"
            :disabled="isOpeningWord"
            @click="openExportedDocx()"
          >
            Open in Word
          </button>
        </div>

        <p v-if="isGenerating && elapsedMs >= 60_000" role="status" class="body-muted">
          Still working, about {{ Math.floor(elapsedMs / 60_000) }} min so far.
        </p>

        <div v-if="draftWarnings.length" class="rounded-md border border-[color:color-mix(in_srgb,var(--warning)_30%,transparent)] bg-[color:color-mix(in_srgb,var(--warning)_5%,transparent)] p-3 text-sm text-[var(--warning)]">
          <p class="font-medium">Warnings:</p>
          <ul class="mt-1 list-inside list-disc">
            <li v-for="(w, i) in draftWarnings" :key="i">{{ w }}</li>
          </ul>
        </div>

        <div v-if="draftResult" class="space-y-2">
          <h3 class="caption-uppercase">Generated Draft</h3>
          <pre class="whitespace-pre-wrap rounded-md border border-[var(--primary-200)] bg-[var(--primary-50)] p-4 text-sm leading-relaxed">{{ draftResult }}</pre>
        </div>
      </section>
    </div>
  </div>
</template>

