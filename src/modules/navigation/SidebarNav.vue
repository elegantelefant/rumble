<script setup lang="ts">
import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch } from "vue";
import ElefantMark from "../../components/ElefantMark.vue";
import { FileText, Edit3, BookOpen, Globe, Settings, ArrowUp, ArrowDown } from "lucide-vue-next";
import { currentUser } from "../../composables/user";
import { backendMode, CONFIDENTIALITY, confidentialityOf, loadBackendMode } from "../../composables/backendMode";

// Hidden until the mode is known rather than showing the unknown-state text
// while it's still loading.
const modeKnown = computed(() => backendMode.value !== null);
const confidentialityNotice = computed(() => CONFIDENTIALITY[confidentialityOf(backendMode.value)].notice);
onMounted(loadBackendMode);

const props = defineProps<{
  open: boolean;
  activePath: string;
}>();

const emit = defineEmits<{
  (e: "navigate", path: string): void;
  (e: "close"): void;
  (e: "help"): void;
}>();

const desktopQuery = window.matchMedia("(min-width: 768px)");
const isDesktop = ref(desktopQuery.matches);
const drawer = ref<HTMLElement | null>(null);
const hidden = computed(() => !isDesktop.value && !props.open);
let returnFocus: HTMLElement | null = null;
function resizeDrawer(event: MediaQueryListEvent) {
  isDesktop.value = event.matches;
}
function closeOnEscape(event: KeyboardEvent) {
  if (event.key === "Escape" && props.open && !isDesktop.value) {
    event.preventDefault();
    emit("close");
  }
}
watch(() => props.open, async (open) => {
  if (isDesktop.value) return;
  if (open) {
    returnFocus = document.activeElement as HTMLElement | null;
    await nextTick();
    drawer.value?.querySelector<HTMLButtonElement>("button")?.focus();
  } else {
    returnFocus?.focus();
  }
});
onMounted(() => {
  desktopQuery.addEventListener("change", resizeDrawer);
  window.addEventListener("keydown", closeOnEscape);
});
onBeforeUnmount(() => {
  desktopQuery.removeEventListener("change", resizeDrawer);
  window.removeEventListener("keydown", closeOnEscape);
});

type ToolDefinition = {
  label: string;
  icon: typeof FileText;
  path: string;
  disabled?: boolean;
  sublabel?: string;
  premium?: boolean;
};

const reorderableToolDefinitions: ToolDefinition[] = [
  { label: "Document Review", icon: FileText, path: "/review" },
  { label: "Research", icon: BookOpen, path: "/research" },
  { label: "Document Draft", icon: Edit3, path: "/draft" },
  { label: "Translation", icon: Globe, path: "/translation" },
];

const fixedToolDefinitions: ToolDefinition[] = [
  { label: "Settings", icon: Settings, path: "/settings" },
];

const userInfo = currentUser;

const reorderableTools = ref<ToolDefinition[]>([...reorderableToolDefinitions]);

const hasMultipleTools = computed(() => reorderableTools.value.length > 1);

function moveTool(index: number, direction: -1 | 1) {
  const nextIndex = index + direction;
  if (nextIndex < 0 || nextIndex >= reorderableTools.value.length) return;
  const updated = [...reorderableTools.value];
  const [moved] = updated.splice(index, 1);
  updated.splice(nextIndex, 0, moved);
  reorderableTools.value = updated;
}

const isActive = (path: string) => props.activePath === path;

function handleItemClick(path: string, disabled?: boolean) {
  if (disabled) return;
  emit("navigate", path);
}
</script>

<template>
  <aside
    ref="drawer"
    :inert="hidden"
    :aria-hidden="hidden ? 'true' : undefined"
    aria-label="Main navigation"
    class="sidebar fixed inset-y-0 left-0 z-40 flex w-72 flex-col border-r border-[var(--sidebar-border)] bg-[var(--sidebar)] text-[var(--sidebar-foreground)] transition md:static md:translate-x-0"
    :class="[props.open ? 'translate-x-0' : '-translate-x-full md:translate-x-0']"
  >
    <div class="flex items-center justify-between px-4 py-4 md:hidden">
      <span class="text-lg font-semibold">Elefant - Rumble</span>
      <button class="btn-secondary" @click="emit('close')">Close</button>
    </div>

    <div class="flex flex-1 flex-col px-5 pt-6 pb-4">
      <div class="mb-6 space-y-3">
        <div class="flex items-center gap-3">
          <ElefantMark role="img" aria-label="Elefant logo" aria-hidden="false" class="h-10 w-10 text-[var(--primary)]" />
          <div class="leading-tight">
            <div class="text-xl font-bold tracking-tight">Elefant - Rumble</div>
            <div class="text-xs uppercase tracking-[0.45em] text-[var(--primary-500)]">Workspace</div>
          </div>
        </div>
        <p v-if="modeKnown" class="text-xs font-medium uppercase text-[var(--muted-foreground)]">
          {{ confidentialityNotice }}
        </p>
      </div>

      <nav class="space-y-2" aria-label="Primary tools">
        <h2 class="sr-only">Workspace tools</h2>
        <div
          v-for="(tool, index) in reorderableTools"
          :key="tool.path"
          class="group relative flex items-center rounded-md transition hover:bg-[var(--sidebar-accent)] hover:text-[var(--sidebar-accent-foreground)]"
          :class="isActive(tool.path) ? 'bg-[var(--sidebar-accent)] text-[var(--sidebar-accent-foreground)]' : ''"
        >
          <button
            type="button"
            class="flex flex-1 items-center justify-between rounded-l-md px-3 py-2 text-left"
            :aria-disabled="tool.disabled ? 'true' : 'false'"
            :class="[
              tool.disabled
                ? 'cursor-not-allowed opacity-50'
                : '',
            ]"
            @click="handleItemClick(tool.path, tool.disabled)"
          >
            <div class="flex items-center gap-3">
              <component
                :is="tool.icon"
                class="h-4 w-4"
                :class="tool.disabled ? 'opacity-60' : ''"
              />
              <div>
                <div class="text-sm font-semibold">{{ tool.label }}</div>
                <div v-if="tool.sublabel" class="text-xs opacity-80">
                  {{ tool.sublabel }}
                </div>
              </div>
            </div>
            <span v-if="tool.premium" class="text-[var(--warning)]">★</span>
          </button>
          <div
            v-if="hasMultipleTools"
            class="flex h-full w-10 flex-col items-center justify-center gap-1 border-l border-[color:color-mix(in_srgb,currentColor_20%,transparent)] opacity-0 transition group-hover:opacity-100"
          >
            <button
              type="button"
              class="rounded p-1 opacity-80 transition hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-40"
              :disabled="index === 0"
              :aria-label="`Move ${tool.label} up`"
              @click.stop="moveTool(index, -1)"
            >
              <ArrowUp class="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              class="rounded p-1 opacity-80 transition hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-40"
              :disabled="index === reorderableTools.length - 1"
              :aria-label="`Move ${tool.label} down`"
              @click.stop="moveTool(index, 1)"
            >
              <ArrowDown class="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </nav>

      <div class="mt-6 space-y-2 border-t border-[var(--sidebar-border)] pt-4" aria-label="Administrative tools">
        <h2 class="sr-only">Administrative tools</h2>
        <button
          type="button"
          v-for="tool in fixedToolDefinitions"
          :key="tool.path"
          class="group flex w-full items-center justify-between rounded-md px-3 py-2 text-left transition"
          :aria-disabled="tool.disabled ? 'true' : 'false'"
          :class="[
            tool.disabled
              ? 'cursor-not-allowed opacity-50'
              : isActive(tool.path)
                ? 'bg-[var(--sidebar-accent)] text-[var(--sidebar-accent-foreground)]'
                : 'hover:bg-[var(--sidebar-accent)] hover:text-[var(--sidebar-accent-foreground)]',
          ]"
          @click="handleItemClick(tool.path, tool.disabled)"
        >
          <div class="flex items-center gap-3">
            <component
              :is="tool.icon"
              class="h-4 w-4"
              :class="tool.disabled ? 'opacity-60' : ''"
            />
            <div>
              <div class="text-sm font-semibold">{{ tool.label }}</div>
              <div v-if="tool.sublabel" class="text-xs opacity-80">
                {{ tool.sublabel }}
              </div>
            </div>
          </div>
        </button>
      </div>
    </div>

    <div class="space-y-3 px-5 pb-6 pt-4 text-sm text-[var(--muted-foreground)]">
      <button
        type="button"
        class="btn-secondary w-full text-left"
        @click="emit('help')"
      >
        Help
      </button>
      <div
        v-if="userInfo.name"
        class="rounded-lg border border-[var(--sidebar-border)] bg-[var(--card)] px-3 py-4"
      >
        <div class="text-xs uppercase text-[var(--primary-500)]">Session</div>
        <div class="mt-1 text-sm font-semibold text-[var(--sidebar-foreground)]">{{ userInfo.name }}</div>
        <div v-if="userInfo.team" class="text-xs text-[var(--muted-foreground)]">Team · {{ userInfo.team }}</div>
      </div>
      <div class="text-xs text-[var(--primary-500)]">
        {{ userInfo.version }}
      </div>
    </div>
  </aside>
</template>
