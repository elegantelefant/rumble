<script setup lang="ts">
// ABOUTME: Calm, dismissible banner for Ollama model drift or embedding-only advisories.
// ABOUTME: Offers one-click copy of the recommended pull command and live model refresh.
import { computed, onBeforeUnmount, ref } from "vue";
import { AlertTriangle, Check, Copy, RefreshCw, X } from "lucide-vue-next";
import { useModels, type ModelAdvisory } from "../composables/models";
import BreathMark from "./BreathMark.vue";

const DEFAULT_PULL_COMMAND = "ollama pull qwen3:8b";
const COPIED_RESET_MS = 2000;

const props = defineProps<{
  advisory?: ModelAdvisory | null;
  loading?: boolean;
}>();

const emit = defineEmits<{
  (e: "refresh"): void;
  (e: "dismiss"): void;
  (e: "copy", command: string): void;
}>();

const { modelAdvisory: storeAdvisory, loading: storeLoading, refreshModels: storeRefreshModels } = useModels();

const activeAdvisory = computed<ModelAdvisory | null>(() =>
  props.advisory !== undefined ? props.advisory : storeAdvisory.value,
);

const isLoading = computed(() => (props.loading !== undefined ? props.loading : storeLoading.value));

const advisoryKey = computed(() => {
  const current = activeAdvisory.value;
  if (!current || current.kind === "none") return "";
  return `${current.kind}:${current.pull_command}`;
});

const dismissedKey = ref<string | null>(null);
const copied = ref(false);
const copyError = ref(false);
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

const isVisible = computed(() => {
  const current = activeAdvisory.value;
  if (!current || current.kind === "none") return false;
  return dismissedKey.value !== advisoryKey.value;
});

const heading = computed(() =>
  activeAdvisory.value?.kind === "embedding_only"
    ? "Chat model needed in Ollama"
    : "Recommended Ollama model available",
);

const message = computed(() => {
  const current = activeAdvisory.value;
  if (!current) return "";
  if (current.message) return current.message;
  return current.kind === "embedding_only"
    ? "Only embedding models are installed in Ollama. Pull a chat model to run legal review and drafting."
    : "Your installed Ollama models differ from the current recommended list. Pull qwen3:8b for stronger legal reasoning.";
});

const pullCommand = computed(() => activeAdvisory.value?.pull_command || DEFAULT_PULL_COMMAND);

function clearCopiedTimer() {
  if (copiedTimer !== null) {
    clearTimeout(copiedTimer);
    copiedTimer = null;
  }
}

async function copyPullCommand() {
  copyError.value = false;
  try {
    if (!navigator.clipboard?.writeText) {
      throw new Error("Clipboard API unavailable");
    }
    await navigator.clipboard.writeText(pullCommand.value);
    copied.value = true;
    emit("copy", pullCommand.value);
    clearCopiedTimer();
    copiedTimer = setTimeout(() => {
      copied.value = false;
      copiedTimer = null;
    }, COPIED_RESET_MS);
  } catch {
    copied.value = false;
    copyError.value = true;
  }
}

async function handleRefresh() {
  emit("refresh");
  if (props.advisory === undefined) {
    await storeRefreshModels();
  }
}

function handleDismiss() {
  dismissedKey.value = advisoryKey.value;
  emit("dismiss");
}

onBeforeUnmount(clearCopiedTimer);
</script>

<template>
  <aside
    v-if="isVisible"
    role="status"
    aria-live="polite"
    data-testid="model-drift-banner"
    class="rounded-xl border border-[color-mix(in_srgb,var(--warning)_40%,var(--border))] bg-[color-mix(in_srgb,var(--warning)_8%,var(--card))] px-4 py-3 text-sm text-[var(--foreground)]"
  >
    <div class="flex items-start justify-between gap-3">
      <div class="flex min-w-0 items-start gap-3">
        <AlertTriangle
          class="mt-0.5 h-4 w-4 shrink-0 text-[var(--warning)]"
          aria-hidden="true"
        />
        <div class="min-w-0 space-y-2">
          <div class="space-y-0.5">
            <p class="font-medium text-[var(--foreground)]">{{ heading }}</p>
            <p class="text-xs text-[var(--primary-700)]">{{ message }}</p>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <code
              data-testid="model-drift-command"
              class="rounded-md border border-[var(--border)] bg-[var(--background)] px-2.5 py-1 font-mono text-xs text-[var(--foreground)]"
            >
              {{ pullCommand }}
            </code>

            <button
              type="button"
              data-testid="model-drift-copy"
              class="inline-flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--card)] px-2.5 py-1 text-xs font-medium text-[var(--foreground)] transition hover:bg-[var(--muted)]"
              @click="copyPullCommand"
            >
              <Check v-if="copied" class="h-3.5 w-3.5 text-[var(--success)]" aria-hidden="true" />
              <Copy v-else class="h-3.5 w-3.5 text-[var(--primary-600)]" aria-hidden="true" />
              <span>{{ copied ? "Copied" : "Copy command" }}</span>
            </button>

            <button
              type="button"
              data-testid="model-drift-refresh"
              :disabled="isLoading"
              class="inline-flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--card)] px-2.5 py-1 text-xs font-medium text-[var(--foreground)] transition hover:bg-[var(--muted)] disabled:cursor-not-allowed disabled:opacity-50"
              @click="handleRefresh"
            >
              <BreathMark v-if="isLoading" />
              <RefreshCw
                v-else
                class="h-3.5 w-3.5 text-[var(--primary-600)]"
                aria-hidden="true"
              />
              <span>{{ isLoading ? "Refreshing..." : "Refresh models" }}</span>
            </button>
          </div>

          <p v-if="copyError" class="text-xs text-[var(--warning)]">
            Could not access clipboard. Copy and run the command above in your terminal.
          </p>
        </div>
      </div>

      <button
        type="button"
        data-testid="model-drift-dismiss"
        aria-label="Dismiss model notice"
        class="shrink-0 rounded-md p-1 text-[var(--primary-600)] transition hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
        @click="handleDismiss"
      >
        <X class="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  </aside>
</template>
