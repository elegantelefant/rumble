// ABOUTME: Tests for TranslationView.vue component.
// ABOUTME: Covers language selection, translation execution, job history, loading states.

import { mount } from "@vue/test-utils"
import TranslationView from "../src/views/TranslationView.vue"
import { TOAST_KEY } from "../src/composables/toast"
import { backendMode } from "../src/composables/backendMode"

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
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("TranslationView", () => {
  it("renders page title", () => {
    const wrapper = mountTranslation()
    expect(wrapper.find("h1").text()).toBe("Translation")
  })

  it("renders source and target language selectors", () => {
    const wrapper = mountTranslation()
    const selects = wrapper.findAll("select")
    // source, target, model = 3 selects
    expect(selects.length).toBeGreaterThanOrEqual(2)
  })

  it("renders model selector", () => {
    const wrapper = mountTranslation()
    expect(wrapper.text()).toContain("Elefant Legal Blend")
  })

  it("renders translate button", () => {
    const wrapper = mountTranslation()
    expect(wrapper.text()).toContain("Translate")
  })

  it("starts with no translation history", () => {
    const wrapper = mountTranslation()
    expect(wrapper.findAll("aside button")).toHaveLength(0)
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

  it("hides the API surface toggle in a packaged build", () => {
    vi.stubEnv("DEV", false)
    const wrapper = mountTranslation()
    expect(wrapper.text()).not.toContain("API surface")
  })

  it("renders translation notes", () => {
    const wrapper = mountTranslation()
    expect(wrapper.text()).toContain("terminology varies across jurisdictions")
  })
})
