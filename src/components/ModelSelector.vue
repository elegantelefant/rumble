<script setup lang="ts">
// ABOUTME: Reusable model dropdown with live refresh button for Review, Draft, Research, and Translation views.
// ABOUTME: Reads from the shared useModels inventory by default or accepts explicit models as a controlled prop.
import { computed, onMounted, useId, watch } from "vue";
import { RefreshCw } from "lucide-vue-next";
import { useModelFocusRefresh, useModels, type ModelOption } from "../composables/models";
import BreathMark from "./BreathMark.vue";

const props = withDefaults(
  defineProps<{
    modelValue: string;
    models?: ModelOption[];
    loading?: boolean;
    label?: string;
    hideLabel?: boolean;
    id?: string;
    disabled?: boolean;
    placeholder?: string;
    autoLoad?: boolean;
    refreshOnFocus?: boolean;
  }>(),
  {
    models: undefined,
    loading: undefined,
    label: "Model",
    hideLabel: false,
    id: undefined,
    disabled: false,
    placeholder: "No models available",
    autoLoad: true,
    refreshOnFocus: false,
  },
);

const emit = defineEmits<{
  (e: "update:modelValue", value: string): void;
  (e: "refresh"): void;
}>();

const { availableModels, loading: storeLoading, loadModels, refreshModels } = useModels();

const generatedId = useId();
const selectId = computed(() => props.id ?? `model-selector-${generatedId}`);

const effectiveModels = computed<ModelOption[]>(() =>
  props.models !== undefined ? props.models.filter((m) => m.available) : availableModels.value,
);

const isLoading = computed(() => (props.loading !== undefined ? props.loading : storeLoading.value));

watch(
  effectiveModels,
  (list) => {
    if (!list.length) return;
    if (!props.modelValue || !list.some((m) => m.id === props.modelValue)) {
      emit("update:modelValue", list[0].id);
    }
  },
  { immediate: true },
);

if (props.refreshOnFocus) {
  useModelFocusRefresh();
}

onMounted(() => {
  if (props.autoLoad && props.models === undefined) {
    void loadModels();
  }
});

function onChange(event: Event) {
  const target = event.target as HTMLSelectElement;
  emit("update:modelValue", target.value);
}

async function handleRefresh() {
  emit("refresh");
  if (props.models === undefined) {
    await refreshModels();
  }
}
</script>

<template>
  <div class="inline-flex items-center gap-2" data-testid="model-selector">
    <label
      :for="selectId"
      :class="hideLabel ? 'sr-only' : 'text-xs font-medium text-[var(--primary-600)]'"
    >
      {{ label }}
    </label>

    <select
      :id="selectId"
      :value="modelValue"
      :disabled="disabled || effectiveModels.length === 0"
      data-testid="model-selector-select"
      class="rounded-md border border-[var(--input)] bg-[var(--card)] px-2.5 py-1.5 text-sm text-[var(--foreground)] shadow-sm transition focus:border-[var(--ring)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
      @change="onChange"
    >
      <option v-if="effectiveModels.length === 0" value="" disabled>
        {{ isLoading ? "Loading models..." : placeholder }}
      </option>
      <option v-for="item in effectiveModels" :key="item.id" :value="item.id">
        {{ item.label }}
      </option>
    </select>

    <button
      type="button"
      data-testid="model-selector-refresh"
      aria-label="Refresh models"
      title="Refresh models"
      :disabled="disabled || isLoading"
      class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--card)] text-[var(--primary-600)] shadow-sm transition hover:bg-[var(--muted)] hover:text-[var(--foreground)] disabled:cursor-not-allowed disabled:opacity-50"
      @click="handleRefresh"
    >
      <BreathMark v-if="isLoading" />
      <RefreshCw
        v-else
        class="h-4 w-4"
        aria-hidden="true"
      />
    </button>
  </div>
</template>
