// ABOUTME: Tests for TranslationView.vue component.
// ABOUTME: Covers language selection, translation execution, job history, loading states.

import { mount } from "@vue/test-utils"
import TranslationView from "../src/views/TranslationView.vue"
import { TOAST_KEY } from "../src/composables/toast"
import { backendMode } from "../src/composables/backendMode"
import { flushPromises } from "@vue/test-utils"
import { getJobResult, listJobs } from "../src/api/sidecar"

vi.mock("../src/api/sidecar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api/sidecar")>()),
  listJobs: vi.fn(),
  getJobResult: vi.fn(),
}))

vi.mock("../src/modules/backend/backendClient", () => ({
  backendRegistry: { value: [] },
  mockTranslationRun: vi.fn().mockResolvedValue({
    jobId: "job-123",
    translatedText: "[Mock translation fr→en] Test text",
  }),
}))

const mockAddToast = vi.fn()

function mountTranslation() {
  return mount(TranslationView, {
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

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("TranslationView", () => {
  it("renders page title", () => {
    const wrapper = mountTranslation()
    expect(wrapper.find("h1").text()).toBe("Translation")
  })

  it("renders only the target language selector without inert source or model controls", () => {
    const wrapper = mountTranslation()
    const selects = wrapper.findAll("select")
    expect(selects).toHaveLength(1)
    expect(wrapper.text()).toContain("Target language")
    expect(wrapper.text()).not.toContain("Source language")
    expect(wrapper.text()).not.toContain("Elefant Legal Blend")
  })

  it("renders translate button", () => {
    const wrapper = mountTranslation()
    expect(wrapper.text()).toContain("Translate")
  })

  it("renders job history in sidebar", () => {
    const wrapper = mountTranslation()
    expect(wrapper.text()).toContain("→ EN")
    expect(wrapper.text()).not.toContain("FR → EN")
  })

  it("labels each history row with the target language alone, never a source language", () => {
    const wrapper = mountTranslation()
    const labels = wrapper.findAll("li button > div > span:first-child").map(span => span.text())
    expect(labels.length).toBeGreaterThan(0)
    expect(labels.every(label => /^→ [A-Z]{2}$/.test(label))).toBe(true)
  })

  it("the active job's border is not cancelled by a transparent one", () => {
    const wrapper = mountTranslation()
    const active = wrapper.findAll("aside li > button").find((b) => b.classes().includes("border-[var(--accent-500)]"))
    expect(active?.classes()).not.toContain("border-transparent")
  })

  it("populates editor from initial job", () => {
    const wrapper = mountTranslation()
    // The initial job's input text should appear in the source textarea
    const textareas = wrapper.findAll("textarea")
    const sourceTextarea = textareas[0]
    expect(sourceTextarea.element.value).toContain("Veuillez confirmer")
  })

  it("does not translate with empty source text", async () => {
    const wrapper = mountTranslation()
    // Clear the source text
    const textareas = wrapper.findAll("textarea")
    await textareas[0].setValue("")

    const translateBtn = wrapper.findAll("button").find(
      (b) => b.text() === "Translate",
    )
    await translateBtn!.trigger("click")
    expect(mockAddToast).not.toHaveBeenCalled()
  })

  it("renders draft quality badge", () => {
    const wrapper = mountTranslation()
    expect(wrapper.text()).toContain("Draft Quality")
  })

  it("renders workflow tips", () => {
    const wrapper = mountTranslation()
    expect(wrapper.text()).toContain("Translation history")
  })

  it("renders API surface toggle", () => {
    const wrapper = mountTranslation()
    expect(wrapper.text()).toContain("API surface")
  })

  it("renders translation notes", () => {
    const wrapper = mountTranslation()
    expect(wrapper.text()).toContain("terminology varies across jurisdictions")
  })

  it("restores translations kept by the sidecar into the history list", async () => {
    vi.mocked(listJobs).mockResolvedValue([
      { id: "job-t1", type: "translate", status: "completed", query: "Le contrat est résilié.", created_at: "2026-12-08T09:00:00+00:00" },
    ])
    vi.mocked(getJobResult).mockResolvedValue({ id: "job-t1", status: "completed", result: { translated_text: "The contract is terminated." } } as never)
    vi.stubGlobal("confirm", () => true)  // the sample entry's text is in the editor
    const wrapper = mountTranslation()
    await flushPromises()

    expect(listJobs).toHaveBeenCalledWith("translate")
    await wrapper.findAll("button").find((b) => b.text().includes("Le contrat est résilié."))!.trigger("click")
    expect((wrapper.findAll("textarea").at(-1)!.element as HTMLTextAreaElement).value).toBe("The contract is terminated.")
  })

  it("keeps the chosen target language when a restored translation is opened", async () => {
    vi.mocked(listJobs).mockResolvedValue([
      { id: "job-t1", type: "translate", status: "completed", query: "Le contrat est résilié.", created_at: "2026-12-08T09:00:00+00:00" },
    ])
    vi.mocked(getJobResult).mockResolvedValue({ id: "job-t1", status: "completed", result: { translated_text: "The contract is terminated." } } as never)
    vi.stubGlobal("confirm", () => true)
    const wrapper = mountTranslation()
    await flushPromises()
    await wrapper.find("select").setValue("de")

    const restored = wrapper.findAll("aside button").find((b) => b.text().includes("Le contrat est résilié."))!
    await restored.trigger("click")

    expect((wrapper.find("select").element as HTMLSelectElement).value).toBe("de")
    expect(restored.text()).not.toContain("→")
  })

  it("lists restored translations above the sample entry", async () => {
    vi.mocked(listJobs).mockResolvedValue([
      { id: "job-t1", type: "translate", status: "completed", query: "Le contrat est résilié.", created_at: "2026-12-08T09:00:00+00:00" },
    ])
    vi.mocked(getJobResult).mockResolvedValue({ id: "job-t1", status: "completed", result: { translated_text: "The contract is terminated." } } as never)
    const wrapper = mountTranslation()
    await flushPromises()

    const history = wrapper.findAll("aside li button").map((b) => b.text())
    expect(history[0]).toContain("Le contrat est résilié.")
    expect(history[1]).toContain("Veuillez confirmer")
  })

  it("restores the other translations when one job's result cannot be read", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.mocked(listJobs).mockResolvedValue([
      { id: "job-bad", type: "translate", status: "completed", query: "Texte illisible.", created_at: "2026-12-08T09:00:00+00:00" },
      { id: "job-ok", type: "translate", status: "completed", query: "Texte lisible.", created_at: "2026-12-08T08:00:00+00:00" },
    ])
    vi.mocked(getJobResult).mockImplementation(async (id) => {
      if (id === "job-bad") throw "job not found"
      return { id, status: "completed", result: { translated_text: "Readable text." } } as never
    })
    const wrapper = mountTranslation()
    await flushPromises()

    expect(wrapper.text()).toContain("Texte illisible.")
    expect(wrapper.text()).toContain("Texte lisible.")
    expect(logged).toHaveBeenCalledWith("Failed to load translation for job job-bad:", "job not found")
    logged.mockRestore()
  })
})
