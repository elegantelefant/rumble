// ABOUTME: Tests for ResearchView.vue component.
// ABOUTME: Covers thread management, prompt submission, status changes, model selection.

import { mount } from "@vue/test-utils"
import { openUrl } from "@tauri-apps/plugin-opener"
import ResearchView from "../src/views/ResearchView.vue"
import { TOAST_KEY } from "../src/composables/toast"
import { backendMode } from "../src/composables/backendMode"
import { flushPromises } from "@vue/test-utils"
import { listJobs, pollResearchResult } from "../src/api/sidecar"

vi.mock("../src/api/sidecar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api/sidecar")>()),
  listJobs: vi.fn(),
  pollResearchResult: vi.fn(),
}))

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
})

describe("ResearchView", () => {
  it("renders page title", () => {
    const wrapper = mountResearch()
    expect(wrapper.find("h1").text()).toBe("Research Assistant")
  })

  it("renders initial threads in sidebar", () => {
    const wrapper = mountResearch()
    expect(wrapper.text()).toContain("Tax compliance for SaaS contracts")
    expect(wrapper.text()).toContain("GDPR data retention checklist")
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
    const threadButtons = wrapper.findAll("aside button")
    // Click the second thread
    await threadButtons[1].trigger("click")
    // Verify active styling — the second thread should have the active border
    expect(threadButtons[1].classes()).toContain("border-[var(--accent-500)]")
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

  it("shows thread status badges", () => {
    const wrapper = mountResearch()
    expect(wrapper.text()).toContain("Complete")
    expect(wrapper.text()).toContain("In Progress")
  })

  it("renders API surface toggle button", () => {
    const wrapper = mountResearch()
    expect(wrapper.text()).toContain("API surface")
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
})
