// ABOUTME: Tests for TranslationView.vue component.
// ABOUTME: Covers language selection, translation execution, job history, loading states.

import { mount } from "@vue/test-utils"
import TranslationView from "../src/views/TranslationView.vue"
import { TOAST_KEY } from "../src/composables/toast"
import { backendMode } from "../src/composables/backendMode"
import { invalidateModels } from "../src/composables/models"
import { flushPromises } from "@vue/test-utils"
import { getJobResult, listJobs, listModels, translate } from "../src/api/sidecar"

vi.mock("../src/api/sidecar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api/sidecar")>()),
  listJobs: vi.fn(),
  listModels: vi.fn(),
  getJobResult: vi.fn(),
  translate: vi.fn(),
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
  // Every launch starts in local mode.
  backendMode.value = "ollama"
  invalidateModels()
  vi.clearAllMocks()
  vi.mocked(listJobs).mockResolvedValue([])
  vi.mocked(listModels).mockResolvedValue({ models: [] })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe("TranslationView", () => {
  it("renders page title", () => {
    const wrapper = mountTranslation()
    expect(wrapper.find("h1").text()).toBe("Translation")
  })

  it("renders target language and wired model selectors without inert source language control", () => {
    const wrapper = mountTranslation()
    const selects = wrapper.findAll("select")
    expect(selects).toHaveLength(2)
    expect(wrapper.text()).toContain("Target language")
    expect(wrapper.text()).toContain("Model")
    expect(wrapper.text()).not.toContain("Source language")
    expect(wrapper.text()).not.toContain("Elefant Legal Blend")
  })

  it("renders translate button", () => {
    const wrapper = mountTranslation()
    expect(wrapper.text()).toContain("Translate")
  })

  it("starts with no translation history", () => {
    const wrapper = mountTranslation()
    expect(wrapper.findAll("aside button")).toHaveLength(0)
  })

  it("labels each history row with the target language alone, never a source language", async () => {
    vi.mocked(translate).mockResolvedValue({ translated_text: "Please confirm." } as never)
    const wrapper = mountTranslation()
    await flushPromises()
    await wrapper.find("select").setValue("en")
    await wrapper.findAll("textarea")[0].setValue("Veuillez confirmer.")
    await wrapper.findAll("button").find((b) => b.text() === "Translate")!.trigger("click")
    await flushPromises()

    const labels = wrapper.findAll("li button > div > span:first-child").map(span => span.text())
    expect(labels).toEqual(["→ EN"])
  })

  it("the active job's border is not cancelled by a transparent one", async () => {
    vi.mocked(translate).mockResolvedValue({ translated_text: "Please confirm." } as never)
    const wrapper = mountTranslation()
    await flushPromises()
    await wrapper.findAll("textarea")[0].setValue("Veuillez confirmer.")
    await wrapper.findAll("button").find((b) => b.text() === "Translate")!.trigger("click")
    await flushPromises()

    const active = wrapper.findAll("aside li > button").find((b) => b.classes().includes("border-[var(--accent-500)]"))
    expect(active).toBeDefined()
    expect(active!.classes()).not.toContain("border-transparent")
  })

  it("starts with an empty source text", () => {
    const wrapper = mountTranslation()
    expect(wrapper.findAll("textarea")[0].element.value).toBe("")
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

  it("renders API surface toggle in a dev build", () => {
    const wrapper = mountTranslation()
    expect(wrapper.text()).toContain("API surface")
  })

  it("hides the API surface toggle and hosted-models note in a packaged build", () => {
    vi.stubEnv("DEV", false)
    const wrapper = mountTranslation()
    expect(wrapper.text()).not.toContain("API surface")
    expect(wrapper.text()).not.toContain("Hosted models require API keys")
  })

  it("does not claim bilingual downloads and lets users copy the translation", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    vi.mocked(translate).mockResolvedValue({ translated_text: "Le contrat est valide." } as never)
    const wrapper = mountTranslation()
    await flushPromises()

    expect(wrapper.text()).not.toContain("Download bilingual outputs")
    const copyBtn = wrapper.findAll("button").find((b) => b.text() === "Copy translation")!
    expect(copyBtn.attributes("disabled")).toBeDefined()

    await wrapper.findAll("textarea")[0].setValue("The contract is valid.")
    await wrapper.findAll("button").find((b) => b.text() === "Translate")!.trigger("click")
    await flushPromises()

    expect(copyBtn.attributes("disabled")).toBeUndefined()
    await copyBtn.trigger("click")
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith("Le contrat est valide.")
    expect(copyBtn.text()).toBe("Copied")
  })

  it("uses an in-app confirmation banner instead of window.confirm when switching with unsaved text", async () => {
    const nativeConfirm = vi.fn()
    vi.stubGlobal("confirm", nativeConfirm)
    vi.mocked(listJobs).mockResolvedValue([
      { id: "job-t1", type: "translate", status: "completed", query: "Saved text.", created_at: "2026-12-08T09:00:00+00:00" },
    ])
    vi.mocked(getJobResult).mockResolvedValue({ id: "job-t1", status: "completed", result: { translated_text: "Texto guardado." } } as never)
    const wrapper = mountTranslation()
    await flushPromises()

    const [source, output] = wrapper.findAll("textarea")
    await source.setValue("Unsaved draft edits")
    await wrapper.findAll("aside li button")[0].trigger("click")

    expect(nativeConfirm).not.toHaveBeenCalled()
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(true)

    // Cancel preserves unsaved text.
    await wrapper.findAll("button").find((b) => b.text() === "Cancel")!.trigger("click")
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
    expect((source.element as HTMLTextAreaElement).value).toBe("Unsaved draft edits")

    // Confirm loads the history entry.
    await wrapper.findAll("aside li button")[0].trigger("click")
    await wrapper.findAll("button").find((b) => b.text() === "Discard and load")!.trigger("click")
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
    expect((source.element as HTMLTextAreaElement).value).toBe("Saved text.")
    expect((output.element as HTMLTextAreaElement).value).toBe("Texto guardado.")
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

  it("lists restored translations without adding sample history", async () => {
    vi.mocked(listJobs).mockResolvedValue([
      { id: "job-t1", type: "translate", status: "completed", query: "Le contrat est résilié.", created_at: "2026-12-08T09:00:00+00:00" },
    ])
    vi.mocked(getJobResult).mockResolvedValue({ id: "job-t1", status: "completed", result: { translated_text: "The contract is terminated." } } as never)
    const wrapper = mountTranslation()
    await flushPromises()

    const history = wrapper.findAll("aside li button").map((b) => b.text())
    expect(history[0]).toContain("Le contrat est résilié.")
    expect(history).toHaveLength(1)
    expect(wrapper.text()).not.toContain("Veuillez confirmer")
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

it("clears output when the source or target revision changes", async () => {
  vi.mocked(translate).mockResolvedValue({ translated_text: "Old translation" } as never)
  const wrapper = mountTranslation()
  await flushPromises()
  const [source, output] = wrapper.findAll("textarea")
  await source.setValue("Matter A")
  await wrapper.get("button.btn-primary").trigger("click")
  await flushPromises()
  expect(output.element.value).toBe("Old translation")
  await source.setValue("Matter B")
  expect(output.element.value).toBe("")
  await wrapper.get("button.btn-primary").trigger("click")
  await flushPromises()
  await wrapper.get("select").setValue("fr")
  expect(output.element.value).toBe("")
  wrapper.unmount()
})

it("keeps late translations in history without overwriting a newer revision", async () => {
  let finish!: (value: never) => void
  vi.mocked(translate).mockReturnValue(new Promise((resolve) => { finish = resolve }))
  const wrapper = mountTranslation()
  await flushPromises()
  const [source, output] = wrapper.findAll("textarea")
  await source.setValue("Matter A")
  await wrapper.get("button.btn-primary").trigger("click")
  await source.setValue("Matter B")
  await wrapper.get("select").setValue("de")
  finish({ translated_text: "A en español" } as never)
  await flushPromises()
  expect(source.element.value).toBe("Matter B")
  expect(output.element.value).toBe("")
  expect(wrapper.get("aside li button").text()).toContain("→ ES")
  expect(translate).toHaveBeenCalledWith({ text: "Matter A", target_lang: "es" })
  wrapper.unmount()
})

it("passes the selected model to translate, renders drift banner, and refreshes on focus", async () => {
  vi.mocked(listModels)
    .mockResolvedValueOnce({
      models: [
        { id: "llama3.2:latest", provider: "ollama", name: "llama3.2:latest", default: true },
        { id: "gemma3:12b", provider: "ollama", name: "gemma3:12b", default: false },
      ],
      advisory: {
        kind: "embedding_only",
        message: "Only embedding models are installed in Ollama.",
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
  vi.mocked(translate).mockResolvedValue({ translated_text: "Le contrat est valide." } as never)

  const wrapper = mountTranslation()
  await flushPromises()

  expect(wrapper.find('[data-testid="model-drift-banner"]').exists()).toBe(true)
  expect(wrapper.text()).toContain("Chat model needed in Ollama")

  window.dispatchEvent(new Event("focus"))
  await flushPromises()

  expect(listModels).toHaveBeenCalledTimes(2)
  expect(wrapper.find('[data-testid="model-drift-banner"]').exists()).toBe(false)

  await wrapper.get('[data-testid="model-selector-select"]').setValue("gemma3:12b")
  await wrapper.find("select").setValue("fr")
  await wrapper.findAll("textarea")[0].setValue("The contract is valid.")
  await wrapper.get("button.btn-primary").trigger("click")
  await flushPromises()

  expect(translate).toHaveBeenCalledWith({
    text: "The contract is valid.",
    target_lang: "fr",
    model: "gemma3:12b",
  })
  wrapper.unmount()
})
