// ABOUTME: Shared model inventory composable for all views that need model selection.
// ABOUTME: Loads real models, recommended manifest, and advisories from /models with live refresh support.
import { computed, getCurrentScope, onScopeDispose, ref, watch } from "vue";
import { listModels, type ModelsResponse } from "../api/sidecar";
import type { ModelAdvisory } from "../api/models/modelAdvisory";
import type { ModelAdvisoryKind } from "../api/models/modelAdvisoryKind";
import type { RecommendedModelInfo } from "../api/models/recommendedModelInfo";
import { backendMode } from "./backendMode";

export type { ModelAdvisory, ModelAdvisoryKind, RecommendedModelInfo };

export type ModelOption = {
  id: string;
  label: string;
  provider: string;
  available: boolean;
};

type ModelsListPayload = ModelsResponse & {
  recommended?: RecommendedModelInfo[] | null;
  advisory?: ModelAdvisory | null;
};

export type FocusRefreshOptions = {
  /** Minimum delay between automatic focus refreshes to avoid duplicate calls. */
  minIntervalMs?: number;
  /** Predicate controlling whether focus events should trigger a refresh. */
  enabled?: () => boolean;
  /** Optional window target override (primarily for tests). */
  targetWindow?: Pick<Window, "addEventListener" | "removeEventListener">;
  /** Optional document target override (primarily for tests). */
  targetDocument?: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState">;
};

// Used until /models responds, and as a fallback if the sidecar is unreachable
// in ollama mode only: offering a local model in byok or premium would be false.
const FALLBACK_MODELS: ModelOption[] = [
  { id: "elefant-local", label: "Ollama · Elefant Legal Blend", provider: "Local", available: true },
];

const DEFAULT_FOCUS_REFRESH_INTERVAL_MS = 1500;

const models = ref<ModelOption[]>([...FALLBACK_MODELS]);
const recommendedModels = ref<RecommendedModelInfo[]>([]);
const modelAdvisory = ref<ModelAdvisory | null>(null);
const loaded = ref(false);
const loading = ref(false);
// Bumped by invalidateModels, so a load that started before it can't land.
let listGeneration = 0;

/** Forgets the list, e.g. after a mode switch: the other mode's models must not be offered. */
export function invalidateModels() {
  listGeneration++;
  models.value = [];
  recommendedModels.value = [];
  modelAdvisory.value = null;
  loaded.value = false;
  loading.value = false;
}

// A switch between two known modes invalidates; the first read (null -> mode) doesn't.
watch(
  backendMode,
  (now, before) => {
    if (before !== null && now !== null && now !== before) invalidateModels();
  },
  { flush: "sync" },
);

async function loadModelsInternal(force = false) {
  if (loading.value || (loaded.value && !force)) return;
  const generation = listGeneration;
  loading.value = true;
  try {
    const response = (await listModels()) as ModelsListPayload;
    if (generation !== listGeneration) return;
    if (response.models.length) {
      models.value = response.models.map((m) => ({
        id: m.id,
        label: m.name,
        provider: m.provider,
        available: true,
      }));
    } else {
      models.value = [];
    }
    recommendedModels.value = response.recommended ?? [];
    modelAdvisory.value = response.advisory ?? null;
    loaded.value = true;
  } catch (error) {
    console.error("Failed to load models from sidecar:", error);
    if (generation !== listGeneration) return;
    // Left unloaded either way, so the next load retries.
    models.value = backendMode.value === "ollama" ? [...FALLBACK_MODELS] : [];
    recommendedModels.value = [];
    modelAdvisory.value = null;
  } finally {
    if (generation === listGeneration) loading.value = false;
  }
}

/** Forces a live re-fetch of installed models and advisory status from the sidecar. */
export async function refreshModels() {
  return loadModelsInternal(true);
}

/**
 * Registers window-focus and document-visibility listeners that refresh Ollama models
 * when the user returns to Rumble (for example, after running `ollama pull` in a terminal).
 * Returns a cleanup callback that detaches all listeners.
 */
export function enableWindowFocusModelRefresh(options: FocusRefreshOptions = {}): () => void {
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_FOCUS_REFRESH_INTERVAL_MS;
  const isEnabled = options.enabled ?? (() => backendMode.value !== "byok");
  const win = options.targetWindow ?? (typeof window !== "undefined" ? window : undefined);
  const doc = options.targetDocument ?? (typeof document !== "undefined" ? document : undefined);

  let lastRefreshAt = -Infinity;

  function triggerRefresh() {
    if (!isEnabled()) return;
    const now = Date.now();
    if (now - lastRefreshAt < minIntervalMs) return;
    lastRefreshAt = now;
    void refreshModels();
  }

  function onVisibilityChange() {
    if (doc && doc.visibilityState === "visible") {
      triggerRefresh();
    }
  }

  win?.addEventListener("focus", triggerRefresh);
  doc?.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    win?.removeEventListener("focus", triggerRefresh);
    doc?.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

/** Vue composable wrapper around enableWindowFocusModelRefresh that cleans up on scope dispose. */
export function useModelFocusRefresh(options: FocusRefreshOptions = {}): () => void {
  const stop = enableWindowFocusModelRefresh(options);
  if (getCurrentScope()) {
    onScopeDispose(stop);
  }
  return stop;
}

export function useModels() {
  const availableModels = computed(() => models.value.filter((m) => m.available));

  return {
    models,
    availableModels,
    recommendedModels,
    modelAdvisory,
    loadModels: loadModelsInternal,
    refreshModels,
    enableFocusRefresh: useModelFocusRefresh,
    loading,
    loaded,
  };
}
