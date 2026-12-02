<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { Channel, Resource, invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useToast } from "../composables/toast";
import { generateId } from "../utils/ids";
import {
  backendMode,
  CONFIDENTIALITY,
  loadBackendMode,
  MODE_TO_STATE,
  setBackendMode,
  STORAGE_NOTICES,
  type BackendMode,
} from "../composables/backendMode";

const toast = useToast();
const openingLogs = ref(false);

// Keep the host's update resource between the two explicit user actions.
type OfferedUpdate = { rid: number; version: string };
const offeredUpdate = ref<OfferedUpdate | null>(null);
const updating = ref(false);
const updateStatus = ref("");

onUnmounted(() => {
  if (offeredUpdate.value) {
    void new Resource(offeredUpdate.value.rid).close().catch(() => {});
  }
});

async function checkOrInstallUpdate() {
  if (updating.value) return;
  updating.value = true;
  try {
    if (offeredUpdate.value) {
      await invoke("plugin:updater|download_and_install", {
        rid: offeredUpdate.value.rid,
        onEvent: new Channel(),
      });
      updateStatus.value = "Update installed. Restart Rumble to use the new version.";
      await new Resource(offeredUpdate.value.rid).close().catch(() => {});
      offeredUpdate.value = null;
    } else {
      offeredUpdate.value = await invoke<OfferedUpdate | null>("plugin:updater|check");
      updateStatus.value = offeredUpdate.value
        ? `Version ${offeredUpdate.value.version} is available.`
        : "You're up to date.";
    }
  } catch (error) {
    updateStatus.value = `Could not update Rumble: ${String(error)}`;
    toast.addToast(updateStatus.value, "error");
  } finally {
    updating.value = false;
  }
}

async function openLogsFolder() {
  openingLogs.value = true;
  try {
    await invoke("open_logs_folder");
  } catch (error) {
    toast.addToast(`Could not open logs folder: ${String(error)}`, "error");
  } finally {
    openingLogs.value = false;
  }
}

const tabs = [
  { id: "providers", label: "Providers & API keys" },
  { id: "storage", label: "Templates & workspace storage" },
  // Nothing reads the layout preferences yet, so packaged builds don't offer them.
  ...(import.meta.env.DEV ? [{ id: "appearance", label: "Appearance" }] : []),
];

const activeTab = ref("providers");

type ProviderOption = {
  id: string;
  label: string;
  description: string;
  requiresKey: boolean;
  supportsLocalConfig?: boolean;
};

type SecretRecord = {
  id: string;
  provider: string;
  label: string;
  addedAt: string;
  scope: "drafting" | "research" | "global";
  notes: string;
};

const providerOptions: ProviderOption[] = [
  {
    id: "elefant-local",
    label: "Ollama · Elefant Legal Blend",
    description: "Runs locally via Ollama. Configure host and model name.",
    requiresKey: false,
    supportsLocalConfig: true,
  },
  {
    id: "openai",
    label: "OpenAI",
    description: "Hosted GPT models. Requests leave the device.",
    requiresKey: true,
  },
  {
    id: "anthropic",
    label: "Anthropic",
    description: "Claude family models for research and drafting.",
    requiresKey: true,
  },
];

const secrets = ref<SecretRecord[]>([]);

// v1 ships Ollama-only: BYOK is selectable in dev builds, shown unavailable in
// packaged ones. Flip this to offer BYOK in the packaged app.
const BYOK_SELECTABLE = import.meta.env.DEV;
const UPDATES_PUBLISHED = import.meta.env.VITE_UPDATES_PUBLISHED === "true";
const UNAVAILABLE = "Not available in this version.";
// Premium waits on its cloud endpoint (#60); until then one quiet line and a link, never a selectable mode.
const PREMIUM_LATER = "Coming later with the Business and Enterprise plans.";
const PRICING_URL = "https://elefant.legal/pricing";

type ModeOption = {
  id: BackendMode;
  label: string;
  description: string;
  available: boolean;
  unavailableNote?: string;
  link?: { label: string; url: string };
};

const modeOptions: ModeOption[] = [
  {
    id: "ollama",
    label: "Local (Ollama)",
    description: CONFIDENTIALITY[MODE_TO_STATE.ollama].message,
    available: true,
  },
  {
    id: "byok",
    label: "Your own key (OpenAI)",
    description: `${CONFIDENTIALITY[MODE_TO_STATE.byok].message} Uses the OpenAI key saved below.`,
    available: BYOK_SELECTABLE,
  },
  {
    id: "premium",
    label: "Elefant cloud",
    description: CONFIDENTIALITY[MODE_TO_STATE.premium].message,
    available: false,
    unavailableNote: PREMIUM_LATER,
    link: { label: "See plans", url: PRICING_URL },
  },
];

const switchingMode = ref(false);
// The radio group's own value, so a refused switch can put the selection back.
const selectedMode = ref<BackendMode | null>(backendMode.value);
watch(backendMode, (mode) => {
  selectedMode.value = mode;
});

async function chooseMode(mode: BackendMode) {
  // Unknown after a failed read: ask the host before treating this as a switch.
  if (backendMode.value === null) await loadBackendMode();
  if (mode === backendMode.value) {
    selectedMode.value = mode;
    return;
  }
  switchingMode.value = true;
  try {
    const changed = await setBackendMode(mode);
    const label = modeOptions.find((option) => option.id === mode)?.label ?? mode;
    if (changed) toast.addToast(`Switched to ${label}. The local AI service is restarting.`, "success");
  } catch (error) {
    toast.addToast(`Could not switch mode: ${error}`, "error");
    selectedMode.value = backendMode.value;
  } finally {
    switchingMode.value = false;
  }
}

async function openPlans(url: string) {
  try {
    await openUrl(url);
  } catch (error) {
    toast.addToast(`Could not open the link: ${typeof error === "string" ? error : String(error)}`, "error");
  }
}

onMounted(loadBackendMode);

onMounted(async () => {
  const stored: SecretRecord[] = [];
  for (const provider of providerOptions) {
    if (!provider.requiresKey) continue;
    try {
      const key = await invoke<string | null>("get_api_key", { provider: provider.id });
      if (key) {
        stored.push({
          id: generateId(),
          provider: provider.id,
          label: provider.label,
          addedAt: new Date().toISOString(),
          scope: "global",
          notes: "Loaded from system keychain",
        });
      }
    } catch (e) {
      console.error(`Failed to check keychain for ${provider.id}:`, e);
    }
  }
  if (stored.length > 0) {
    secrets.value = stored;
  }
});

const localConfig = reactive({
  host: "http://127.0.0.1",
  port: "11434",
  model: "elefant-legal-blend",
});

const newSecret = reactive({
  provider: "",
  label: "",
  key: "",
  scope: "global",
  notes: "",
});

const workspaceStorage = reactive({
  templatesPath: "~/Documents/LegalTemplates",
});

const workspacePath = ref("");

onMounted(async () => {
  try {
    workspacePath.value = await invoke<string>("data_dir");
  } catch (error) {
    toast.addToast(`Couldn't load workspace path: ${String(error)}`, "error");
  }
});

async function pickTemplatesFolder() {
  try {
    const path = await invoke<string | null>("pick_templates_folder");
    if (path !== null) workspaceStorage.templatesPath = path;
  } catch (error) {
    toast.addToast(String(error), "error");
  }
}

const appearanceSettings = reactive({
  navigationSidebar: "left",
  contextSidebar: "right",
  showChatSidebarByDefault: true,
});

const isSaving = ref(false);
// Save stays disabled until saved settings have loaded (or failed to), so an
// edit or a save can't race the load and write defaults over the saved file.
const isLoaded = ref(false);

async function addSecret() {
  if (!newSecret.provider) return;
  const provider = providerOptions.find((option) => option.id === newSecret.provider);
  if (provider?.requiresKey && !newSecret.key.trim()) {
    toast.addToast("Enter the provider key before saving.", "error");
    return;
  }
  let failure: string | null = null;
  if (provider?.requiresKey) {
    try {
      await invoke("store_api_key", { provider: newSecret.provider, key: newSecret.key });
    } catch (error) {
      failure = String(error);
      // The host can save the key and then fail to restart the local service;
      // the keychain, not the error, says whether the key is there.
      if ((await storedKey(newSecret.provider)) !== newSecret.key) {
        toast.addToast(`Failed to store API key: ${failure}`, "error");
        return;
      }
    }
  }
  secrets.value.unshift({
    id: generateId(),
    provider: newSecret.provider,
    label: newSecret.label || provider?.label || "Provider",
    addedAt: new Date().toISOString(),
    scope: newSecret.scope as SecretRecord["scope"],
    notes: newSecret.notes,
  });
  newSecret.provider = "";
  newSecret.label = "";
  newSecret.key = "";
  newSecret.scope = "global";
  newSecret.notes = "";
  if (failure) {
    toast.addToast(failure, "error");
  } else {
    toast.addToast("Secret saved locally. Remember: hosted providers process data off-device.", "success");
  }
}

/** The keychain's key for a provider; undefined when it can't be read. */
async function storedKey(provider: string): Promise<string | null | undefined> {
  try {
    return await invoke<string | null>("get_api_key", { provider });
  } catch {
    return undefined;
  }
}

async function removeSecret(id: string) {
  const secret = secrets.value.find((s) => s.id === id);
  if (secret) {
    try {
      await invoke("delete_api_key", { provider: secret.provider });
    } catch (e) {
      // Removed but the local service didn't restart: the keychain says so.
      if ((await storedKey(secret.provider)) === null) {
        toast.addToast(String(e), "error");
      } else {
        console.error("Failed to delete keychain entry:", e);
        toast.addToast("Could not remove credential from system keychain.", "error");
        return;
      }
    } finally {
      // Deleting the OpenAI key in BYOK mode drops the host back to local mode.
      await loadBackendMode();
    }
  }
  secrets.value = secrets.value.filter((s) => s.id !== id);
}

// The groups the host persists to settings.json. API keys are never among
// them: those go to the OS keychain via addSecret/removeSecret.
type SavedSettings = Record<string, unknown>;

function errorMessage(error: unknown): string {
  return typeof error === "string" ? error : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameShape(current: unknown, saved: unknown): boolean {
  return typeof saved === typeof current;
}

// Takes only keys the form already has, and only values shaped like the
// default, so a hand-edited or older file can't change a field's type.
function mergeSaved(target: Record<string, unknown>, saved: unknown) {
  if (!isRecord(saved)) return;
  for (const key of Object.keys(target)) {
    if (key in saved && sameShape(target[key], saved[key])) target[key] = saved[key];
  }
}

onMounted(async () => {
  try {
    const saved = await invoke<SavedSettings | null>("load_settings");
    if (isRecord(saved)) {
      mergeSaved(appearanceSettings, saved.appearance);
      mergeSaved(workspaceStorage, saved.workspace);
      mergeSaved(localConfig, saved.localConfig);
    }
  } catch (error) {
    toast.addToast(`Couldn't load saved settings: ${errorMessage(error)}`, "error");
  } finally {
    isLoaded.value = true;
  }
});

async function saveSettings() {
  if (!isLoaded.value) return;
  isSaving.value = true;
  try {
    const aside = await invoke<string | null>("save_settings", {
      settings: {
        appearance: { ...appearanceSettings },
        workspace: { ...workspaceStorage },
        localConfig: { ...localConfig },
      },
    });
    toast.addToast(
      aside
        ? `${STORAGE_NOTICES.savedToast} The unreadable settings file was kept as ${aside}.`
        : STORAGE_NOTICES.savedToast,
      "success",
    );
  } catch (error) {
    toast.addToast(`Couldn't save settings: ${errorMessage(error)}`, "error");
  } finally {
    isSaving.value = false;
  }
}

const isDeletingData = ref(false);

// The host shows the native confirmation; false means the user cancelled and nothing was deleted.
async function deleteAllLocalData() {
  isDeletingData.value = true;
  try {
    const deleted = await invoke<boolean>("delete_all_local_data");
    if (deleted) toast.addToast("All local chats and jobs were deleted.", "success");
  } catch (error) {
    toast.addToast(typeof error === "string" ? error : String(error), "error");
  } finally {
    isDeletingData.value = false;
  }
}

const selectedProviderDetails = computed(() =>
  newSecret.provider ? providerOptions.find((option) => option.id === newSecret.provider) ?? null : null,
);
</script>

<template>
  <div class="space-y-6">
    <header>
      <h1 class="h1">Settings</h1>
      <p class="body-muted">
        Manage provider credentials, local storage, and appearance. API keys are stored in your system keychain.
      </p>
    </header>

    <div class="card space-y-2">
      <p class="text-sm text-[var(--primary-600)]">{{ STORAGE_NOTICES.diagnosticLogs }}</p>
      <button class="btn-secondary" type="button" :disabled="openingLogs" @click="openLogsFolder">
        Open logs folder
      </button>
    </div>

    <section v-if="UPDATES_PUBLISHED" class="card space-y-2" aria-label="App updates">
      <p class="text-sm">Updates are checked only when you ask. Installing downloads a signed update.</p>
      <p role="status">{{ updateStatus }}</p>
      <button class="btn-secondary" type="button" :disabled="updating" @click="checkOrInstallUpdate">
        {{ updating ? 'Working…' : offeredUpdate ? `Install version ${offeredUpdate.version}` : 'Check for updates' }}
      </button>
    </section>

    <div class="flex flex-wrap gap-2">
      <button
        v-for="tab in tabs"
        :key="tab.id"
        class="rounded-md border px-4 py-2 text-sm font-medium transition"
        :class="activeTab === tab.id ? 'border-[var(--accent-400)] bg-[var(--accent-100)] text-[var(--accent-700)]' : 'border-[var(--primary-300)] bg-[var(--card)] text-[var(--primary-600)] hover:border-[var(--accent-300)]'"
        type="button"
        @click="activeTab = tab.id"
      >
        {{ tab.label }}
      </button>
    </div>

    <form class="card space-y-6" @submit.prevent="saveSettings">
    <fieldset :disabled="isSaving || !isLoaded">
      <section v-if="activeTab === 'providers'" class="space-y-5">
        <fieldset class="space-y-2" :disabled="switchingMode">
          <legend class="text-base font-semibold text-[var(--primary-800)]">Processing mode</legend>
          <p class="text-xs text-[var(--primary-500)]">Where chat, drafting and review requests are processed.</p>
          <label
            v-for="option in modeOptions"
            :key="option.id"
            class="flex items-start gap-2 rounded-lg border border-[var(--primary-200)] p-3 text-sm"
            :class="option.available ? 'bg-[var(--card)] text-[var(--primary-700)]' : 'bg-[var(--primary-50)] text-[var(--muted-foreground)] opacity-50'"
          >
            <input
              type="radio"
              name="backend-mode"
              class="mt-1"
              v-model="selectedMode"
              :value="option.id"
              :disabled="!option.available"
              @change="chooseMode(option.id)"
            />
            <span>
              <span class="font-semibold">{{ option.label }}</span>
              <span class="block text-xs">
                {{ option.available ? option.description : option.unavailableNote ?? UNAVAILABLE }}
                <a
                  v-if="option.link"
                  :href="option.link.url"
                  class="underline"
                  @click.prevent="openPlans(option.link.url)"
                >{{ option.link.label }}</a>
              </span>
            </span>
          </label>
        </fieldset>

        <div>
          <h2 class="text-base font-semibold text-[var(--primary-800)]">Configured secrets</h2>
          <p class="text-xs text-[var(--primary-500)]">
            Hosted providers transmit prompts and outputs to their APIs.
          </p>
        </div>

        <ul class="space-y-3">
          <li
            v-for="secret in secrets"
            :key="secret.id"
            class="flex flex-col gap-2 rounded-lg border border-[var(--primary-200)] bg-[var(--primary-50)] p-3 text-sm text-[var(--primary-600)]"
          >
            <div class="flex items-center justify-between">
              <div class="font-semibold text-[var(--primary-800)]">
                {{ providerOptions.find((option) => option.id === secret.provider)?.label ?? secret.provider }}
              </div>
              <button class="text-xs text-[var(--accent-600)] hover:underline" type="button" @click="removeSecret(secret.id)">
                Remove
              </button>
            </div>
            <div>Label · {{ secret.label }}</div>
            <div>Scope · {{ secret.scope }}</div>
            <div class="text-xs text-[var(--primary-500)]">
              Added {{ new Date(secret.addedAt).toLocaleString() }} · {{ secret.notes || "No additional notes" }}
            </div>
          </li>
        </ul>

        <div v-if="BYOK_SELECTABLE" class="rounded-lg border border-[var(--primary-200)] bg-[var(--card)] p-4 space-y-3">
          <h3 class="text-sm font-semibold text-[var(--primary-800)]">Add provider secret</h3>
          <div class="grid gap-3 md:grid-cols-2">
            <label class="text-xs font-semibold text-[var(--primary-600)]">
              Provider
              <select v-model="newSecret.provider" class="input mt-1">
                <option value="" disabled>Select provider</option>
                <option v-for="option in providerOptions" :key="option.id" :value="option.id">
                  {{ option.label }}
                </option>
              </select>
            </label>
            <label class="text-xs font-semibold text-[var(--primary-600)]">
              Label
              <input v-model="newSecret.label" class="input mt-1" placeholder="e.g. Drafting primary key" />
            </label>
            <label class="text-xs font-semibold text-[var(--primary-600)]">
              Scope
              <select v-model="newSecret.scope" class="input mt-1">
                <option value="global">Global</option>
                <option value="drafting">Drafting</option>
                <option value="research">Research</option>
              </select>
            </label>
            <label v-if="selectedProviderDetails?.requiresKey" class="text-xs font-semibold text-[var(--primary-600)]">
              API key / token
              <input v-model="newSecret.key" class="input mt-1" placeholder="sk-..." type="password" />
            </label>
            <label v-if="selectedProviderDetails?.supportsLocalConfig" class="text-xs font-semibold text-[var(--primary-600)] md:col-span-2">
              Local runtime configuration
              <div class="mt-1 grid gap-2 md:grid-cols-3">
                <input v-model="localConfig.host" class="input" placeholder="http://127.0.0.1" />
                <input v-model="localConfig.port" class="input" placeholder="11434" />
                <input v-model="localConfig.model" class="input" placeholder="elefant-legal-blend" />
              </div>
            </label>
            <label class="md:col-span-2 text-xs font-semibold text-[var(--primary-600)]">
              Notes
              <textarea v-model="newSecret.notes" class="input mt-1" placeholder="Usage hints, rate limits, matter restrictions..." />
            </label>
          </div>
          <p class="text-xs text-[var(--primary-500)]">
            {{ STORAGE_NOTICES.providersHint }}
          </p>
          <div class="flex justify-end">
            <button class="btn-primary" type="button" @click="addSecret">Save secret</button>
          </div>
        </div>
      </section>

      <section v-else-if="activeTab === 'storage'" class="space-y-5">
        <div>
          <h2 class="text-base font-semibold text-[var(--primary-800)]">Template library</h2>
          <p class="text-xs text-[var(--primary-500)]">
            Document Draft lists the .docx, .pdf, .txt and .md files in this folder beside its built-in templates.
            To share templates with your team, choose a folder your firm syncs (OneDrive, SharePoint or Google Drive),
            make it available offline, and save settings.
          </p>
        </div>
        <label class="text-sm font-medium text-[var(--primary-700)]">
          Templates folder
          <div class="mt-1 flex gap-2">
            <input v-model="workspaceStorage.templatesPath" class="input" />
            <button class="btn-secondary" type="button" @click="pickTemplatesFolder">Browse</button>
          </div>
        </label>
        <div>
          <h3 class="text-base font-semibold text-[var(--primary-800)]">Workspace data</h3>
          <p class="text-xs text-[var(--primary-500)]">
            {{ STORAGE_NOTICES.atRest }}
            {{ STORAGE_NOTICES.workspaceData }}
          </p>
        </div>
        <div class="text-sm font-medium text-[var(--primary-700)]">
          <span id="workspace-path-label">Workspace path</span>
          <p id="workspace-path" class="mt-1 break-all" aria-labelledby="workspace-path-label">{{ workspacePath }}</p>
        </div>
        <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--error)] bg-[var(--card)] p-4">
          <p class="text-xs text-[var(--primary-600)]">
            Permanently deletes that database: every chat, message and document job. You'll be asked to confirm.
          </p>
          <button
            class="btn-secondary border-[var(--error)] text-[var(--error)]"
            type="button"
            :disabled="isDeletingData"
            @click="deleteAllLocalData"
          >
            Delete all local data
          </button>
        </div>
      </section>

      <section v-else class="space-y-5">
        <div>
          <h2 class="text-base font-semibold text-[var(--primary-800)]">Layout preferences</h2>
          <p class="text-xs text-[var(--primary-500)]">
            Rumble uses a navigation sidebar and a contextual chat/history sidebar. Configure their positions independently.
          </p>
        </div>
        <div class="grid gap-4 md:grid-cols-2">
          <label class="text-sm font-medium text-[var(--primary-700)]">
            Navigation sidebar
            <select v-model="appearanceSettings.navigationSidebar" class="input mt-1">
              <option value="left">Left</option>
              <option value="right">Right</option>
            </select>
          </label>
          <label class="text-sm font-medium text-[var(--primary-700)]">
            Chat/history sidebar
            <select v-model="appearanceSettings.contextSidebar" class="input mt-1">
              <option value="left">Left</option>
              <option value="right">Right</option>
            </select>
          </label>
          <label class="flex items-center gap-2 text-sm font-medium text-[var(--primary-700)]">
            <input type="checkbox" v-model="appearanceSettings.showChatSidebarByDefault" />
            Show chat history sidebar on entry
          </label>
        </div>
        <p class="text-xs text-[var(--primary-500)]">
          When both sidebars use the same side, Rumble collapses the contextual pane until a chat is active.
        </p>
      </section>

      <div class="flex items-center justify-between gap-3">
        <router-link to="/setup" class="text-sm text-[var(--primary-500)] underline hover:text-[var(--accent-600)]">
          Ollama setup guide
        </router-link>
        <button class="btn-primary" type="submit" :disabled="isSaving || !isLoaded">
          <span v-if="!isSaving">Save settings</span>
          <span v-else class="flex items-center gap-2">
            <span class="spinner"></span>
            Saving...
          </span>
        </button>
      </div>
    </fieldset>
    </form>
  </div>
</template>
