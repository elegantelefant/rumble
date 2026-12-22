// ABOUTME: Tests for DocumentReviewView.vue's review-chat seeding and streamed follow-up answers.
// ABOUTME: Upload seeds context with no model call; partial text renders while the stream is open.

import { mount, flushPromises } from "@vue/test-utils"
import { defineComponent, h, KeepAlive, ref } from "vue"
import { invoke } from "@tauri-apps/api/core"
import DocumentReviewView from "../src/views/DocumentReviewView.vue"
import { TOAST_KEY } from "../src/composables/toast"
import { backendMode } from "../src/composables/backendMode"
import { invalidateModels } from "../src/composables/models"
import {
  createChat,
  createReviewJob,
  extractDocument,
  getChat,
  listModels,
  listReviewSessions,
  seedContext,
  sendMessage,
  streamMessage,
  waitForJob,
} from "../src/api/sidecar"

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}))

vi.mock("../src/api/sidecar", () => ({
  createChat: vi.fn(),
  createReviewJob: vi.fn(),
  getChat: vi.fn(),
  listModels: vi.fn(),
  listReviewSessions: vi.fn(),
  extractDocument: vi.fn(),
  seedContext: vi.fn(),
  sendMessage: vi.fn(),
  streamMessage: vi.fn(),
  waitForJob: vi.fn(),
}))

beforeEach(() => {
  vi.clearAllMocks()
  backendMode.value = "ollama"
  invalidateModels()
  vi.mocked(listModels).mockResolvedValue({ models: [] })
  vi.mocked(listReviewSessions).mockResolvedValue([])
  vi.mocked(invoke).mockResolvedValue("ollama")
  vi.mocked(extractDocument).mockResolvedValue("clause one")
  vi.mocked(createReviewJob).mockResolvedValue({ job_id: "job-1" } as never)
  vi.mocked(waitForJob).mockResolvedValue({
    status: "completed",
    result: { summary: "Summary.", issues: [] },
  } as never)
  vi.mocked(createChat).mockResolvedValue({ id: "chat-1" } as never)
  vi.mocked(sendMessage).mockResolvedValue(undefined as never)
})

async function mountWithReadySession() {
  const wrapper = mount(DocumentReviewView, {
    global: { provide: { [TOAST_KEY as symbol]: { addToast: vi.fn() } } },
  })
  const file = new File(["clause one"], "contract.txt", { type: "text/plain" })
  const input = wrapper.find('input[type="file"]')
  Object.defineProperty(input.element, "files", { value: [file], configurable: true })
  await input.trigger("change")
  await flushPromises()
  return wrapper
}

describe("DocumentReviewView review chat seeding", () => {
  it("seeds the document into the review chat without a model call", async () => {
    await mountWithReadySession()

    expect(sendMessage).not.toHaveBeenCalled()
    expect(seedContext).toHaveBeenCalledTimes(1)
    expect(vi.mocked(seedContext).mock.calls[0][0]).toBe("chat-1")
    expect(vi.mocked(seedContext).mock.calls[0][1]).toContain("clause one")
    expect(createChat).toHaveBeenCalledWith("contract.txt", "job-1")
    expect(createReviewJob).toHaveBeenCalledWith({
      text: "clause one",
      instructions: undefined,
      context: { review_session: expect.objectContaining({ name: "contract.txt", size: 10 }) },
    })
  })
})

const savedSession = {
  job_id: "saved-job",
  status: "completed",
  text: "Private saved document text.",
  chat_id: "saved-chat",
  file: {
    id: "saved-file",
    name: "saved-contract.pdf",
    size: 1234,
    lastReviewedAt: "2026-12-10T12:00:00Z",
    prompt: "Focus on renewal",
    isSample: true,
  },
}

function mountReview() {
  return mount(DocumentReviewView, {
    global: { provide: { [TOAST_KEY as symbol]: { addToast: vi.fn() } } },
  })
}

async function openSavedSession(wrapper: ReturnType<typeof mountReview>) {
  await flushPromises()
  await wrapper.findAll("button").find((button) => button.text().includes("saved-contract.pdf"))!.trigger("click")
  await flushPromises()
}

describe("DocumentReviewView saved sessions", () => {
  it("restores the document, review and visible chat after remount and continues the saved chat", async () => {
    // A new mount has no in-memory session state, just the sidecar records.
    const previous = mountReview()
    await flushPromises()
    previous.unmount()
    vi.mocked(listReviewSessions).mockResolvedValue([savedSession])
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      result: { summary: "Saved summary.", issues: [{ kind: "risk", message: "Automatic renewal." }] },
    } as never)
    const context = `I've uploaded a document called "saved-contract.pdf". Here is the text:\n\n${savedSession.text}\n\nThe initial review summary is:\nSaved summary.`
    vi.mocked(getChat).mockResolvedValue({
      id: "saved-chat",
      title: "saved-contract.pdf",
      created_at: savedSession.file.lastReviewedAt,
      messages: [
        { id: "context", chat_id: "saved-chat", role: "user", content: context, created_at: savedSession.file.lastReviewedAt },
        { id: "q", chat_id: "saved-chat", role: "user", content: "Can I terminate early?", created_at: savedSession.file.lastReviewedAt },
        { id: "a", chat_id: "saved-chat", role: "assistant", content: "With 30 days notice.", created_at: savedSession.file.lastReviewedAt },
      ],
    })
    vi.mocked(streamMessage).mockResolvedValue("Yes, in writing.")

    const wrapper = mountReview()
    await openSavedSession(wrapper)

    expect(listReviewSessions).toHaveBeenCalledTimes(2)
    expect(waitForJob).toHaveBeenCalledWith("review", "saved-job", expect.any(Function))
    expect(getChat).toHaveBeenCalledWith("saved-chat")
    expect(wrapper.text()).toContain("Saved summary.")
    expect(wrapper.text()).toContain("Automatic renewal.")
    expect(wrapper.text()).toContain("Can I terminate early?")
    expect(wrapper.text()).toContain("With 30 days notice.")
    expect(wrapper.text()).toContain("1.2 KB")
    expect(wrapper.text()).toContain("Sample document: synthetic NDA with fictional parties.")
    expect(wrapper.text()).toContain("Initial review complete")
    expect(wrapper.text()).not.toContain(savedSession.text)
    expect(createReviewJob).not.toHaveBeenCalled()
    expect(createChat).not.toHaveBeenCalled()
    expect(seedContext).not.toHaveBeenCalled()

    await wrapper.find("#document-question").setValue("Must notice be in writing?")
    await wrapper.find("form").trigger("submit")
    await flushPromises()
    expect(streamMessage).toHaveBeenCalledWith("saved-chat", "Must notice be in writing?", expect.any(Function))
    expect(wrapper.text()).toContain("Yes, in writing.")
    wrapper.unmount()
  })

  it("finishes an interrupted saved review without creating another review job", async () => {
    vi.mocked(listReviewSessions).mockResolvedValue([{ ...savedSession, status: "running", chat_id: null }])
    let finish!: (value: Awaited<ReturnType<typeof waitForJob>>) => void
    vi.mocked(waitForJob).mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const wrapper = mountReview()
    await openSavedSession(wrapper)
    expect(wrapper.text()).toContain("Review in progress")
    expect(createReviewJob).not.toHaveBeenCalled()
    finish({ status: "completed", result: { summary: "Recovered review.", issues: [] } } as never)
    await flushPromises()
    expect(createChat).toHaveBeenCalledWith("saved-contract.pdf", "saved-job")
    expect(seedContext).toHaveBeenCalledWith("chat-1", expect.stringContaining(savedSession.text))
    expect(wrapper.text()).toContain("Recovered review.")
    wrapper.unmount()
  })

  it("keeps failed saved sessions available for an explicit retry", async () => {
    vi.mocked(listReviewSessions).mockResolvedValue([{ ...savedSession, status: "failed", chat_id: null }])
    const wrapper = mountReview()
    await flushPromises()
    expect(wrapper.text()).toContain("Awaiting review")
    expect(createReviewJob).not.toHaveBeenCalled()
    vi.mocked(waitForJob).mockResolvedValue({ status: "completed", result: { summary: "Retried.", issues: [] } } as never)
    await openSavedSession(wrapper)
    expect(createReviewJob).toHaveBeenCalledWith({
      text: savedSession.text,
      instructions: "Focus on renewal",
      context: { review_session: savedSession.file },
    })
    expect(wrapper.text()).toContain("Retried.")
    wrapper.unmount()
  })

  it("merges delayed history with a new upload and shows only the newest retry", async () => {
    let load!: (value: Awaited<ReturnType<typeof listReviewSessions>>) => void
    vi.mocked(listReviewSessions).mockReturnValue(new Promise((resolve) => { load = resolve }))
    const wrapper = await mountWithReadySession()
    load([savedSession, { ...savedSession, job_id: "older-retry" }])
    await flushPromises()
    expect(wrapper.text()).toContain("contract.txt")
    expect(wrapper.findAll("button").filter((button) => button.text().includes("saved-contract.pdf"))).toHaveLength(1)
    expect(waitForJob).not.toHaveBeenCalledWith("review", "older-retry", expect.any(Function))
    // Hydration must keep the uploaded document selected.
    expect(wrapper.find("#document-question").exists()).toBe(true)
    wrapper.unmount()
  })

  it("does not fire parallel re-polling bursts for completed saved reviews on mount", async () => {
    vi.mocked(listReviewSessions).mockResolvedValue([
      savedSession,
      { ...savedSession, job_id: "saved-job-2", file: { ...savedSession.file, id: "saved-file-2", name: "second.pdf" } },
    ])
    const wrapper = mountReview()
    await flushPromises()
    expect(waitForJob).not.toHaveBeenCalled()
    expect(getChat).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain("saved-contract.pdf")
    expect(wrapper.text()).toContain("second.pdf")
    wrapper.unmount()
  })

  it("drops deleted sessions and confidential messages on KeepAlive reactivation after Delete all local data", async () => {
    vi.mocked(listReviewSessions).mockResolvedValue([savedSession])
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      result: { summary: "Confidential merger findings.", issues: [] },
    } as never)
    vi.mocked(getChat).mockResolvedValue({
      id: "saved-chat",
      title: "saved-contract.pdf",
      created_at: savedSession.file.lastReviewedAt,
      messages: [
        { id: "q", chat_id: "saved-chat", role: "user", content: "Confidential client question", created_at: savedSession.file.lastReviewedAt },
      ],
    })
    const shown = ref(true)
    const Elsewhere = defineComponent({ render: () => h("p", "Settings") })
    const Host = defineComponent({ setup: () => () => h(KeepAlive, null, [shown.value ? h(DocumentReviewView) : h(Elsewhere)]) })
    const wrapper = mount(Host, { global: { provide: { [TOAST_KEY as symbol]: { addToast: vi.fn() } } } })
    await flushPromises()
    await wrapper.findAll("button").find((b) => b.text().includes("saved-contract.pdf"))!.trigger("click")
    await flushPromises()
    expect(wrapper.text()).toContain("Confidential merger findings.")
    expect(wrapper.text()).toContain("Confidential client question")

    // Simulate navigating to Settings -> Delete all local data -> returning to Document Review.
    shown.value = false
    await flushPromises()
    vi.mocked(listReviewSessions).mockResolvedValue([])
    shown.value = true
    await flushPromises()

    expect(wrapper.text()).not.toContain("saved-contract.pdf")
    expect(wrapper.text()).not.toContain("Confidential merger findings.")
    expect(wrapper.text()).not.toContain("Confidential client question")
    wrapper.unmount()
  })

  it("still accepts new uploads when saved history cannot be loaded", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.mocked(listReviewSessions).mockRejectedValue(new Error("sidecar restarting"))
    const wrapper = await mountWithReadySession()
    expect(wrapper.text()).toContain("Summary.")
    expect(createReviewJob).toHaveBeenCalledTimes(1)
    wrapper.unmount()
    logged.mockRestore()
  })
})

it("routes saved review history and chat links through the sidecar API", async () => {
  const api = await vi.importActual<typeof import("../src/api/sidecar")>("../src/api/sidecar")
  vi.mocked(invoke).mockResolvedValueOnce({ sessions: [savedSession] })
  await expect(api.listReviewSessions()).resolves.toEqual([savedSession])
  expect(invoke).toHaveBeenLastCalledWith("api_call", {
    method: "GET", path: "/review/sessions", body: null, params: null,
  })
  vi.mocked(invoke).mockResolvedValueOnce({ id: "saved-chat" })
  await api.createChat("saved-contract.pdf", "saved-job")
  expect(invoke).toHaveBeenLastCalledWith("api_call", {
    method: "POST", path: "/chats", body: { title: "saved-contract.pdf", review_job_id: "saved-job" }, params: null,
  })
})

describe("DocumentReviewView streamed answer", () => {
  it("renders partial text before the stream finishes", async () => {
    let sendDelta!: (chunk: string) => void
    let finish!: (text: string) => void
    vi.mocked(streamMessage).mockImplementation((_chatId, _text, onDelta) => {
      sendDelta = onDelta
      return new Promise<string>((resolve) => (finish = resolve))
    })
    const wrapper = await mountWithReadySession()
    await wrapper.find("#document-question").setValue("What is the notice period?")
    await wrapper.find("form").trigger("submit")
    await flushPromises()

    // The placeholder has rendered empty; a delta arriving now must re-render it.
    sendDelta("The notice period ")
    await flushPromises()

    expect(wrapper.text()).toContain("The notice period")
    finish("The notice period is 30 days.")
    await flushPromises()
    expect(wrapper.text()).toContain("The notice period is 30 days.")
  })
})

describe("DocumentReviewView model selector and drift banner", () => {
  it("passes the selected model to createReviewJob and streamMessage, renders drift banner, and refreshes on focus", async () => {
    vi.mocked(listModels)
      .mockResolvedValueOnce({
        models: [
          { id: "llama3.2:latest", provider: "ollama", name: "llama3.2:latest", default: true },
          { id: "gemma3:12b", provider: "ollama", name: "gemma3:12b", default: false },
        ],
        advisory: {
          kind: "outdated_or_small",
          message: "Pull qwen3:8b for stronger structured legal review.",
          pull_command: "ollama pull qwen3:8b",
        },
      })
      .mockResolvedValueOnce({
        models: [
          { id: "qwen3:8b", provider: "ollama", name: "qwen3:8b", default: true },
          { id: "gemma3:12b", provider: "ollama", name: "gemma3:12b", default: false },
        ],
        advisory: { kind: "none", message: "", pull_command: "" },
      })
    vi.mocked(streamMessage).mockResolvedValue("Follow-up reply.")

    const wrapper = mountReview()
    await flushPromises()

    expect(wrapper.find('[data-testid="model-drift-banner"]').exists()).toBe(true)
    expect(wrapper.get('[data-testid="model-drift-command"]').text()).toBe("ollama pull qwen3:8b")

    const select = wrapper.get('[data-testid="model-selector-select"]')
    await select.setValue("gemma3:12b")

    const file = new File(["clause one"], "contract.txt", { type: "text/plain" })
    const input = wrapper.find('input[type="file"]')
    Object.defineProperty(input.element, "files", { value: [file], configurable: true })
    await input.trigger("change")
    await flushPromises()

    expect(createReviewJob).toHaveBeenCalledWith({
      text: "clause one",
      instructions: undefined,
      context: { review_session: expect.objectContaining({ name: "contract.txt" }) },
      model: "gemma3:12b",
    })

    await wrapper.find("#document-question").setValue("Summarize clause one")
    await wrapper.find("form").trigger("submit")
    await flushPromises()

    expect(streamMessage).toHaveBeenCalledWith(
      "chat-1",
      "Summarize clause one",
      expect.any(Function),
      "gemma3:12b",
    )

    // Window focus refreshes models and clears the drift banner once qwen3:8b is installed.
    window.dispatchEvent(new Event("focus"))
    await flushPromises()

    expect(listModels).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="model-drift-banner"]').exists()).toBe(false)
    expect(wrapper.findAll('[data-testid="model-selector-select"] option').map((o) => o.text())).toEqual([
      "qwen3:8b",
      "gemma3:12b",
    ])
    wrapper.unmount()
  })
})
