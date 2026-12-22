// ABOUTME: Tests for review .docx margin-comment export in sidecar.ts and DocumentReviewView.vue.
// ABOUTME: Covers IPC headers, comment count reporting, Open in Word path pinning, and non-.docx gating.

import { mount, flushPromises } from "@vue/test-utils"
import { invoke } from "@tauri-apps/api/core"
import DocumentReviewView from "../src/views/DocumentReviewView.vue"
import { TOAST_KEY } from "../src/composables/toast"
import {
  createChat,
  createReviewJob,
  exportReviewDocx,
  extractDocument,
  listReviewSessions,
  MAX_UPLOAD_MB,
  seedContext,
  waitForJob,
} from "../src/api/sidecar"

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}))

vi.mock("../src/api/sidecar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/sidecar")>()
  return {
    ...actual,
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
    exportReviewDocx: vi.fn(actual.exportReviewDocx),
  }
})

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

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"

beforeEach(async () => {
  vi.clearAllMocks()
  const actual = await vi.importActual<typeof import("../src/api/sidecar")>("../src/api/sidecar")
  vi.mocked(exportReviewDocx).mockImplementation(actual.exportReviewDocx)
  vi.mocked(invoke).mockImplementation(async (cmd) => {
    if (cmd === "get_backend_mode") return "ollama"
    if (cmd === "export_review_docx") {
      return { saved: true, commentsAdded: 3, anchoredCount: 2, fallbackCount: 1 }
    }
    return undefined
  })
  vi.mocked(listReviewSessions).mockResolvedValue([])
  vi.mocked(extractDocument).mockResolvedValue("1. Scope.\n2. Unlimited liability.")
  vi.mocked(createReviewJob).mockResolvedValue({ job_id: "review-job-1" } as never)
  vi.mocked(waitForJob).mockResolvedValue({
    status: "completed",
    result: {
      summary: "Found two issues.",
      issues: [
        { kind: "risk", message: "Liability is uncapped.", location: "Clause 2", suggestion: "Cap at fees." },
      ],
    },
  } as never)
  vi.mocked(createChat).mockResolvedValue({ id: "chat-1" } as never)
  vi.mocked(seedContext).mockResolvedValue({ id: "msg-1" } as never)
})

describe("exportReviewDocx helper", () => {
  it("sends raw .docx bytes with percent-encoded filename and job id headers", async () => {
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04])
    const result = await exportReviewDocx({
      filename: "合同.docx",
      bytes,
      jobId: "job-7",
      author: "Legal Team",
    })

    expect(result).toEqual({ saved: true, commentsAdded: 3, anchoredCount: 2, fallbackCount: 1 })
    expect(invoke).toHaveBeenCalledWith("export_review_docx", bytes, {
      headers: {
        "X-Rumble-Filename": "%E5%90%88%E5%90%8C.docx",
        "X-Rumble-Job-Id": "job-7",
        "X-Rumble-Author": "Legal%20Team",
      },
    })
  })

  it("refuses files over the upload limit before calling invoke", async () => {
    const oversized = { byteLength: MAX_UPLOAD_MB * 1024 * 1024 + 1 } as Uint8Array
    await expect(
      exportReviewDocx({ filename: "huge.docx", bytes: oversized, jobId: "job-1" }),
    ).rejects.toBe(`huge.docx is larger than the ${MAX_UPLOAD_MB} MB upload limit.`)
    expect(invoke).not.toHaveBeenCalled()
  })
})

describe("DocumentReviewView margin-comments export", () => {
  it("stores original .docx bytes in memory, exports via export_review_docx, reports counts, and opens via host-pinned open_exported_docx", async () => {
    const wrapper = mountReview()
    const docxBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])
    const file = new File([docxBytes], "Master Services Agreement.docx", { type: DOCX_MIME })

    await uploadFile(wrapper, file)

    const exportBtn = wrapper.get('[data-testid="export-margin-comments"]')
    expect(exportBtn.text()).toBe("Export with Margin Comments")
    expect(exportBtn.attributes("disabled")).toBeUndefined()
    expect(wrapper.find('[data-testid="open-in-word"]').exists()).toBe(false)

    vi.mocked(invoke).mockClear()
    await exportBtn.trigger("click")
    await flushPromises()

    expect(invoke).toHaveBeenCalledTimes(1)
    const [cmd, sentBytes, options] = vi.mocked(invoke).mock.calls[0]
    expect(cmd).toBe("export_review_docx")
    expect(sentBytes).toBeInstanceOf(Uint8Array)
    expect(Array.from(sentBytes as Uint8Array)).toEqual(Array.from(docxBytes))
    expect(options).toEqual({
      headers: {
        "X-Rumble-Filename": "Master%20Services%20Agreement.docx",
        "X-Rumble-Job-Id": "review-job-1",
      },
    })

    const expectedSummary = "Exported 3 margin comments (2/3 anchored, 1 at start of document)."
    expect(wrapper.get('[data-testid="review-export-status"]').text()).toBe(expectedSummary)
    expect(mockAddToast).toHaveBeenCalledWith(expectedSummary, "success")

    // Open in Word uses the pathless host-pinned command.
    vi.mocked(invoke).mockClear()
    const openBtn = wrapper.get('[data-testid="open-in-word"]')
    expect(openBtn.text()).toBe("Open in Word")
    await openBtn.trigger("click")
    await flushPromises()

    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith("open_exported_docx")
  })

  it("formats fully anchored and zero-comment exports cleanly", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "get_backend_mode") return "ollama"
      if (cmd === "export_review_docx") {
        return { saved: true, commentsAdded: 1, anchoredCount: 1, fallbackCount: 0 }
      }
      return undefined
    })

    const wrapper = mountReview()
    await uploadFile(wrapper, new File([new Uint8Array([1, 2, 3])], "nda.docx", { type: DOCX_MIME }))

    await wrapper.get('[data-testid="export-margin-comments"]').trigger("click")
    await flushPromises()
    expect(wrapper.get('[data-testid="review-export-status"]').text()).toBe(
      "Exported 1 margin comment (1/1 anchored).",
    )

    vi.mocked(invoke).mockResolvedValueOnce({
      saved: true,
      commentsAdded: 0,
      anchoredCount: 0,
      fallbackCount: 0,
    })
    await wrapper.get('[data-testid="export-margin-comments"]').trigger("click")
    await flushPromises()
    expect(wrapper.get('[data-testid="review-export-status"]').text()).toBe(
      "Exported Word copy with 0 margin comments (no findings to annotate).",
    )
  })

  it("does not toast success or reveal Open in Word when the save dialog is cancelled", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "get_backend_mode") return "ollama"
      if (cmd === "export_review_docx") {
        return { saved: false, commentsAdded: 0, anchoredCount: 0, fallbackCount: 0 }
      }
      return undefined
    })

    const wrapper = mountReview()
    await uploadFile(wrapper, new File([new Uint8Array([1, 2])], "nda.docx", { type: DOCX_MIME }))
    mockAddToast.mockClear()

    await wrapper.get('[data-testid="export-margin-comments"]').trigger("click")
    await flushPromises()

    expect(mockAddToast).not.toHaveBeenCalled()
    expect(wrapper.find('[data-testid="open-in-word"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="review-export-status"]').exists()).toBe(false)
  })

  it("surfaces errors in a toast when export_review_docx or open_exported_docx rejects", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "get_backend_mode") return "ollama"
      if (cmd === "export_review_docx") throw "This Word file could not be read."
      return undefined
    })

    const wrapper = mountReview()
    await uploadFile(wrapper, new File([new Uint8Array([1, 2])], "bad.docx", { type: DOCX_MIME }))
    mockAddToast.mockClear()

    await wrapper.get('[data-testid="export-margin-comments"]').trigger("click")
    await flushPromises()

    expect(mockAddToast).toHaveBeenCalledWith("This Word file could not be read.", "error")
    expect(wrapper.find('[data-testid="open-in-word"]').exists()).toBe(false)

    // Now succeed export, then fail Open in Word
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "export_review_docx") {
        return { saved: true, commentsAdded: 2, anchoredCount: 2, fallbackCount: 0 }
      }
      if (cmd === "open_exported_docx") throw "The exported Word document could not be found."
      return "ollama"
    })
    await wrapper.get('[data-testid="export-margin-comments"]').trigger("click")
    await flushPromises()

    mockAddToast.mockClear()
    await wrapper.get('[data-testid="open-in-word"]').trigger("click")
    await flushPromises()
    expect(mockAddToast).toHaveBeenCalledWith("The exported Word document could not be found.", "error")
  })

  it("disables margin-comments export with a clear explanation for .pdf and .txt files", async () => {
    const wrapper = mountReview()

    for (const [name, mime] of [
      ["contract.pdf", "application/pdf"],
      ["notes.txt", "text/plain"],
    ]) {
      await uploadFile(wrapper, new File(["Clause one."], name, { type: mime }))
      const exportBtn = wrapper.get('[data-testid="export-margin-comments"]')
      expect(exportBtn.attributes("disabled")).toBeDefined()
      expect(wrapper.get('[data-testid="review-export-hint"]').text()).toContain("Word (.docx) files only")
    }
  })

  it("disables export while a .docx review is still running", async () => {
    vi.mocked(waitForJob).mockReturnValue(new Promise(() => {}))
    const wrapper = mountReview()
    await uploadFile(wrapper, new File([new Uint8Array([1, 2])], "pending.docx", { type: DOCX_MIME }))

    const exportBtn = wrapper.get('[data-testid="export-margin-comments"]')
    expect(exportBtn.attributes("disabled")).toBeDefined()
    expect(wrapper.get('[data-testid="review-export-hint"]').text()).toContain("initial review is complete")
  })

  it("disables export with a re-upload explanation for a restored .docx session without source bytes", async () => {
    vi.mocked(listReviewSessions).mockResolvedValue([
      {
        job_id: "saved-job-1",
        status: "completed",
        text: "Clause 1.",
        chat_id: null,
        file: {
          id: "saved-file-1",
          name: "Restored Agreement.docx",
          size: 4096,
          lastReviewedAt: "2026-12-20T09:00:00Z",
        },
      },
    ])

    const wrapper = mountReview()
    await flushPromises()

    const sessionBtn = wrapper.findAll("button").find((b) => b.text().includes("Restored Agreement.docx"))!
    await sessionBtn.trigger("click")
    await flushPromises()

    const exportBtn = wrapper.get('[data-testid="export-margin-comments"]')
    expect(exportBtn.attributes("disabled")).toBeDefined()
    expect(wrapper.get('[data-testid="review-export-hint"]').text()).toContain("Re-upload this .docx file")
  })

  it("shows Open in Word only for the session whose file was last exported", async () => {
    vi.mocked(createReviewJob)
      .mockResolvedValueOnce({ job_id: "job-a" } as never)
      .mockResolvedValueOnce({ job_id: "job-b" } as never)

    const wrapper = mountReview()
    await uploadFile(wrapper, new File([new Uint8Array([1, 2])], "first.docx", { type: DOCX_MIME }))
    await wrapper.get('[data-testid="export-margin-comments"]').trigger("click")
    await flushPromises()
    expect(wrapper.find('[data-testid="open-in-word"]').exists()).toBe(true)

    await uploadFile(wrapper, new File([new Uint8Array([3, 4])], "second.docx", { type: DOCX_MIME }))
    expect(wrapper.find('[data-testid="open-in-word"]').exists()).toBe(false)

    // Returning to first.docx restores Open in Word because it is still the host-pinned file.
    const firstBtn = wrapper.findAll("button").find((b) => b.text().includes("first.docx"))!
    await firstBtn.trigger("click")
    await flushPromises()
    expect(wrapper.find('[data-testid="open-in-word"]').exists()).toBe(true)
  })
})
