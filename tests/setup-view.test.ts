// ABOUTME: Tests for SetupView.vue's readiness messaging.
// ABOUTME: Covers the sidecar's /ready reason, the no-model path, and Rumble's own service starting or failing.

import { readFileSync } from "node:fs"
import { flushPromises, mount } from "@vue/test-utils"
import { vi } from "vitest"
import { defineComponent } from "vue"
import { createMemoryHistory, createRouter, routerKey } from "vue-router"
import { openUrl } from "@tauri-apps/plugin-opener"
import { createReviewJob, extractDocument, health, listModels, ready, sidecarStatus, waitForJob } from "../src/api/sidecar"
import SetupView from "../src/views/SetupView.vue"
import DocumentReviewView from "../src/views/DocumentReviewView.vue"
import sampleNda from "../src/assets/sample-nda.txt?raw"
import { setupVerified } from "../src/router"
import { TOAST_KEY } from "../src/composables/toast"
import { invalidateModels } from "../src/composables/models"

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => "ollama"),
}))

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(),
}))

vi.mock("../src/router", () => ({
  setupVerified: { value: false },
}))

vi.mock("../src/api/sidecar", () => ({
  health: vi.fn(),
  ready: vi.fn(),
  listModels: vi.fn(),
  listReviewSessions: vi.fn().mockResolvedValue([]),
  createChat: vi.fn(),
  createReviewJob: vi.fn(),
  extractDocument: vi.fn(),
  sendMessage: vi.fn(),
  sidecarStatus: vi.fn(),
  streamMessage: vi.fn(),
  waitForJob: vi.fn(),
}))

beforeEach(() => {
  vi.clearAllMocks()
  invalidateModels()
  vi.mocked(health).mockResolvedValue({ status: "ok", mode: "ollama" })
  vi.mocked(sidecarStatus).mockResolvedValue({ state: "running", error: null })
})

function mountSetup() {
  return mount(SetupView, {
    global: {
      provide: {
        [routerKey as symbol]: createRouter({ history: createMemoryHistory(), routes: [] }),
      },
    },
  })
}

describe("SetupView", () => {
  it("queues the bundled sample NDA review when the ready-state button is clicked", async () => {
    setupVerified.value = false
    vi.mocked(ready).mockResolvedValue({ status: "ready", mode: "ollama" })
    vi.mocked(listModels).mockResolvedValue({ models: [{ id: "qwen3:8b", provider: "ollama", name: "qwen3:8b", default: true }] })
    vi.mocked(extractDocument).mockImplementation(async (file) => file.text())
    vi.mocked(createReviewJob).mockResolvedValue({ job_id: "sample-job" } as never)
    // Keep the real initial-review path pending after its job has been queued.
    vi.mocked(waitForJob).mockReturnValue(new Promise(() => {}))
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/setup", component: SetupView },
        { path: "/review", component: DocumentReviewView },
      ],
    })
    await router.push("/setup")
    const wrapper = mount(defineComponent({ template: "<router-view />" }), {
      global: {
        plugins: [router],
        provide: { [TOAST_KEY as symbol]: { addToast: vi.fn() } },
      },
    })
    try {
      await flushPromises()
      expect(createReviewJob).not.toHaveBeenCalled()
      const button = wrapper.findAll("button").find((button) => button.text() === "Review a sample NDA")
      expect(button).toBeDefined()
      await button!.trigger("click")
      await flushPromises()

      expect(setupVerified.value).toBe(true)
      expect(router.currentRoute.value.path).toBe("/review")
      expect(router.currentRoute.value.query.sample).toBeUndefined()
      expect(createReviewJob).toHaveBeenCalledExactlyOnceWith({
        text: sampleNda,
        instructions: undefined,
        context: { review_session: expect.objectContaining({ name: "Sample NDA (fictional parties).txt", isSample: true }) },
        model: "qwen3:8b",
      })
      expect(extractDocument).toHaveBeenCalledTimes(1)
      expect(sampleNda).toContain("MUTUAL NON-DISCLOSURE AGREEMENT")
      expect(wrapper.text()).toContain("Sample document: synthetic NDA with fictional parties.")
      expect(wrapper.text()).toContain("Review in progress")
    } finally {
      wrapper.unmount()
    }
  })

  it("shows the sidecar's refusal reason when not ready", async () => {
    vi.mocked(ready).mockResolvedValue({
      status: "not_ready",
      mode: "ollama",
      error: "OLLAMA_BASE_URL must be loopback, got 'http://evil.example.com:11434'",
    })

    const wrapper = mountSetup()
    await flushPromises()

    expect(wrapper.text()).toContain("OLLAMA_BASE_URL must be loopback")
  })

  it("asks for a model pull when Ollama has no usable local model", async () => {
    vi.mocked(ready).mockResolvedValue({
      status: "not_ready",
      mode: "ollama",
      error: "no local Ollama model is pulled; cloud models are not used in local mode",
      checks: { models: "none" },
    })

    const wrapper = mountSetup()
    await flushPromises()

    expect([wrapper.text().includes("Pull a model"), wrapper.text().includes("cloud models are not used")]).toEqual([
      true,
      true,
    ])
  })

  it("falls back to 'not responding' when not ready without a reason", async () => {
    vi.mocked(ready).mockResolvedValue({ status: "not_ready", mode: "ollama" })

    const wrapper = mountSetup()
    await flushPromises()

    expect(wrapper.text()).toContain("Ollama is not responding")
  })

  it("blames Rumble's own service, not Ollama, when it refused to start", async () => {
    const reason = "Rumble can't open your saved chats and reviews: their encryption key is missing from the system keychain."
    vi.mocked(sidecarStatus).mockResolvedValue({ state: "failed", error: reason })
    // What the routed calls answer while no sidecar runs.
    vi.mocked(health).mockRejectedValue("sidecar not running")

    const wrapper = mountSetup()
    await flushPromises()

    expect([wrapper.text().includes("Rumble's local service didn't start"), wrapper.text().includes(reason), wrapper.text().includes("Install Ollama")]).toEqual([
      true,
      true,
      false,
    ])
  })

  it("waits for a starting local service instead of reporting Ollama unreachable", async () => {
    vi.useFakeTimers()
    try {
      let starting = true
      vi.mocked(sidecarStatus).mockImplementation(async () =>
        starting ? { state: "starting", error: null } : { state: "running", error: null },
      )
      vi.mocked(health).mockImplementation(async () => {
        if (starting) throw "sidecar not running"
        return { status: "ok", mode: "ollama" }
      })
      vi.mocked(ready).mockResolvedValue({ status: "ready", mode: "ollama" })
      vi.mocked(listModels).mockResolvedValue({ models: [{ id: "llama3.2", provider: "ollama", name: "llama3.2", default: true }] })

      const wrapper = mountSetup()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(wrapper.text()).toContain("Checking your setup")

      starting = false
      await vi.advanceTimersByTimeAsync(1_000)
      expect(wrapper.text()).toContain("You're all set")
    } finally {
      vi.useRealTimers()
    }
  })

  it("ends a start-up wait that never finishes on Rumble's failure screen, not Ollama's", async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(sidecarStatus).mockResolvedValue({ state: "starting", error: null })
      vi.mocked(health).mockRejectedValue("sidecar not running")

      const wrapper = mountSetup()
      await vi.advanceTimersByTimeAsync(121_000)

      expect([wrapper.text().includes("Rumble's local service didn't start"), wrapper.text().includes("didn't finish starting"), wrapper.text().includes("Install Ollama")]).toEqual([
        true,
        true,
        false,
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it("offers Skip for now while the local service is starting", async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(sidecarStatus).mockResolvedValue({ state: "starting", error: null })

      const wrapper = mountSetup()
      await vi.advanceTimersByTimeAsync(1_000)

      expect(wrapper.findAll("button").some((button) => button.text() === "Skip for now")).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it("shows Rumble's failure screen when the host's status can't be read", async () => {
    vi.mocked(sidecarStatus).mockRejectedValue("ipc unavailable")

    const wrapper = mountSetup()
    await flushPromises()

    expect([wrapper.text().includes("Rumble's local service didn't start"), wrapper.text().includes("ipc unavailable")]).toEqual([true, true])
  })
})

for (const failure of ["response", "rejection"] as const) {
  it(`shows a model ${failure} error with logs and a working retry`, async () => {
    const { invoke } = await import("@tauri-apps/api/core")
    vi.mocked(ready).mockResolvedValue({ status: "ready", mode: "ollama" })
    if (failure === "response") vi.mocked(listModels).mockResolvedValueOnce({ models: [], error: "Model discovery unavailable" })
    else vi.mocked(listModels).mockRejectedValueOnce("Model discovery unavailable")
    const wrapper = mountSetup()
    await flushPromises()
    expect(wrapper.text()).toContain("Could not load models")
    expect(wrapper.get('[role="alert"]').text()).toBe("Model discovery unavailable")
    expect(wrapper.text()).not.toContain("Pull a model")
    const logs = wrapper.findAll("button").find((b) => b.text() === "Open logs folder")!
    vi.mocked(invoke).mockRejectedValueOnce("Permission denied")
    await logs.trigger("click")
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith("open_logs_folder")
    expect(wrapper.text()).toContain("Could not open logs folder: Permission denied")
    expect(logs.attributes("disabled")).toBeUndefined()
    vi.mocked(listModels).mockResolvedValue({ models: [{ id: "llama", name: "Llama", provider: "ollama", default: true }] })
    await wrapper.findAll("button").find((b) => b.text() === "Retry")!.trigger("click")
    await flushPromises()
    expect(wrapper.text()).toContain("You're all set")
    expect(wrapper.text()).not.toContain("Model discovery unavailable")
    wrapper.unmount()
  })
}

it("offers restart, logs, and settings recovery when the service failed", async () => {
  const { invoke } = await import("@tauri-apps/api/core")
  vi.mocked(sidecarStatus).mockResolvedValueOnce({ state: "failed", error: "Service stopped" })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/setup", component: SetupView },
      { path: "/settings", component: { template: "<p>Settings</p>" } },
    ],
  })
  await router.push("/setup")
  const wrapper = mount(SetupView, { global: { plugins: [router] } })
  await flushPromises()
  expect(wrapper.text()).toContain("Service stopped")
  expect(wrapper.findAll("button").some((b) => b.text() === "Open logs folder")).toBe(true)
  expect(wrapper.findAll("button").some((b) => b.text() === "Settings")).toBe(true)

  await wrapper.findAll("button").find((b) => b.text() === "Restart local service")!.trigger("click")
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith("restart_sidecar")
  expect(sidecarStatus).toHaveBeenCalledTimes(2)

  // Clicking Settings navigates to /settings so the user can open logs or reset data.
  vi.mocked(sidecarStatus).mockResolvedValueOnce({ state: "failed", error: "Still failed" })
  const wrapper2 = mount(SetupView, { global: { plugins: [router] } })
  await flushPromises()
  await wrapper2.findAll("button").find((b) => b.text() === "Settings")!.trigger("click")
  await flushPromises()
  expect(router.currentRoute.value.path).toBe("/settings")
  wrapper.unmount()
  wrapper2.unmount()
})

it("makes ollama.com clickable via opener and copies the pull command", async () => {
  vi.mocked(ready).mockResolvedValueOnce({ status: "not_ready", mode: "ollama" })
  const wrapper = mountSetup()
  await flushPromises()
  const link = wrapper.get('a[href="https://ollama.com"]')
  await link.trigger("click")
  expect(openUrl).toHaveBeenCalledWith("https://ollama.com")
  wrapper.unmount()

  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
  vi.mocked(ready).mockResolvedValueOnce({
    status: "not_ready",
    mode: "ollama",
    checks: { models: "none" },
  })
  const noModels = mountSetup()
  await flushPromises()
  const copyBtn = noModels.findAll("button").find((b) => b.text() === "Copy")!
  await copyBtn.trigger("click")
  await flushPromises()
  expect(writeText).toHaveBeenCalledWith("ollama pull qwen3:8b")
  expect(copyBtn.text()).toBe("Copied")
  expect(noModels.text()).toContain("qwen3:8b")
  expect(noModels.text()).toContain("32 GB+")
  expect(noModels.text()).toContain("gemma3:12b")
  expect(noModels.text()).toContain("gpt-oss:20b")
  expect(noModels.text()).toContain("qwen3:32b")
  expect(noModels.text()).not.toContain("llama3.2")
  expect(readFileSync("src/views/SetupView.vue", "utf8")).not.toContain("\u2014")
  noModels.unmount()
})
