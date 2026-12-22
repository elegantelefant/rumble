// ABOUTME: Tests for DocumentReviewView.vue's file intake via extractDocument.
// ABOUTME: Covers routing every upload through extraction and surfacing its error message.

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

async function uploadFile(wrapper: ReturnType<typeof mountReview>, file: File) {
  const input = wrapper.find('input[type="file"]')
  Object.defineProperty(input.element, "files", { value: [file], configurable: true })
  await input.trigger("change")
  await flushPromises()
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe("DocumentReviewView file intake", () => {
  it("sends the uploaded file through extractDocument", async () => {
    vi.mocked(extractDocument).mockResolvedValue("Clause one.")
    vi.mocked(createReviewJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      result: { summary: "Summary.", issues: [] },
    } as never)

    const wrapper = mountReview()
    const file = new File(["Clause one."], "contract.pdf", { type: "application/pdf" })
    await uploadFile(wrapper, file)

    expect(extractDocument).toHaveBeenCalledWith(file)
  })

  it("shows the extraction error's message in a toast", async () => {
    vi.mocked(extractDocument).mockRejectedValue(
      "No text found in this PDF. It may be a scan or image-only document.",
    )

    const wrapper = mountReview()
    const file = new File(["scanned bytes"], "scan.pdf", { type: "application/pdf" })
    await uploadFile(wrapper, file)

    expect(mockAddToast).toHaveBeenCalledWith(
      "No text found in this PDF. It may be a scan or image-only document.",
      "error",
    )
    expect(createReviewJob).not.toHaveBeenCalled()
  })

  it("resets the file input's value after handling a selection", async () => {
    vi.mocked(extractDocument).mockResolvedValue("Clause one.")
    vi.mocked(createReviewJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      result: { summary: "Summary.", issues: [] },
    } as never)

    const wrapper = mountReview()
    const file = new File(["Clause one."], "contract.pdf", { type: "application/pdf" })
    const input = wrapper.find('input[type="file"]')

    const valueSetter = vi.fn()
    Object.defineProperty(input.element, "value", {
      get: () => "",
      set: valueSetter,
      configurable: true,
    })

    await uploadFile(wrapper, file)

    expect(valueSetter).toHaveBeenCalledWith("")
  })

  it("shows a clear toast when an unsupported file type is selected or dropped", async () => {
    const wrapper = mountReview()
    const badFile = new File(["legacy word"], "agreement.doc", { type: "application/msword" })
    await uploadFile(wrapper, badFile)

    expect(extractDocument).not.toHaveBeenCalled()
    expect(mockAddToast).toHaveBeenCalledWith(
      "Unsupported file type (agreement.doc). Please upload PDF, DOCX, or TXT files.",
      "error",
    )
  })

  it("uses distinct active and inactive session border classes without colliding", async () => {
    vi.mocked(extractDocument).mockResolvedValue("Clause one.")
    vi.mocked(createReviewJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockReturnValue(new Promise(() => {}))

    const wrapper = mountReview()
    await uploadFile(wrapper, new File(["a"], "first.txt", { type: "text/plain" }))
    await uploadFile(wrapper, new File(["b"], "second.txt", { type: "text/plain" }))

    const buttons = wrapper.findAll("ul li > button")
    const active = buttons.find((b) => b.text().includes("second.txt"))!
    const inactive = buttons.find((b) => b.text().includes("first.txt"))!
    expect(active.classes()).toContain("border-[var(--accent-500)]")
    expect(active.classes()).not.toContain("border-[var(--primary-300)]")
    expect(inactive.classes()).toContain("border-[var(--primary-300)]")
    expect(inactive.classes()).not.toContain("border-[var(--accent-500)]")
  })
})
