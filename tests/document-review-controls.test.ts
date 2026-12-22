// ABOUTME: Tests for which controls DocumentReviewView.vue shows a user.
// ABOUTME: Covers the dev-only API surface toggle and the absence of dead session buttons.

import { mount, flushPromises } from "@vue/test-utils"
import DocumentReviewView from "../src/views/DocumentReviewView.vue"
import { TOAST_KEY } from "../src/composables/toast"
import { createReviewJob, extractDocument, waitForJob } from "../src/api/sidecar"

// The view reads the backend mode on mount; the host answers local.
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => "ollama"),
}))

vi.mock("../src/api/sidecar", () => ({
  listModels: vi.fn().mockResolvedValue({ models: [] }),
  listReviewSessions: vi.fn().mockResolvedValue([]),
  createChat: vi.fn(),
  createReviewJob: vi.fn(),
  extractDocument: vi.fn(),
  sendMessage: vi.fn(),
  streamMessage: vi.fn(),
  waitForJob: vi.fn(),
}))

function mountReview() {
  return mount(DocumentReviewView, {
    global: {
      provide: { [TOAST_KEY as symbol]: { addToast: vi.fn() } },
    },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(extractDocument).mockResolvedValue("clause one")
  vi.mocked(createReviewJob).mockResolvedValue({ job_id: "job-1" } as never)
  vi.mocked(waitForJob).mockReturnValue(new Promise(() => {}))
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("DocumentReviewView controls", () => {
  it("shows the API surface toggle in a dev build", () => {
    expect(mountReview().text()).toContain("API surface")
  })

  it("hides the API surface toggle in a packaged build", () => {
    vi.stubEnv("DEV", false)
    expect(mountReview().text()).not.toContain("API surface")
  })

  it("has no Export Session button on an open session", async () => {
    const wrapper = mountReview()
    const file = new File(["clause one"], "contract.txt", { type: "text/plain" })
    const input = wrapper.find('input[type="file"]')
    Object.defineProperty(input.element, "files", { value: [file], configurable: true })
    await input.trigger("change")
    await flushPromises()
    expect(wrapper.text()).toContain("contract.txt")
    expect(wrapper.text()).not.toContain("Export Session")
  })
})
