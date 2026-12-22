<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref } from "vue";
import { RouterView, useRouter, useRoute } from "vue-router";
import SidebarNav from "../modules/navigation/SidebarNav.vue";
import TopBar from "../modules/navigation/TopBar.vue";
import HelpDialog from "../components/HelpDialog.vue";
import CommandPalette from "../components/CommandPalette.vue";
import { currentUser } from "../composables/user";
import { getVersion } from "@tauri-apps/api/app";

const sidebarOpen = ref(false);
const paletteOpen = ref(false);
const helpOpen = ref(false);

const router = useRouter();
const route = useRoute();

function openHelp() {
  sidebarOpen.value = false;
  paletteOpen.value = false;
  helpOpen.value = true;
}

const paletteCommands = [
  { id: "help", label: "Help", action: openHelp },
  {
    id: "review",
    label: "Go to Document Review",
    action: () => router.push("/review"),
  },
  {
    id: "upload",
    label: "Upload documents",
    action: () => router.push("/review"),
  },
  {
    id: "draft",
    label: "Start a new draft",
    action: () => router.push("/draft"),
  },
  {
    id: "research",
    label: "Go to Research",
    action: () => router.push("/research"),
  },
  {
    id: "translation",
    label: "Go to Translation",
    action: () => router.push("/translation"),
  },
  {
    id: "settings",
    label: "Go to Settings",
    action: () => router.push("/settings"),
  },
];

function handleNavigate(path: string) {
  sidebarOpen.value = false;
  router.push(path);
}

function toggleSidebar() {
  sidebarOpen.value = !sidebarOpen.value;
}

function openPalette() {
  paletteOpen.value = true;
}

function handleKeydown(event: KeyboardEvent) {
  const key = event.key.toLowerCase();
  if ((event.metaKey || event.ctrlKey) && key === "`") {
    event.preventDefault();
    toggleSidebar();
  }
  if ((event.metaKey || event.ctrlKey) && key === "k") {
    event.preventDefault();
    paletteOpen.value = !paletteOpen.value;
  }
}

onMounted(async () => {
  window.addEventListener("keydown", handleKeydown);
  try {
    const version = await getVersion();
    currentUser.value.version = `Rumble v${version}`;
  } catch (error) {
    console.error("Failed to read app version:", error);
  }
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", handleKeydown);
});
</script>

<template>
  <div class="flex min-h-screen bg-[var(--primary-100)] text-[var(--gray-950)]">
    <SidebarNav
      :open="sidebarOpen"
      :active-path="route.path"
      @help="openHelp"
      @navigate="handleNavigate"
      @close="sidebarOpen = false"
    />

    <div class="flex flex-1 flex-col">
      <TopBar @toggle-sidebar="toggleSidebar" @toggle-palette="openPalette" />

      <main class="flex-1 overflow-auto bg-[var(--primary-100)] p-6">
        <RouterView v-slot="{ Component }">
          <KeepAlive include="DocumentReviewView,DocumentDraftView,ResearchView,TranslationView">
            <component :is="Component" />
          </KeepAlive>
        </RouterView>
      </main>
    </div>

    <div
      class="fixed inset-0 z-30 bg-[color:color-mix(in_srgb,var(--foreground)_40%,transparent)] transition-opacity md:hidden"
      v-if="sidebarOpen"
      @click="sidebarOpen = false"
      aria-hidden="true"
    />

    <HelpDialog v-if="helpOpen" :version="currentUser.version" @close="helpOpen = false" />
    <CommandPalette :open="paletteOpen" :commands="paletteCommands" @close="paletteOpen = false" />
  </div>
</template>

