// ABOUTME: Tests for ResearchView.vue component.
// ABOUTME: Covers thread management, prompt submission, status changes, model selection.

import { mount } from "@vue/test-utils"
import ResearchView from "../src/views/ResearchView.vue"
import { TOAST_KEY } from "../src/composables/toast"
import { backendMode } from "../src/composables/backendMode"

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
    await newThreadBtn.trigger("click")
    const threadButtons = wrapper.findAll("aside button")
    // Click the second thread
    await threadButtons[2].trigger("click")
    // Verify active styling — the second thread should have the active border
    expect(wrapper.findAll("aside button")[2].classes()).toContain("border-[var(--accent-500)]")
  })

  it("renders model selector with available models", () => {
    const wrapper = mountResearch()
    const select = wrapper.find("select")
    expect(select.exists()).toBe(true)
    expect(wrapper.text()).toContain("Elefant Legal Blend")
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

  it("hides the API surface toggle in a packaged build", () => {
    vi.stubEnv("DEV", false)
    const wrapper = mountResearch()
    expect(wrapper.text()).not.toContain("API surface")
  })

  it("renders research question textarea", () => {
    const wrapper = mountResearch()
    const textarea = wrapper.find("textarea")
    expect(textarea.exists()).toBe(true)
  })
})
