<script setup lang="ts">
// ABOUTME: First-launch setup page -- checks Rumble's local service, then Ollama, and guides the user.
// ABOUTME: Accessible at /setup, auto-redirected to on first launch if Ollama isn't ready.

import { ref, onMounted } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useRouter } from "vue-router";
import { health, ready, listModels, sidecarStatus, type SidecarStatus } from "../api/sidecar";
import { setupVerified } from "../router";
// Setup only ever configures Ollama -- it runs before any other mode is
// reachable -- so it reads the local state directly rather than the current
// (possibly still-unread) backend mode.
import { CONFIDENTIALITY } from "../composables/backendMode";

type SetupState = "checking" | "no-service" | "no-ollama" | "no-models" | "model-error" | "ready";

// How long setup waits for the local service to finish starting: a first launch
// may be migrating a large existing database (#159).
const SIDECAR_START_WAIT_MS = 120_000;
const SIDECAR_START_POLL_MS = 500;
const SIDECAR_START_TIMED_OUT =
  "Rumble's local service didn't finish starting within 2 minutes. Settings → Open logs folder has the details.";
const OLLAMA_URL = "https://ollama.com";
const PULL_COMMAND = "ollama pull qwen3:8b";

const router = useRouter();
const state = ref<SetupState>("checking");
const models = ref<{ id: string; name: string }[]>([]);
const errorDetail = ref("");
const openingLogs = ref(false);
const logsError = ref("");
const restartingService = ref(false);
const copiedPullCommand = ref(false);

async function openExternal(url: string) {
  try {
    await openUrl(url);
  } catch (error) {
    errorDetail.value = `Could not open the link: ${typeof error === "string" ? error : String(error)}`;
  }
}

async function copyPullCommand() {
  try {
    await navigator.clipboard.writeText(PULL_COMMAND);
    copiedPullCommand.value = true;
    setTimeout(() => {
      copiedPullCommand.value = false;
    }, 2000);
  } catch (error) {
    errorDetail.value = `Could not copy command: ${typeof error === "string" ? error : String(error)}`;
  }
}

async function restartService() {
  if (restartingService.value) return;
  restartingService.value = true;
  errorDetail.value = "";
  try {
    await invoke("restart_sidecar");
  } catch (error) {
    state.value = "no-service";
    errorDetail.value = typeof error === "string" ? error : String(error);
    restartingService.value = false;
    return;
  }
  restartingService.value = false;
  await checkStatus();
}

function openSettings() {
  router.push("/settings");
}

async function openLogs() {
  if (openingLogs.value) return;
  openingLogs.value = true;
  logsError.value = "";
  try {
    await invoke("open_logs_folder");
  } catch (error) {
    logsError.value = `Could not open logs folder: ${String(error)}`;
  } finally {
    openingLogs.value = false;
  }
}

// Never "starting": a wait that runs out, or a status the host can't give, is a failure
// of Rumble's own service, not a reason to send the user to Ollama.
async function waitWhileStarting(): Promise<SidecarStatus> {
  const deadline = Date.now() + SIDECAR_START_WAIT_MS;
  try {
    let status = await sidecarStatus();
    while (status.state === "starting" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, SIDECAR_START_POLL_MS));
      status = await sidecarStatus();
    }
    return status.state === "starting" ? { state: "failed", error: SIDECAR_START_TIMED_OUT } : status;
  } catch (error) {
    return { state: "failed", error: typeof error === "string" ? error : String(error) };
  }
}

async function checkStatus() {
  state.value = "checking";
  errorDetail.value = "";

  const service = await waitWhileStarting();
  if (service.state === "failed") {
    // Rumble's own service is down: Ollama is not the problem, so don't send the user there.
    state.value = "no-service";
    errorDetail.value = service.error ?? "";
    return;
  }

  try {
    await health();
  } catch {
    state.value = "no-ollama";
    errorDetail.value = "Cannot reach Ollama. Make sure it is installed and running.";
    return;
  }

  try {
    const readyRes = await ready();
    if (readyRes.status !== "ready") {
      // Ollama answered but has no usable local model: ask for a pull, not an install.
      state.value = readyRes.checks?.models === "none" ? "no-models" : "no-ollama";
      // The sidecar's reason, e.g. a refused non-loopback OLLAMA_BASE_URL, not a guess that Ollama is down.
      errorDetail.value = readyRes.error
        ? `Ollama is not ready: ${readyRes.error}`
        : "Ollama is not responding. Make sure it is running.";
      return;
    }
  } catch {
    state.value = "no-ollama";
    errorDetail.value = "Ollama is not responding. Make sure it is running.";
    return;
  }

  try {
    const modelsRes = await listModels();
    if (modelsRes.error) throw new Error(modelsRes.error);
    if (!modelsRes.models || modelsRes.models.length === 0) {
      state.value = "no-models";
      return;
    }
    models.value = modelsRes.models;
    state.value = "ready";
  } catch (error) {
    state.value = "model-error";
    errorDetail.value = typeof error === "string" ? error : error instanceof Error ? error.message : "Could not load models.";
  }
}

function proceed() {
  setupVerified.value = true;
  router.push("/review");
}

function reviewSample() {
  setupVerified.value = true;
  router.push({ path: "/review", query: { sample: "nda" } });
}

onMounted(checkStatus);
</script>

<template>
  <div class="flex min-h-screen items-center justify-center bg-[var(--primary-50)] p-8">
    <div class="w-full max-w-lg space-y-8">

      <!-- Header -->
      <div class="text-center">
        <h1 class="text-3xl font-bold text-[var(--primary-900)]">Welcome to Rumble</h1>
        <p class="mt-2 text-[var(--primary-600)]">
          Local AI for legal work. {{ CONFIDENTIALITY.local.notice }}
        </p>
      </div>

      <!-- Checking state -->
      <div
        v-if="state === 'checking'"
        class="rounded-xl border border-[var(--primary-200)] bg-[var(--card)] p-8 text-center shadow-sm"
      >
        <div class="mx-auto mb-4 h-8 w-8 animate-spin rounded-full border-4 border-[var(--primary-200)] border-t-[var(--accent-500)]" />
        <p class="text-[var(--primary-600)]">Checking your setup...</p>
      </div>

      <!-- Rumble's local service refused to start or exited -->
      <div
        v-else-if="state === 'no-service'"
        class="rounded-xl border border-[var(--primary-200)] bg-[var(--card)] p-8 shadow-sm"
      >
        <div class="space-y-6">
          <div>
            <h2 class="text-xl font-semibold text-[var(--primary-900)]">Rumble's local service didn't start</h2>
            <p class="mt-1 text-sm text-[var(--primary-500)]">
              This is a problem inside Rumble, not with Ollama. Restart the local service below, inspect the logs, or open Settings.
            </p>
          </div>

          <p v-if="errorDetail" class="alert-destructive">
            {{ errorDetail }}
          </p>
        </div>
      </div>

      <div v-else-if="state === 'model-error'" class="card space-y-4">
        <h2 class="text-xl font-semibold">Could not load models</h2>
        <p role="alert" class="alert-destructive">{{ errorDetail }}</p>
        <p>Check the logs for details, then retry.</p>
      </div>

      <!-- Ollama not installed / not running -->
      <div
        v-else-if="state === 'no-ollama'"
        class="rounded-xl border border-[var(--primary-200)] bg-[var(--card)] p-8 shadow-sm"
      >
        <div class="space-y-6">
          <div>
            <h2 class="text-xl font-semibold text-[var(--primary-900)]">Install Ollama</h2>
            <p class="mt-1 text-sm text-[var(--primary-500)]">
              Rumble uses Ollama to run AI models locally on your machine.
            </p>
          </div>

          <ol class="space-y-4 text-sm text-[var(--primary-700)]">
            <li class="flex gap-3">
              <span class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--accent-100)] text-xs font-bold text-[var(--accent-700)]">1</span>
              <div>
                <p class="font-medium">Download Ollama</p>
                <p class="text-[var(--primary-500)]">
                  Visit
                  <a
                    :href="OLLAMA_URL"
                    class="font-mono text-[var(--accent-600)] underline hover:text-[var(--accent-700)]"
                    @click.prevent="openExternal(OLLAMA_URL)"
                  >ollama.com</a>
                  and install it for your platform.
                </p>
              </div>
            </li>
            <li class="flex gap-3">
              <span class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--accent-100)] text-xs font-bold text-[var(--accent-700)]">2</span>
              <div>
                <p class="font-medium">Start Ollama</p>
                <p class="text-[var(--primary-500)]">
                  Open the Ollama app. It runs in the background; you should see its icon in your menu bar or system tray.
                </p>
              </div>
            </li>
            <li class="flex gap-3">
              <span class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--accent-100)] text-xs font-bold text-[var(--accent-700)]">3</span>
              <div>
                <p class="font-medium">Come back here</p>
                <p class="text-[var(--primary-500)]">
                  Once Ollama is running, click the button below.
                </p>
              </div>
            </li>
          </ol>

          <p v-if="errorDetail" class="alert-destructive">
            {{ errorDetail }}
          </p>

          <button
            class="w-full rounded-lg bg-[var(--accent-500)] px-4 py-3 font-medium text-[var(--primary-foreground)] transition hover:bg-[var(--accent-600)]"
            @click="checkStatus"
          >
            Check again
          </button>
        </div>
      </div>

      <!-- Ollama running but no models -->
      <div
        v-else-if="state === 'no-models'"
        class="rounded-xl border border-[var(--primary-200)] bg-[var(--card)] p-8 shadow-sm"
      >
        <div class="space-y-6">
          <div>
            <h2 class="text-xl font-semibold text-[var(--primary-900)]">Pull a model</h2>
            <p class="mt-1 text-sm text-[var(--primary-500)]">
              Ollama is running, but you need at least one chat model. We recommend <span class="font-mono font-medium">qwen3:8b</span> (fast with strong structured legal reasoning on 16 GB+ machines).
            </p>
          </div>

          <div class="rounded-lg border border-[var(--primary-200)] bg-[var(--primary-50)] p-4">
            <p class="mb-2 text-xs font-medium uppercase tracking-wide text-[var(--primary-500)]">
              Open a terminal and run:
            </p>
            <div class="flex items-center gap-2">
              <code class="block flex-1 rounded bg-[var(--primary-900)] px-4 py-3 font-mono text-sm text-[var(--primary-100)]">
                {{ PULL_COMMAND }}
              </code>
              <button type="button" class="btn-secondary shrink-0 text-xs" @click="copyPullCommand">
                {{ copiedPullCommand ? "Copied" : "Copy" }}
              </button>
            </div>
            <p class="mt-2 text-xs text-[var(--primary-500)]">
              This downloads ~5 GB once. On 32 GB+ machines, you can also pull larger local models such as <span class="font-mono">gemma3:12b</span>, <span class="font-mono">gpt-oss:20b</span>, or <span class="font-mono">qwen3:32b</span>.
            </p>
          </div>

          <p v-if="errorDetail" class="alert-destructive">
            {{ errorDetail }}
          </p>

          <button
            class="w-full rounded-lg bg-[var(--accent-500)] px-4 py-3 font-medium text-[var(--primary-foreground)] transition hover:bg-[var(--accent-600)]"
            @click="checkStatus"
          >
            I've pulled a model, check again
          </button>
        </div>
      </div>

      <!-- Ready -->
      <div
        v-else-if="state === 'ready'"
        class="rounded-xl border border-[var(--primary-200)] bg-[var(--card)] p-8 shadow-sm"
      >
        <div class="space-y-6">
          <div class="text-center">
            <div class="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--success)_10%,transparent)]">
              <span class="text-2xl">&#10003;</span>
            </div>
            <h2 class="text-xl font-semibold text-[var(--primary-900)]">You're all set</h2>
            <p class="mt-1 text-sm text-[var(--primary-500)]">
              Ollama is running with {{ models.length }} model{{ models.length === 1 ? '' : 's' }} available.
            </p>
          </div>

          <ul class="space-y-1">
            <li
              v-for="model in models"
              :key="model.id"
              class="flex items-center gap-2 rounded px-3 py-1.5 text-sm text-[var(--primary-700)]"
            >
              <span class="h-1.5 w-1.5 rounded-full bg-[var(--success)]" />
              {{ model.name }}
            </li>
          </ul>

          <button
            class="w-full rounded-lg bg-[var(--accent-500)] px-4 py-3 font-medium text-[var(--primary-foreground)] transition hover:bg-[var(--accent-600)]"
            @click="reviewSample"
          >
            Review a sample NDA
          </button>
          <button
            class="w-full rounded-lg border border-[var(--primary-300)] px-4 py-3 font-medium text-[var(--primary-700)] transition hover:bg-[var(--primary-50)]"
            @click="proceed"
          >
            Get started
          </button>
        </div>
      </div>

      <div v-if="state === 'no-service'" class="flex flex-wrap gap-3">
        <button type="button" class="btn-primary" :disabled="restartingService" @click="restartService">
          {{ restartingService ? "Restarting..." : "Restart local service" }}
        </button>
        <button type="button" class="btn-secondary" :disabled="openingLogs" @click="openLogs">Open logs folder</button>
        <button type="button" class="btn-secondary" @click="openSettings">Settings</button>
        <p v-if="logsError" role="alert" class="alert-destructive w-full">{{ logsError }}</p>
      </div>

      <div v-else-if="state === 'model-error'" class="flex flex-wrap gap-3">
        <button type="button" class="btn-secondary" :disabled="openingLogs" @click="openLogs">Open logs folder</button>
        <button type="button" class="btn-primary" @click="checkStatus">Retry</button>
        <p v-if="logsError" role="alert" class="alert-destructive">{{ logsError }}</p>
      </div>

      <!-- Footer link -->
      <p class="text-center text-xs text-[var(--muted-foreground)]">
        You can return to this page anytime from Settings.
        <button
          v-if="state !== 'ready'"
          class="ml-1 underline"
          @click="proceed"
        >
          Skip for now
        </button>
      </p>

    </div>
  </div>
</template>
