<script setup lang="ts">
import { shallowRef, computed, watch, ref, nextTick, onBeforeUnmount } from "vue";

const props = defineProps<{
  open: boolean;
  commands: { id: string; label: string; shortcut?: string; action: () => void }[];
}>();

const emit = defineEmits<{
  (e: "close"): void;
}>();

const query = shallowRef("");
const highlightedIndex = shallowRef(0);
const inputRef = ref<HTMLInputElement | null>(null);

const filteredCommands = computed(() => {
  const q = query.value.toLowerCase().trim();
  if (!q) return props.commands;
  return props.commands.filter((cmd) => cmd.label.toLowerCase().includes(q));
});

watch(query, () => {
  highlightedIndex.value = 0;
});

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) nextTick(() => inputRef.value?.focus());
  },
);

function resetState() {
  query.value = "";
  highlightedIndex.value = 0;
}

function closePalette() {
  resetState();
  emit("close");
}

function onKeydown(event: KeyboardEvent) {
  if (!props.open) return;
  if (event.key === "Escape") {
    event.preventDefault();
    closePalette();
  } else if (event.key === "ArrowDown") {
    event.preventDefault();
    if (filteredCommands.value.length === 0) return;
    highlightedIndex.value = (highlightedIndex.value + 1) % filteredCommands.value.length;
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    if (filteredCommands.value.length === 0) return;
    highlightedIndex.value =
      (highlightedIndex.value - 1 + filteredCommands.value.length) % filteredCommands.value.length;
  } else if (event.key === "Enter") {
    event.preventDefault();
    const cmd = filteredCommands.value[highlightedIndex.value];
    if (cmd) {
      cmd.action();
      closePalette();
    }
  } else if (event.key === "Tab") {
    // The search input is the only focusable element in this dialog —
    // keep focus trapped there so Tab can't escape to the page behind it.
    event.preventDefault();
    inputRef.value?.focus();
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      window.addEventListener("keydown", onKeydown);
    } else {
      window.removeEventListener("keydown", onKeydown);
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown);
});
</script>

<template>
  <transition name="fade">
    <div
      v-if="props.open"
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
      class="fixed inset-0 z-[999] flex items-start justify-center bg-[color:color-mix(in_srgb,var(--foreground)_30%,transparent)] backdrop-blur-sm"
      @click.self="closePalette"
    >
      <div class="mt-24 w-full max-w-xl rounded-xl bg-[var(--card)] shadow-xl">
        <div class="border-b border-[var(--primary-200)] p-4">
          <label class="sr-only" for="palette-search">Search shortcuts</label>
          <input
            id="palette-search"
            ref="inputRef"
            v-model="query"
            class="input"
            type="text"
            placeholder="Search shortcuts or jump to a workspace area..."
            role="combobox"
            aria-autocomplete="list"
            aria-controls="palette-results"
            :aria-activedescendant="filteredCommands[highlightedIndex]?.id ? `palette-opt-${filteredCommands[highlightedIndex].id}` : undefined"
          />
        </div>
        <ul id="palette-results" role="listbox" class="max-h-72 overflow-y-auto p-2">
          <li
            v-for="(command, index) in filteredCommands"
            :id="`palette-opt-${command.id}`"
            :key="command.id"
            role="option"
            :aria-selected="index === highlightedIndex"
            class="flex items-center justify-between rounded-md px-3 py-2 text-sm transition"
            :class="index === highlightedIndex ? 'bg-[var(--primary-200)]' : ''"
            @mouseenter="highlightedIndex = index"
            @click="() => { command.action(); closePalette(); }"
          >
            <span>{{ command.label }}</span>
            <span v-if="command.shortcut" class="text-xs text-[var(--primary-500)]">{{ command.shortcut }}</span>
          </li>
          <li v-if="filteredCommands.length === 0" class="px-3 py-4 text-sm text-[var(--primary-500)]">
            No matches. Try a different query.
          </li>
        </ul>
      </div>
    </div>
  </transition>
</template>

<style scoped>
.fade-enter-active,
.fade-leave-active {
  transition: opacity 150ms ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
