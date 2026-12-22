// ABOUTME: Tests for the useModels composable's sidecar loading and fallback behaviour.
// ABOUTME: Covers successful load, mapping, empty response, error fallback, and caching.

import { listModels } from "../src/api/sidecar"

vi.mock("../src/api/sidecar", () => ({
  listModels: vi.fn(),
}))

// The composable holds module-level state, so each test needs a fresh module.
// Local mode unless a test says otherwise: the fallback depends on it.
async function freshUseModels(mode: "ollama" | "byok" = "ollama") {
  vi.resetModules()
  const { backendMode } = await import("../src/composables/backendMode")
  backendMode.value = mode
  const mod = await import("../src/composables/models")
  return mod.useModels()
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe("useModels", () => {
  it("maps models from the sidecar response", async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: [
        { id: "llama3.2:latest", provider: "ollama", name: "llama3.2:latest", default: true },
        { id: "gpt-4o", provider: "openai", name: "GPT-4o", default: false },
      ],
    })

    const { models, loadModels } = await freshUseModels()
    await loadModels()

    expect(models.value).toHaveLength(2)
    expect(models.value[0]).toEqual({
      id: "llama3.2:latest",
      label: "llama3.2:latest",
      provider: "ollama",
      available: true,
    })
  })

  it("returns an empty list when the sidecar reports no models", async () => {
    vi.mocked(listModels).mockResolvedValue({ models: [] })

    const { models, loadModels } = await freshUseModels()
    await loadModels()

    expect(models.value).toEqual([])
  })

  it("falls back to the local model when the sidecar is unreachable", async () => {
    vi.mocked(listModels).mockRejectedValue(new Error("sidecar down"))

    const { models, loadModels } = await freshUseModels()
    await loadModels()

    expect(models.value).toHaveLength(1)
    expect(models.value[0]).toEqual({
      id: "llama3.2",
      label: "Ollama · llama3.2",
      provider: "Local",
      available: true,
    })
    expect(models.value[0].id).not.toBe("elefant-local")
    expect(models.value[0].label).not.toContain("Elefant Legal Blend")
  })

  it("offers no local fallback outside ollama mode, and retries on the next load", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const failure = new Error("sidecar restarting")
    vi.mocked(listModels).mockRejectedValue(failure)
    const { models, loadModels, loaded } = await freshUseModels("byok")
    await loadModels()
    expect(models.value).toEqual([])
    expect(loaded.value).toBe(false)
    expect(consoleError).toHaveBeenCalledWith("Failed to load models from sidecar:", failure)
    consoleError.mockRestore()
  })

  it("discards a load that started before the list was invalidated", async () => {
    let answer!: (value: Awaited<ReturnType<typeof listModels>>) => void
    vi.mocked(listModels).mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { models, loadModels, loaded } = await freshUseModels()
    const { invalidateModels } = await import("../src/composables/models")
    const staleLoad = loadModels()
    invalidateModels()
    answer({ models: [{ id: "llama3.2", provider: "ollama", name: "llama3.2", default: true }] })
    await staleLoad
    expect(models.value).toEqual([])
    expect(loaded.value).toBe(false)
  })

  it("does not re-fetch once loaded", async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: [{ id: "llama3.2", provider: "ollama", name: "llama3.2", default: true }],
    })

    const { loadModels } = await freshUseModels()
    await loadModels()
    await loadModels()

    expect(listModels).toHaveBeenCalledTimes(1)
  })

  it("re-fetches when forced", async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: [{ id: "llama3.2", provider: "ollama", name: "llama3.2", default: true }],
    })

    const { loadModels } = await freshUseModels()
    await loadModels()
    await loadModels(true)

    expect(listModels).toHaveBeenCalledTimes(2)
  })

  it("availableModels filters to available entries", async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: [{ id: "llama3.2", provider: "ollama", name: "llama3.2", default: true }],
    })

    const { availableModels, loadModels } = await freshUseModels()
    await loadModels()

    expect(availableModels.value).toHaveLength(1)
  })

  it("populates recommendedModels and modelAdvisory from the sidecar response", async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: [{ id: "llama3.2:latest", provider: "ollama", name: "llama3.2:latest", default: true }],
      recommended: [
        {
          id: "qwen3:8b",
          name: "Qwen 3 8B",
          tier: "16 GB",
          notes: "Default starter.",
          default: true,
          pull_command: "ollama pull qwen3:8b",
        },
      ],
      advisory: {
        kind: "outdated_or_small",
        message: "Pull qwen3:8b for stronger legal reasoning.",
        pull_command: "ollama pull qwen3:8b",
      },
    } as Awaited<ReturnType<typeof listModels>>)

    const { recommendedModels, modelAdvisory, loadModels } = await freshUseModels()
    await loadModels()

    expect(recommendedModels.value).toHaveLength(1)
    expect(recommendedModels.value[0].id).toBe("qwen3:8b")
    expect(modelAdvisory.value).toEqual({
      kind: "outdated_or_small",
      message: "Pull qwen3:8b for stronger legal reasoning.",
      pull_command: "ollama pull qwen3:8b",
    })
  })

  it("refreshModels forces a reload and updates models and advisory live", async () => {
    vi.mocked(listModels)
      .mockResolvedValueOnce({
        models: [{ id: "llama3.2:latest", provider: "ollama", name: "llama3.2:latest", default: true }],
        advisory: {
          kind: "outdated_or_small",
          message: "Pull qwen3:8b",
          pull_command: "ollama pull qwen3:8b",
        },
      } as Awaited<ReturnType<typeof listModels>>)
      .mockResolvedValueOnce({
        models: [
          { id: "llama3.2:latest", provider: "ollama", name: "llama3.2:latest", default: false },
          { id: "qwen3:8b", provider: "ollama", name: "qwen3:8b", default: true },
        ],
        advisory: {
          kind: "none",
          message: "",
          pull_command: "",
        },
      } as Awaited<ReturnType<typeof listModels>>)

    const { models, modelAdvisory, loadModels, refreshModels } = await freshUseModels()
    await loadModels()
    expect(modelAdvisory.value?.kind).toBe("outdated_or_small")

    await refreshModels()

    expect(listModels).toHaveBeenCalledTimes(2)
    expect(models.value.map((m) => m.id)).toEqual(["llama3.2:latest", "qwen3:8b"])
    expect(modelAdvisory.value?.kind).toBe("none")
  })

  it("clears recommendedModels and modelAdvisory on invalidateModels", async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: [{ id: "llama3.2:latest", provider: "ollama", name: "llama3.2:latest", default: true }],
      recommended: [
        {
          id: "qwen3:8b",
          name: "Qwen 3 8B",
          tier: "16 GB",
          notes: "Default starter.",
          default: true,
          pull_command: "ollama pull qwen3:8b",
        },
      ],
      advisory: {
        kind: "outdated_or_small",
        message: "Pull qwen3:8b",
        pull_command: "ollama pull qwen3:8b",
      },
    } as Awaited<ReturnType<typeof listModels>>)

    const { recommendedModels, modelAdvisory, loadModels } = await freshUseModels()
    const { invalidateModels } = await import("../src/composables/models")
    await loadModels()
    expect(recommendedModels.value).toHaveLength(1)
    expect(modelAdvisory.value).not.toBeNull()

    invalidateModels()
    expect(recommendedModels.value).toEqual([])
    expect(modelAdvisory.value).toBeNull()
  })

  it("refreshes models on window focus and cleans up listeners when stopped", async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: [{ id: "qwen3:8b", provider: "ollama", name: "qwen3:8b", default: true }],
    })

    await freshUseModels("ollama")
    const { enableWindowFocusModelRefresh } = await import("../src/composables/models")
    const stop = enableWindowFocusModelRefresh({ minIntervalMs: 0 })

    window.dispatchEvent(new Event("focus"))
    await Promise.resolve()
    expect(listModels).toHaveBeenCalledTimes(1)

    stop()
    window.dispatchEvent(new Event("focus"))
    await Promise.resolve()
    expect(listModels).toHaveBeenCalledTimes(1)
  })

  it("skips focus auto-refresh in byok mode by default", async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: [{ id: "gpt-4o-mini", provider: "openai", name: "GPT-4o Mini", default: true }],
    })

    await freshUseModels("byok")
    const { enableWindowFocusModelRefresh } = await import("../src/composables/models")
    const stop = enableWindowFocusModelRefresh({ minIntervalMs: 0 })

    window.dispatchEvent(new Event("focus"))
    await Promise.resolve()
    expect(listModels).not.toHaveBeenCalled()

    stop()
  })
})
