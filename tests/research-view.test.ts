// ABOUTME: Tests for ResearchView.vue component.
// ABOUTME: Covers thread management, prompt submission, status changes, model selection.

import { mount } from "@vue/test-utils"
import { openUrl } from "@tauri-apps/plugin-opener"
import ResearchView from "../src/views/ResearchView.vue"
import { TOAST_KEY } from "../src/composables/toast"
import { backendMode } from "../src/composables/backendMode"
import { invalidateModels } from "../src/composables/models"
import { flushPromises } from "@vue/test-utils"
import { defineComponent, h, KeepAlive, ref } from "vue"
import { createResearchJob, listJobs, listModels, pollResearchResult, waitForResearch } from "../src/api/sidecar"

vi.mock("../src/api/sidecar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api/sidecar")>()),
  listJobs: vi.fn(),
  listModels: vi.fn(),
  pollResearchResult: vi.fn(),
  createResearchJob: vi.fn(),
  waitForResearch: vi.fn(),
}))

const storedResearch = (id: string, query: string) => ({
  id, type: "research", status: "completed" as const, query, created_at: "2026-12-08T09:00:00+00:00", completed_at: "2026-12-08T09:01:00+00:00",
})

// ResearchView is kept alive in the app shell; leaving and returning re-runs its history load.
function mountKeptAlive() {
  const shown = ref(true)
  const Elsewhere = defineComponent({ render: () => h("p", "elsewhere") })
  const Host = defineComponent({ setup: () => () => h(KeepAlive, null, [shown.value ? h(ResearchView) : h(Elsewhere)]) })
  const wrapper = mount(Host, { global: { provide: { [TOAST_KEY as symbol]: { addToast: mockAddToast } } } })
  async function leaveAndReturn() {
    shown.value = false
    await flushPromises()
    shown.value = true
    await flushPromises()
  }
  return { wrapper, leaveAndReturn }
}

async function ask(wrapper: ReturnType<typeof mount>, question: string) {
  await wrapper.find("textarea").setValue(question)
  await wrapper.findAll("button").find((b) => b.text() === "Start Research")!.trigger("click")
  await flushPromises()
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(),
}))

vi.mock("../src/modules/backend/backendClient", () => ({
  backendRegistry: { value: [] },
  mockResearchRun: vi.fn().mockResolvedValue({
    threadId: "t-1",
    answer: "Research findings about negligence elements.",
    citations: ["Case v. Case (2021)"],
  }),
}))

const mockAddToast = vi.fn()

function mountResearch() {
  return mount(ResearchView, {
    global: {
      provide: {
        [TOAST_KEY as symbol]: { addToast: mockAddToast },
      },
    },
  })
}

beforeEach(() => {
  // Every launch starts in local mode, where the fallback model is offered.
  backendMode.value = "ollama"
  vi.clearAllMocks()
  vi.mocked(listJobs).mockResolvedValue([])
  vi.mocked(listModels).mockResolvedValue({
    models: [{ id: "llama3.2", provider: "ollama", name: "Ollama · llama3.2", default: true }],
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("ResearchView", () => {
  it("renders page title", () => {
    const wrapper = mountResearch()
    expect(wrapper.find("h1").text()).toBe("Research Assistant")
  })

  it("starts with no research threads", () => {
    const wrapper = mountResearch()
    expect(wrapper.findAll("aside button").map((b) => b.text())).toEqual(["New Thread"])
  })

  it("renders workflow notes", () => {
    const wrapper = mountResearch()
    expect(wrapper.text()).toContain("Draft the request")
    expect(wrapper.text()).toContain("Review generated memo")
    expect(wrapper.text()).toContain("Return via history")
  })

  it("creates new thread on button click", async () => {
    const wrapper = mountResearch()
    const newThreadBtn = wrapper.findAll("button").find(
      (b) => b.text() === "New Thread",
    )
    await newThreadBtn!.trigger("click")
    expect(wrapper.text()).toContain("Untitled research thread")
  })

  it("switches active thread on click", async () => {
    const wrapper = mountResearch()
    const newThreadBtn = wrapper.findAll("button").find((b) => b.text() === "New Thread")!
    await newThreadBtn.trigger("click")
    await wrapper.get("textarea").setValue("First matter draft")
    await newThreadBtn.trigger("click")
    const threadButtons = wrapper.findAll("aside button")
    // Click the second thread
    await threadButtons[2].trigger("click")
    // Verify active styling — the second thread should have the active border
    expect(wrapper.findAll("aside button")[2].classes()).toContain("border-[var(--accent-500)]")
  })

  it("the active thread's border is not cancelled by a transparent one", async () => {
    const wrapper = mountResearch()
    const newThreadBtn = wrapper.findAll("button").find((b) => b.text() === "New Thread")!
    await newThreadBtn.trigger("click")
    await wrapper.get("textarea").setValue("First matter draft")
    await newThreadBtn.trigger("click")
    const threadButtons = wrapper.findAll("aside li > button")
    await threadButtons[1].trigger("click")
    expect(threadButtons[1].classes()).not.toContain("border-transparent")
  })

  it("inactive threads keep a transparent border", async () => {
    const wrapper = mountResearch()
    const newThreadBtn = wrapper.findAll("button").find((b) => b.text() === "New Thread")!
    await newThreadBtn.trigger("click")
    await wrapper.get("textarea").setValue("First matter draft")
    await newThreadBtn.trigger("click")
    const threadButtons = wrapper.findAll("aside li > button")
    await threadButtons[1].trigger("click")
    expect(threadButtons[0].classes()).toContain("border-transparent")
  })

  it("renders model selector with available models", () => {
    const wrapper = mountResearch()
    const select = wrapper.find("select")
    expect(select.exists()).toBe(true)
    expect(wrapper.text()).toContain("Ollama · llama3.2")
  })

  it("does not submit empty prompt", async () => {
    const wrapper = mountResearch()
    const submitBtn = wrapper.findAll("button").find(
      (b) => b.text() === "Start Research",
    )
    await submitBtn!.trigger("click")
    // No toast or message change expected
    expect(mockAddToast).not.toHaveBeenCalled()
  })

  it("shows a new thread as a draft", async () => {
    const wrapper = mountResearch()
    await wrapper.findAll("button").find((b) => b.text() === "New Thread")!.trigger("click")
    expect(wrapper.find("aside li").text()).toContain("Draft")
  })

  it("sends a question asked before any thread exists", async () => {
    const wrapper = mountResearch()
    await wrapper.find("textarea").setValue("Is a verbal contract binding?")
    await wrapper.findAll("button").find((b) => b.text() === "Start Research")!.trigger("click")
    expect(wrapper.text()).toContain("Is a verbal contract binding?")
  })

  it("renders API surface toggle button in a dev build", () => {
    const wrapper = mountResearch()
    expect(wrapper.text()).toContain("API surface")
  })

  it("hides the API surface toggle and hosted-models hint in a packaged build", () => {
    vi.stubEnv("DEV", false)
    const wrapper = mountResearch()
    expect(wrapper.text()).not.toContain("API surface")
    expect(wrapper.text()).not.toContain("Hosted models unlock")
  })

  it("preserves paragraph breaks in research memo messages via whitespace-pre-line", async () => {
    vi.mocked(listJobs).mockResolvedValue([storedResearch("job-p1", "Multi-paragraph question")])
    vi.mocked(pollResearchResult).mockResolvedValue({
      report_id: "job-p1",
      status: "completed",
      result: "Paragraph one.\n\nParagraph two.",
      sources: [],
    } as never)
    const wrapper = mountResearch()
    await flushPromises()
    const memoParagraph = wrapper.findAll(".message-assistant p").find((p) => p.text().includes("Paragraph one."))
    expect(memoParagraph).toBeDefined()
    expect(memoParagraph!.classes()).toContain("whitespace-pre-line")
  })

  it("renders research question textarea", () => {
    const wrapper = mountResearch()
    const textarea = wrapper.find("textarea")
    expect(textarea.exists()).toBe(true)
  })

  it("does not claim matter-library grounding and notes independent verification", () => {
    const wrapper = mountResearch()
    expect(wrapper.text().toLowerCase()).not.toContain("matter library")
    expect(wrapper.text()).not.toContain("Each response cites authority")
    expect(wrapper.text()).toContain("without live legal database access")
    expect(wrapper.text()).toContain("verify authorities independently")
  })

  it("renders a subtle Elefant link that opens https://elefant.legal via the opener", async () => {
    const wrapper = mountResearch()
    const link = wrapper.find('a[href="https://elefant.legal"]')
    expect(link.exists()).toBe(true)
    expect(link.text()).toBe("Elefant")
    await link.trigger("click")
    expect(openUrl).toHaveBeenCalledWith("https://elefant.legal")
  })

  it("restores research threads kept from an earlier session with their findings", async () => {
    vi.mocked(listJobs).mockResolvedValue([
      { id: "job-r1", type: "research", status: "completed", query: "Is a click-wrap NDA enforceable?", created_at: "2026-12-08T09:00:00+00:00", completed_at: "2026-12-08T09:01:00+00:00" },
    ])
    vi.mocked(pollResearchResult).mockResolvedValue({ report_id: "job-r1", status: "completed", result: "Yes, where assent is clear.", sources: [{ id: "s1", title: "Specht v Netscape" }] } as never)
    const wrapper = mountResearch()
    await flushPromises()

    expect(listJobs).toHaveBeenCalledWith("research")
    await wrapper.findAll("button").find((b) => b.text().includes("Is a click-wrap NDA enforceable?"))!.trigger("click")
    expect(wrapper.text()).toContain("Yes, where assent is clear.")
    expect(wrapper.text()).toContain("Specht v Netscape")
  })

  it("keeps a thread started while restored findings are still loading", async () => {
    const findings = deferred<never>()
    vi.mocked(listJobs).mockResolvedValue([storedResearch("job-r1", "Earlier question")])
    vi.mocked(pollResearchResult).mockReturnValue(findings.promise)
    const wrapper = mountResearch()
    await flushPromises()

    await wrapper.findAll("button").find((b) => b.text() === "New Thread")!.trigger("click")
    findings.resolve({ report_id: "job-r1", status: "completed", result: "Answer.", sources: [] } as never)
    await flushPromises()

    expect(wrapper.text()).toContain("Untitled research thread")
    expect(wrapper.text()).toContain("Earlier question")
  })

  it("keeps a running thread whose job the store has not listed yet when the view is shown again", async () => {
    vi.mocked(createResearchJob).mockResolvedValue({ report_id: "job-new", status: "queued" } as never)
    vi.mocked(waitForResearch).mockReturnValue(new Promise(() => {}))
    const { wrapper, leaveAndReturn } = mountKeptAlive()
    await flushPromises()
    await wrapper.findAll("button").find((b) => b.text() === "New Thread")!.trigger("click")
    await ask(wrapper, "Question still being researched")

    await leaveAndReturn()

    expect(wrapper.text()).toContain("Question still being researched")
  })

  it("keeps a follow-up on a restored thread in that thread, not as a second one", async () => {
    vi.mocked(listJobs).mockResolvedValue([storedResearch("job-r1", "Original question")])
    vi.mocked(pollResearchResult).mockResolvedValue({ report_id: "job-r1", status: "completed", result: "First answer.", sources: [] } as never)
    vi.mocked(createResearchJob).mockResolvedValue({ report_id: "job-r2", status: "queued" } as never)
    vi.mocked(waitForResearch).mockResolvedValue({ report_id: "job-r2", status: "completed", result: "Follow-up answer.", sources: [] } as never)
    const { wrapper, leaveAndReturn } = mountKeptAlive()
    await flushPromises()
    await wrapper.findAll("aside button").find((b) => b.text().includes("Original question"))!.trigger("click")
    await ask(wrapper, "Follow-up question")
    vi.mocked(listJobs).mockResolvedValue([storedResearch("job-r2", "Follow-up question"), storedResearch("job-r1", "Original question")])

    await leaveAndReturn()

    expect(wrapper.findAll("aside button").filter((b) => b.text().includes("Follow-up question"))).toHaveLength(0)
    expect(wrapper.text()).toContain("Follow-up answer.")
  })

  it("restores the other threads when one job's findings cannot be read", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.mocked(listJobs).mockResolvedValue([storedResearch("job-bad", "Unreadable question"), storedResearch("job-ok", "Readable question")])
    vi.mocked(pollResearchResult).mockImplementation(async (id) => {
      if (id === "job-bad") throw "malformed result"
      return { report_id: id, status: "completed", result: "Readable answer.", sources: [] } as never
    })
    const wrapper = mountResearch()
    await flushPromises()

    expect(wrapper.text()).toContain("Readable question")
    expect(wrapper.text()).toContain("Unreadable question")
    expect(wrapper.text()).toContain("Findings couldn't be loaded.")
    expect(logged).toHaveBeenCalledWith("Failed to load research findings for job job-bad:", "malformed result")
    logged.mockRestore()
  })
})

it("isolates unsent prompts and reuses an empty thread", async () => {
  const wrapper = mountResearch()
  await flushPromises()
  const newThread = wrapper.findAll("button").find((b) => b.text() === "New Thread")!
  await newThread.trigger("click")
  await newThread.trigger("click")
  expect(wrapper.findAll("aside li button")).toHaveLength(1)
  await wrapper.get("textarea").setValue("Private matter A")
  await newThread.trigger("click")
  expect(wrapper.get("textarea").element.value).toBe("")
  await wrapper.get("textarea").setValue("Private matter B")
  await wrapper.findAll("aside li button")[1].trigger("click")
  expect(wrapper.get("textarea").element.value).toBe("Private matter A")
  await wrapper.findAll("aside li button")[0].trigger("click")
  expect(wrapper.get("textarea").element.value).toBe("Private matter B")
  wrapper.unmount()
})

it("replaces the running summary with the Tauri failure reason", async () => {
  vi.mocked(createResearchJob).mockRejectedValueOnce("Ollama unavailable")
  const wrapper = mountResearch()
  await flushPromises()
  await ask(wrapper, "A failed question")
  expect(wrapper.get("aside li button").text()).toContain("Research failed: Ollama unavailable")
  expect(wrapper.text()).not.toContain("Research underway")
  wrapper.unmount()
})

it("renders ModelDriftBanner on advisory, refreshes on focus, and submits chosen model", async () => {
  invalidateModels()
  vi.mocked(listModels)
    .mockResolvedValueOnce({
      models: [{ id: "llama3.2:latest", provider: "ollama", name: "llama3.2:latest", default: true }],
      advisory: {
        kind: "outdated_or_small",
        message: "Pull qwen3:8b for stronger legal reasoning.",
        pull_command: "ollama pull qwen3:8b",
      },
    })
    .mockResolvedValueOnce({
      models: [
        { id: "llama3.2:latest", provider: "ollama", name: "llama3.2:latest", default: false },
        { id: "qwen3:8b", provider: "ollama", name: "qwen3:8b", default: true },
      ],
      advisory: { kind: "none", message: "", pull_command: "" },
    })
  vi.mocked(createResearchJob).mockResolvedValue({ report_id: "job-m1", status: "queued" } as never)
  vi.mocked(waitForResearch).mockResolvedValue({ report_id: "job-m1", status: "completed", result: "Answer.", sources: [] } as never)

  const wrapper = mountResearch()
  await flushPromises()

  expect(wrapper.find('[data-testid="model-drift-banner"]').exists()).toBe(true)
  expect(wrapper.get('[data-testid="model-drift-command"]').text()).toBe("ollama pull qwen3:8b")

  // Simulate user pulling qwen3:8b in terminal and returning focus to Rumble.
  window.dispatchEvent(new Event("focus"))
  await flushPromises()

  expect(listModels).toHaveBeenCalledTimes(2)
  expect(wrapper.find('[data-testid="model-drift-banner"]').exists()).toBe(false)

  await wrapper.get('[data-testid="model-selector-select"]').setValue("qwen3:8b")
  await ask(wrapper, "What is the limitation period?")

  expect(createResearchJob).toHaveBeenCalledWith({
    question: "What is the limitation period?",
    model: "qwen3:8b",
  })
  wrapper.unmount()
})
