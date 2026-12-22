// ABOUTME: Tests for DocumentReviewView.vue initial-review triggering and retry.
// ABOUTME: Covers single-fire on upload and retry after a failed review.

import { mount, flushPromises } from "@vue/test-utils"
import DocumentReviewView from "../src/views/DocumentReviewView.vue"
import { TOAST_KEY } from "../src/composables/toast"
import {
  createChat,
  createReviewJob,
  extractDocument,
  getChat,
  seedContext,
  sendMessage,
  waitForJob,
} from "../src/api/sidecar"

// The view reads the backend mode on mount; the host answers local.
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => "ollama"),
}))

vi.mock("../src/api/sidecar", () => ({
  listModels: vi.fn().mockResolvedValue({ models: [] }),
  listReviewSessions: vi.fn().mockResolvedValue([]),
  createChat: vi.fn(),
  getChat: vi.fn(),
  createReviewJob: vi.fn(),
  extractDocument: vi.fn(),
  seedContext: vi.fn(),
  sendMessage: vi.fn(),
  streamMessage: vi.fn(),
  waitForJob: vi.fn(),
}))

const mockAddToast = vi.fn()

function mountReview() {
  return mount(DocumentReviewView, {
    global: {
      provide: { [TOAST_KEY as symbol]: { addToast: mockAddToast } },
    },
  })
}

async function uploadFile(wrapper: ReturnType<typeof mountReview>, content = "clause one") {
  const file = new File([content], "contract.txt", { type: "text/plain" })
  const input = wrapper.find('input[type="file"]')
  Object.defineProperty(input.element, "files", { value: [file], configurable: true })
  await input.trigger("change")
  await flushPromises()
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(extractDocument).mockResolvedValue("clause one\nclause two")
})

describe("DocumentReviewView initial review", () => {
  it("shows a 10 byte upload as 10.0 B in the session list and header", async () => {
    vi.mocked(createReviewJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockReturnValue(new Promise(() => {}))

    const wrapper = mountReview()
    await uploadFile(wrapper, "0123456789")

    const sessionButton = wrapper.findAll("button").find((button) => button.text().includes("contract.txt"))
    expect(sessionButton?.text()).toContain("10.0 B")
    const sessionHeader = wrapper.findAll("header").find((header) => header.text().includes("contract.txt"))
    expect(sessionHeader?.text()).toContain("10.0 B")
    wrapper.unmount()
  })

  it("triggers exactly one review job on upload", async () => {
    vi.mocked(createReviewJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      result: { summary: "Summary.", issues: [] },
    } as never)
    vi.mocked(createChat).mockResolvedValue({ id: "chat-1" } as never)
    vi.mocked(sendMessage).mockResolvedValue(undefined as never)

    const wrapper = mountReview()
    await uploadFile(wrapper)

    expect(createReviewJob).toHaveBeenCalledTimes(1)
  })

  it("retries the review when a failed session is reopened", async () => {
    vi.mocked(createReviewJob).mockRejectedValueOnce(new Error("backend down"))

    const wrapper = mountReview()
    await uploadFile(wrapper)

    expect(createReviewJob).toHaveBeenCalledTimes(1)
    expect(mockAddToast).toHaveBeenCalledWith(
      "Failed to start initial review: backend down",
      "error",
    )

    // Second attempt succeeds
    vi.mocked(createReviewJob).mockResolvedValue({ job_id: "job-2" } as never)
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      result: { summary: "Recovered summary.", issues: [] },
    } as never)
    vi.mocked(createChat).mockResolvedValue({ id: "chat-2" } as never)
    vi.mocked(sendMessage).mockResolvedValue(undefined as never)

    // Reopen the session from the sessions list
    const sessionBtn = wrapper.findAll("button").find((b) => b.text().includes("contract.txt"))
    expect(sessionBtn).toBeDefined()
    await sessionBtn!.trigger("click")
    await flushPromises()

    expect(createReviewJob).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain("Recovered summary.")
  })

  it("keeps prior messages after a failed review", async () => {
    vi.mocked(createReviewJob).mockRejectedValue(new Error("backend down"))

    const wrapper = mountReview()
    await uploadFile(wrapper)

    expect(wrapper.text()).toContain("Initial review failed")
  })
})

for (const failure of ["create", "seed"] as const) {
  it(`keeps completed findings and retries only chat after ${failure} fails`, async () => {
    vi.mocked(createReviewJob).mockResolvedValue({ job_id: "review-1" } as never)
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed", result: { summary: "Review findings", issues: [{ kind: "risk", message: "Uncapped liability" }] },
    } as never)
    vi.mocked(createChat).mockResolvedValue({ id: "chat-1" })
    vi.mocked(getChat).mockResolvedValue({ id: "chat-1", messages: [] } as never)
    vi.mocked(seedContext).mockResolvedValue({ id: "context" } as never)
    if (failure === "create") vi.mocked(createChat).mockRejectedValueOnce("Chat offline")
    else vi.mocked(seedContext).mockRejectedValueOnce("Chat offline")
    const wrapper = mountReview()
    await uploadFile(wrapper)
    expect(wrapper.text()).toContain("Initial review complete")
    expect(wrapper.text()).toContain("Uncapped liability")
    expect(wrapper.get('[role="alert"]').text()).toContain("Chat offline")
    expect(wrapper.text()).not.toContain("Initial review failed")
    expect(wrapper.get('button[type="submit"]').attributes("disabled")).toBeDefined()
    await wrapper.findAll("button").find((b) => b.text().includes("contract.txt"))!.trigger("click")
    expect(createReviewJob).toHaveBeenCalledOnce()
    await wrapper.findAll("button").find((b) => b.text() === "Retry chat")!.trigger("click")
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.get('button[type="submit"]').attributes("disabled")).toBeUndefined()
    expect(createReviewJob).toHaveBeenCalledOnce()
    expect(waitForJob).toHaveBeenCalledOnce()
    expect(createChat).toHaveBeenCalledTimes(failure === "create" ? 2 : 1)
    expect(wrapper.findAll("p").filter((p) => p.text().includes("Uncapped liability"))).toHaveLength(1)
    wrapper.unmount()
  })
}
