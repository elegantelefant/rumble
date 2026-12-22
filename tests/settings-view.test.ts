// ABOUTME: Tests for SettingsView.vue component.
// ABOUTME: Covers tab switching, secret management, settings persistence, form interactions.

import { mount } from "@vue/test-utils"
import { invoke } from "@tauri-apps/api/core"
import { openUrl } from "@tauri-apps/plugin-opener"
import SettingsView from "../src/views/SettingsView.vue"
import { TOAST_KEY } from "../src/composables/toast"
import { backendMode } from "../src/composables/backendMode"

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}))

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }))

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.mocked(invoke).mockResolvedValue(undefined)
  backendMode.value = null
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

const mockAddToast = vi.fn()

// router-link is stubbed: no router is installed, and resolving it warns on every render.
function mountSettings() {
  return mount(SettingsView, {
    global: {
      stubs: { "router-link": true },
      provide: {
        [TOAST_KEY as symbol]: { addToast: mockAddToast },
      },
      stubs: { RouterLink: true, "router-link": true },
    },
  })
}

describe("SettingsView templates folder picker", () => {
  async function browse(respond: () => Promise<string | null>) {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "pick_templates_folder") return respond()
      return undefined
    })
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    await wrapper.findAll("button").find((b) => b.text().includes("Templates"))!.trigger("click")
    const button = wrapper.findAll("button").find((b) => b.text() === "Browse")!
    expect(button.attributes("type")).toBe("button")
    await button.trigger("click")
    await vi.advanceTimersByTimeAsync(0)
    expect(invoke).toHaveBeenCalledWith("pick_templates_folder")
    return wrapper
  }

  it("shows a picked path in a read-only templates input", async () => {
    const wrapper = await browse(async () => "/firm/templates")
    expect((wrapper.find("input").element as HTMLInputElement).value).toBe("/firm/templates")
    expect(wrapper.find("input").attributes("readonly")).toBeDefined()
    expect(wrapper.text()).toContain("Browse saves the selected folder immediately.")
    expect(wrapper.text()).not.toContain("and save settings")
    expect(mockAddToast).not.toHaveBeenCalled()
  })

  it("leaves the templates path unchanged when cancelled", async () => {
    const wrapper = await browse(async () => null)
    expect((wrapper.find("input").element as HTMLInputElement).value).toBe("")
    expect(mockAddToast).not.toHaveBeenCalled()
  })

  it("shows a rejected string as an error toast", async () => {
    const wrapper = await browse(async () => { throw "folder picker unavailable" })
    expect(mockAddToast).toHaveBeenCalledWith("folder picker unavailable", "error")
    expect((wrapper.find("input").element as HTMLInputElement).value).toBe("")
  })
})

describe("SettingsView", () => {
  it("opens the logs folder and disables the action until the host finishes", async () => {
    let finish!: () => void
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "open_logs_folder") {
        await new Promise<void>((resolve) => { finish = resolve })
      }
    })
    const wrapper = mountSettings()
    const button = wrapper.findAll("button").find((b) => b.text() === "Open logs folder")!
    expect(button.attributes("type")).toBe("button")
    await button.trigger("click")
    expect(invoke).toHaveBeenCalledWith("open_logs_folder")
    expect(button.attributes("disabled")).toBeDefined()
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(button.attributes("disabled")).toBeUndefined()
    expect(mockAddToast).not.toHaveBeenCalledWith(expect.anything(), "error")
  })

  it("reports a logs folder error and allows retrying", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "open_logs_folder") throw "permission denied"
    })
    const wrapper = mountSettings()
    const button = wrapper.findAll("button").find((b) => b.text() === "Open logs folder")!
    await button.trigger("click")
    await vi.advanceTimersByTimeAsync(0)
    expect(mockAddToast).toHaveBeenCalledWith(
      "Could not open logs folder: permission denied",
      "error",
    )
    expect(button.attributes("disabled")).toBeUndefined()
    await button.trigger("click")
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "open_logs_folder")).toHaveLength(2)
  })

  it("renders page title", () => {
    const wrapper = mountSettings()
    expect(wrapper.find("h1").text()).toBe("Settings")
  })

  it("renders Providers and Templates tabs without Appearance", () => {
    const wrapper = mountSettings()
    expect(wrapper.text()).toContain("Providers & API keys")
    expect(wrapper.text()).toContain("Templates & workspace storage")
    expect(wrapper.findAll("button").some((b) => b.text() === "Appearance")).toBe(false)
  })

  // Sync has no tab at all now (#87 review, Ask 3): hidden, not disabled --
  // a disabled tab still made claims about a service that doesn't exist.
  it("has no Sync tab", () => {
    const wrapper = mountSettings()
    expect(wrapper.findAll("button").some((b) => b.text() === "Sync")).toBe(false)
  })

  it("defaults to providers tab", () => {
    const wrapper = mountSettings()
    expect(wrapper.text()).toContain("Configured secrets")
  })

  it("has no dead layout preferences section", () => {
    const wrapper = mountSettings()
    expect(wrapper.text()).not.toContain("Layout preferences")
  })

  // Nothing reads the layout preferences, so a packaged build offers no tab for them.
  it("has no Appearance tab in a packaged build", () => {
    vi.stubEnv("DEV", false)
    const wrapper = mountSettings()
    expect(wrapper.findAll("button").some((b) => b.text() === "Appearance")).toBe(false)
  })

  // BYOK is not selectable in a packaged build, so neither is adding a provider secret.
  it("has no provider secret form in a packaged build", () => {
    vi.stubEnv("DEV", false)
    const wrapper = mountSettings()
    expect(wrapper.findAll("button").some((b) => b.text() === "Save secret")).toBe(false)
  })

  it("switches to storage tab on click", async () => {
    const wrapper = mountSettings()
    const tabs = wrapper.findAll("button").filter((b) => b.text().includes("Templates"))
    await tabs[0].trigger("click")
    expect(wrapper.text()).toContain("Template library")
  })

  // Adds a local-provider secret through the real UI flow, so removal tests
  // have something to act on now that the list starts empty.
  async function addLocalSecret(wrapper: ReturnType<typeof mountSettings>, label = "Test runtime") {
    const select = wrapper.find("select")
    await select.setValue("elefant-local")
    const labelInput = wrapper.find('input[placeholder="e.g. Drafting primary key"]')
    await labelInput.setValue(label)
    const saveBtn = wrapper.findAll("button").find((b) => b.text() === "Save secret")
    await saveBtn!.trigger("click")
    await vi.advanceTimersByTimeAsync(0)
  }

  it("starts with no configured secrets", () => {
    const wrapper = mountSettings()
    expect(wrapper.findAll("button").some((b) => b.text() === "Remove")).toBe(false)
  })

  it("shows a secret after it is added", async () => {
    const wrapper = mountSettings()
    await addLocalSecret(wrapper)
    expect(wrapper.text()).toContain("Test runtime")
  })

  it("removes secret on Remove click", async () => {
    const wrapper = mountSettings()
    await addLocalSecret(wrapper)
    const removeBtn = wrapper.findAll("button").find((b) => b.text() === "Remove")
    expect(removeBtn).toBeDefined()
    await removeBtn!.trigger("click")
    await vi.advanceTimersByTimeAsync(0)
    expect(wrapper.text()).not.toContain("Test runtime")
  })

  it("does not remove secret from UI when keychain delete fails", async () => {
    const wrapper = mountSettings()
    await addLocalSecret(wrapper)
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "delete_api_key") throw new Error("keychain locked")
      return undefined
    })
    const removeBtn = wrapper.findAll("button").find((b) => b.text() === "Remove")
    await removeBtn!.trigger("click")
    await vi.advanceTimersByTimeAsync(0)
    expect(wrapper.text()).toContain("Test runtime")
    expect(mockAddToast).toHaveBeenCalledWith(
      "Could not remove credential from system keychain.",
      "error",
    )
  })

  it("does not add secret without provider selected", async () => {
    const wrapper = mountSettings()
    const saveBtn = wrapper.findAll("button").find((b) => b.text() === "Save secret")
    await saveBtn!.trigger("click")
    expect(wrapper.findAll("button").some((b) => b.text() === "Remove")).toBe(false)
  })

  it("shows error toast when adding hosted provider without key", async () => {
    const wrapper = mountSettings()
    // Select OpenAI (requires key)
    const providerSelect = wrapper.find('select')
    await providerSelect.setValue("openai")
    // Click save without entering key
    const saveBtn = wrapper.findAll("button").find((b) => b.text() === "Save secret")
    await saveBtn!.trigger("click")
    expect(mockAddToast).toHaveBeenCalledWith(
      "Enter the provider key before saving.",
      "error",
    )
  })

  it("adds local provider secret successfully", async () => {
    const wrapper = mountSettings()
    const providerSelect = wrapper.find('select')
    await providerSelect.setValue("elefant-local")
    const saveBtn = wrapper.findAll("button").find((b) => b.text() === "Save secret")
    await saveBtn!.trigger("click")
    expect(mockAddToast).toHaveBeenCalledWith(
      expect.stringContaining("Secret saved"),
      "success",
    )
  })

  it("shows save settings button", () => {
    const wrapper = mountSettings()
    expect(wrapper.text()).toContain("Save settings")
  })

  describe("persistence", () => {
    const saved = {
      appearance: { theme: "dark", navigationSidebar: "right" },
      workspace: { templatesPath: "/firm/templates", briefcases: ["Matter A"], attachableResources: ["Thread A"] },
      localConfig: { model: "llama3.2" },
    }

    function mockCommands(handlers: Record<string, (args?: any) => unknown>) {
      vi.mocked(invoke).mockImplementation(async (cmd: string, args?: any) => handlers[cmd]?.(args))
    }

    async function mountAndLoad() {
      const wrapper = mountSettings()
      await vi.advanceTimersByTimeAsync(0)
      return wrapper
    }

    function savedPayload() {
      const call = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === "save_settings")
      return (call![1] as any).settings
    }

    async function openTab(wrapper: ReturnType<typeof mountSettings>, label: string) {
      await wrapper.findAll("button").find((b) => b.text().includes(label))!.trigger("click")
    }

    function inputByValue(wrapper: ReturnType<typeof mountSettings>, value: string) {
      return wrapper.findAll("input").find((i) => (i.element as HTMLInputElement).value === value)
    }

    async function submit(wrapper: ReturnType<typeof mountSettings>) {
      await wrapper.find("form").trigger("submit")
      await vi.advanceTimersByTimeAsync(0)
    }

    it("fills the form from saved settings on mount", async () => {
      mockCommands({ load_settings: () => saved })
      const wrapper = await mountAndLoad()
      await openTab(wrapper, "Templates")
      expect(inputByValue(wrapper, "/firm/templates")).toBeDefined()
    })

    it("shows no briefcase or resource controls in the Templates tab", async () => {
      mockCommands({ load_settings: () => saved })
      const wrapper = await mountAndLoad()
      await openTab(wrapper, "Templates")
      expect(wrapper.text()).toContain("Template library")
      expect(wrapper.text()).not.toContain("Add briefcase")
      expect(wrapper.text()).not.toContain("Attach resource")
      expect(wrapper.text()).not.toContain("Select threads or chats")
      expect(wrapper.text()).not.toContain("Matter A")
      expect(wrapper.text()).not.toContain("Thread A")
    })

    it("fills the local runtime config from the saved file", async () => {
      mockCommands({ load_settings: () => saved })
      const wrapper = await mountAndLoad()
      await wrapper.find("select").setValue("elefant-local")
      expect(inputByValue(wrapper, "llama3.2")).toBeDefined()
    })

    it("keeps defaults for fields a partial file doesn't mention", async () => {
      mockCommands({ load_settings: () => saved, save_settings: () => null })
      const wrapper = await mountAndLoad()
      await submit(wrapper)
      expect(savedPayload().workspace.templatesPath).toBe("/firm/templates")
      expect(savedPayload().localConfig.host).toBe("http://127.0.0.1")
    })

    it("describes the template library as what Document Draft reads, not a clause feed", async () => {
      const wrapper = await mountAndLoad()
      await openTab(wrapper, "Templates")
      expect([
        wrapper.text().includes("Document Draft lists the .docx, .pdf, .txt and .md files in this folder"),
        wrapper.text().includes("reference the latest clauses"),
      ]).toEqual([true, false])
    })

    it("shows the host data directory as non-editable text in the storage tab", async () => {
      const dataDir = "/Users/test/Library/Application Support/com.elefant.rumble"
      mockCommands({
        data_dir: () => dataDir,
        load_settings: () => ({ workspace: { workspacePath: "/stale/saved/path" } }),
      })
      const wrapper = await mountAndLoad()
      await openTab(wrapper, "Templates")
      expect(invoke).toHaveBeenCalledWith("data_dir")
      const path = wrapper.get("#workspace-path")
      expect(path.text()).toBe(dataDir)
      expect(path.element.tagName).toBe("P")
      expect((path.element as HTMLElement).isContentEditable).toBe(false)
      expect(inputByValue(wrapper, dataDir)).toBeUndefined()
      expect(wrapper.text()).not.toContain("/stale/saved/path")
    })

    it("says the database is kept in the workspace path it shows", async () => {
      mockCommands({ data_dir: () => "/actual/data" })
      const wrapper = await mountAndLoad()
      await openTab(wrapper, "Templates")
      expect(wrapper.text()).toContain("are kept in a database in the workspace path below.")
    })

    it("does not send workspacePath to save_settings even when legacy settings contain it", async () => {
      mockCommands({
        data_dir: () => "/actual/data",
        load_settings: () => ({ workspace: { ...saved.workspace, workspacePath: "/legacy/data" } }),
        save_settings: () => null,
      })
      const wrapper = await mountAndLoad()
      await submit(wrapper)
      expect(savedPayload().workspace).not.toHaveProperty("workspacePath")
      expect(savedPayload().workspace.templatesPath).toBe("/firm/templates")
    })

    it("ignores saved values whose shape doesn't match the field", async () => {
      mockCommands({
        load_settings: () => ({
          workspace: { templatesPath: 3 },
          localConfig: { port: 11434 },
        }),
        save_settings: () => null,
      })
      const wrapper = await mountAndLoad()
      await submit(wrapper)
      expect(savedPayload().workspace.templatesPath).toBe("")
      expect(savedPayload().localConfig.port).toBe("11434")
    })

    it("does not carry unknown saved keys into the form", async () => {
      mockCommands({
        load_settings: () => ({
          appearance: { theme: "dark", legacyColour: "teal" },
          workspace: { templatesPath: "/firm/templates", legacyFlag: true },
        }),
        save_settings: () => null,
      })
      const wrapper = await mountAndLoad()
      await submit(wrapper)
      expect(savedPayload()).not.toHaveProperty("appearance")
      expect(savedPayload().workspace).not.toHaveProperty("legacyFlag")
    })

    it("starts from defaults and no error on first run", async () => {
      mockCommands({ load_settings: () => null, save_settings: () => null })
      const wrapper = await mountAndLoad()
      await submit(wrapper)
      expect(mockAddToast).not.toHaveBeenCalledWith(expect.anything(), "error")
      expect(savedPayload().workspace).toEqual({ templatesPath: "" })
    })

    it.each([null, { workspace: {} }])("shows no selected templates folder before and after saving and reopening: %j", async (stored) => {
      mockCommands({ load_settings: () => stored, save_settings: () => null })
      const wrapper = await mountAndLoad()
      await openTab(wrapper, "Templates")
      const input = wrapper.get("input")
      expect((input.element as HTMLInputElement).value).toBe("")
      expect(input.attributes("readonly")).toBeDefined()
      expect(input.attributes("placeholder")).toBe("No folder selected")
      await submit(wrapper)
      expect(savedPayload().workspace.templatesPath).toBe("")
      expect((input.element as HTMLInputElement).value).toBe("")
      expect(mockAddToast).toHaveBeenCalledWith("Settings saved on this device.", "success")
      wrapper.unmount()

      const reopened = await mountAndLoad()
      await openTab(reopened, "Templates")
      expect((reopened.get("input").element as HTMLInputElement).value).toBe("")
      expect(reopened.get("input").attributes("placeholder")).toBe("No folder selected")
      expect(invoke).not.toHaveBeenCalledWith("pick_templates_folder")
      reopened.unmount()
    })

    it("keeps defaults and reports the error when saved settings can't be loaded", async () => {
      mockCommands({ load_settings: () => Promise.reject("failed to parse settings.json") })
      const wrapper = await mountAndLoad()
      expect(mockAddToast).toHaveBeenCalledWith(
        "Couldn't load saved settings: failed to parse settings.json",
        "error",
      )
      await openTab(wrapper, "Templates")
      expect(inputByValue(wrapper, "")).toBeDefined()
    })

    it("unlocks the form after a failed load", async () => {
      mockCommands({ load_settings: () => Promise.reject("failed to parse settings.json") })
      const wrapper = await mountAndLoad()
      expect(wrapper.find("fieldset").attributes("disabled")).toBeUndefined()
      expect(wrapper.find('button[type="submit"]').attributes("disabled")).toBeUndefined()
    })

    it("merges the groups a file has when it lacks others", async () => {
      mockCommands({ load_settings: () => ({ localConfig: { model: "llama3.2" } }), save_settings: () => null })
      const wrapper = await mountAndLoad()
      await submit(wrapper)
      expect(mockAddToast).not.toHaveBeenCalledWith(expect.anything(), "error")
      expect(savedPayload().localConfig.model).toBe("llama3.2")
    })

    it("does not save legacy briefcases or attachable resources back to the file", async () => {
      mockCommands({ load_settings: () => saved, save_settings: () => null })
      const wrapper = await mountAndLoad()
      await submit(wrapper)
      expect(savedPayload().workspace).toEqual({ templatesPath: "/firm/templates" })
      expect(savedPayload().workspace).not.toHaveProperty("briefcases")
      expect(savedPayload().workspace).not.toHaveProperty("attachableResources")
    })

    it("disables saving until saved settings have loaded", async () => {
      let finishLoad!: (value: unknown) => void
      mockCommands({ load_settings: () => new Promise((resolve) => (finishLoad = resolve)) })
      const wrapper = mountSettings()
      await vi.advanceTimersByTimeAsync(0)
      const saveButton = () => wrapper.find('button[type="submit"]')
      expect(saveButton().attributes("disabled")).toBeDefined()
      finishLoad(saved)
      await vi.advanceTimersByTimeAsync(0)
      expect(saveButton().attributes("disabled")).toBeUndefined()
    })

    it("locks the form against edits until saved settings have loaded", async () => {
      let finishLoad!: (value: unknown) => void
      mockCommands({ load_settings: () => new Promise((resolve) => (finishLoad = resolve)) })
      const wrapper = mountSettings()
      await vi.advanceTimersByTimeAsync(0)
      expect(wrapper.find("fieldset").attributes("disabled")).toBeDefined()
      finishLoad(saved)
      await vi.advanceTimersByTimeAsync(0)
      expect(wrapper.find("fieldset").attributes("disabled")).toBeUndefined()
    })

    it("does not save while the load is still pending", async () => {
      mockCommands({ load_settings: () => new Promise(() => {}), save_settings: () => null })
      const wrapper = mountSettings()
      await submit(wrapper)
      expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === "save_settings")).toBe(false)
    })

    it("saves active settings groups after choosing a templates folder", async () => {
      mockCommands({ load_settings: () => saved, save_settings: () => null, pick_templates_folder: () => "/firm/updated-templates" })
      const wrapper = await mountAndLoad()
      await openTab(wrapper, "Templates")
      await wrapper.findAll("button").find((b) => b.text() === "Browse")!.trigger("click")
      await vi.advanceTimersByTimeAsync(0)
      await submit(wrapper)
      const settings = savedPayload()
      expect(Object.keys(settings).sort()).toEqual(["localConfig", "workspace"])
      expect(settings.workspace).toEqual({ templatesPath: "/firm/updated-templates" })
    })

    it("saves the loaded local runtime config", async () => {
      mockCommands({ load_settings: () => saved, save_settings: () => null })
      const wrapper = await mountAndLoad()
      await submit(wrapper)
      expect(savedPayload().localConfig).toEqual({ host: "http://127.0.0.1", port: "11434", model: "llama3.2" })
    })

    it("confirms the save only once the host has stored it", async () => {
      mockCommands({ save_settings: () => null })
      const wrapper = await mountAndLoad()
      await submit(wrapper)
      expect(mockAddToast).toHaveBeenCalledWith("Settings saved on this device.", "success")
    })

    it("says where an unreadable settings file was kept when the host moved it aside", async () => {
      mockCommands({ save_settings: () => "/data/settings.json.corrupt-20260929T120000Z" })
      const wrapper = await mountAndLoad()
      await submit(wrapper)
      expect(mockAddToast).toHaveBeenCalledWith(
        "Settings saved on this device. The unreadable settings file was kept as /data/settings.json.corrupt-20260929T120000Z.",
        "success",
      )
    })

    it("reports a failed save and never claims success", async () => {
      mockCommands({ save_settings: () => Promise.reject("couldn't save settings to /data/settings.json: denied") })
      const wrapper = await mountAndLoad()
      await submit(wrapper)
      expect(mockAddToast).toHaveBeenCalledWith(
        "Couldn't save settings: couldn't save settings to /data/settings.json: denied",
        "error",
      )
      expect(mockAddToast).not.toHaveBeenCalledWith(expect.anything(), "success")
    })
  })

  // Sync isn't available in this version. Superseding #56's original default
  // (disabled controls that still claimed a service, e.g. "Share this with
  // colleagues to join your workspace"), the tab and every one of its
  // controls are gone outright (#87 review, Ask 3) rather than shown and
  // disabled.
  it("has no sync tab, controls, or claims about a sync service", () => {
    const wrapper = mountSettings()
    expect(wrapper.findAll("button").some((b) => b.text() === "Sync")).toBe(false)
    expect(wrapper.text()).not.toContain("Workspace sync")
    expect(wrapper.text()).not.toContain("Enable sync")
    expect(wrapper.text()).not.toContain("Test connection")
    expect(wrapper.text()).not.toContain("Share this with colleagues to join your workspace")
    expect(wrapper.text()).not.toContain("Default Elefant server")
  })

  it("addSecret calls invoke store_api_key for hosted provider", async () => {
    const wrapper = mountSettings()
    const providerSelect = wrapper.find("select")
    await providerSelect.setValue("openai")
    const keyInput = wrapper.find('input[type="password"]')
    await keyInput.setValue("sk-test-key-123")
    const saveBtn = wrapper.findAll("button").find((b) => b.text() === "Save secret")
    await saveBtn!.trigger("click")
    await vi.advanceTimersByTimeAsync(0)
    expect(invoke).toHaveBeenCalledWith("store_api_key", {
      provider: "openai",
      key: "sk-test-key-123",
    })
    expect(mockAddToast).toHaveBeenCalledWith(
      expect.stringContaining("Secret saved"),
      "success",
    )
  })

  it("loads stored keys from keychain on mount", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "has_api_key") return args?.provider === "openai"
      return undefined
    })
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    expect(invoke).toHaveBeenCalledWith("has_api_key", { provider: "openai" })
    expect(invoke).toHaveBeenCalledWith("has_api_key", { provider: "anthropic" })
    expect(wrapper.findAll("button").filter((b) => b.text() === "Remove")).toHaveLength(1)
    expect(wrapper.text()).toContain("OpenAI")
  })

  it("never asks the host for a raw keychain secret", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => (cmd === "has_api_key" ? true : undefined))
    mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    const commands = vi.mocked(invoke).mock.calls.map(([cmd]) => cmd)
    expect(commands).toContain("has_api_key")
    expect(commands).not.toContain("get_api_key")
    expect(commands).not.toContain("auth_get_token")
  })

  it("shows error toast when keychain invoke fails", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "store_api_key") throw "keychain denied"
      return undefined
    })
    const wrapper = mountSettings()
    const providerSelect = wrapper.find("select")
    await providerSelect.setValue("openai")
    const keyInput = wrapper.find('input[type="password"]')
    await keyInput.setValue("sk-test-key-456")
    const saveBtn = wrapper.findAll("button").find((b) => b.text() === "Save secret")
    await saveBtn!.trigger("click")
    await vi.advanceTimersByTimeAsync(0)
    expect(mockAddToast).toHaveBeenCalledWith(
      expect.stringContaining("Failed to store API key"),
      "error",
    )
  })

  it("clears form after successful secret save", async () => {
    const wrapper = mountSettings()
    const providerSelect = wrapper.find("select")
    await providerSelect.setValue("openai")
    const keyInput = wrapper.find('input[type="password"]')
    await keyInput.setValue("sk-test-key-789")
    const saveBtn = wrapper.findAll("button").find((b) => b.text() === "Save secret")
    await saveBtn!.trigger("click")
    await vi.advanceTimersByTimeAsync(0)
    expect((providerSelect.element as HTMLSelectElement).value).toBe("")
  })
})

describe("SettingsView processing mode", () => {
  const BYOK_REFUSAL = "Add an OpenAI API key in Settings before switching to BYOK."

  function hostInMode(mode: string, setMode: (args: Record<string, unknown>) => Promise<unknown> = async () => true) {
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "get_backend_mode") return mode
      if (cmd === "set_backend_mode") return setMode(args!)
      return undefined
    })
  }

  function radio(wrapper: ReturnType<typeof mountSettings>, mode: string) {
    return wrapper.find(`input[type="radio"][value="${mode}"]`)
  }

  it("shows the host's current mode as selected", async () => {
    hostInMode("ollama")
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    expect((radio(wrapper, "ollama").element as HTMLInputElement).checked).toBe(true)
  })

  it("switches the host's mode and says the local service is restarting", async () => {
    const calls: Record<string, unknown>[] = []
    hostInMode("ollama", async (args) => {
      calls.push(args)
      return true
    })
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    await radio(wrapper, "byok").setValue(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toEqual([{ mode: "byok" }])
    expect(mockAddToast).toHaveBeenCalledWith(
      "Switched to Your own key (OpenAI). The local AI service is restarting.",
      "success",
    )
  })

  it("shows the host's refusal and puts the selection back", async () => {
    hostInMode("ollama", async () => {
      throw BYOK_REFUSAL
    })
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    await radio(wrapper, "byok").setValue(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(mockAddToast).toHaveBeenCalledWith(`Could not switch mode: ${BYOK_REFUSAL}`, "error")
    expect((radio(wrapper, "ollama").element as HTMLInputElement).checked).toBe(true)
    expect((radio(wrapper, "byok").element as HTMLInputElement).checked).toBe(false)
  })

  it("does not let Premium be selected", async () => {
    hostInMode("ollama")
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    expect((radio(wrapper, "premium").element as HTMLInputElement).disabled).toBe(true)
  })

  it("says Premium is coming later", async () => {
    hostInMode("ollama")
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    expect(radio(wrapper, "premium").element.closest("label")!.textContent).toContain("Coming later")
  })

  it("names the cloud option by the Business and Enterprise plans", async () => {
    hostInMode("ollama")
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    expect(radio(wrapper, "premium").element.closest("label")!.textContent).toContain("Business and Enterprise plans")
  })

  it("never says Premium in the processing modes", async () => {
    hostInMode("ollama")
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    expect(radio(wrapper, "premium").element.closest("fieldset")!.textContent).not.toMatch(/premium/i)
  })

  it("opens the plans page from Premium's quiet link", async () => {
    hostInMode("ollama")
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    await wrapper.findAll("a").find((a) => a.text() === "See plans")!.trigger("click")
    expect(openUrl).toHaveBeenCalledWith("https://elefant.legal/pricing")
  })

  it("marks BYOK unavailable in a packaged build", async () => {
    vi.stubEnv("DEV", false)
    hostInMode("ollama")
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    const byok = radio(wrapper, "byok")
    expect((byok.element as HTMLInputElement).disabled).toBe(true)
    expect(byok.element.closest("label")!.textContent).toContain("Not available in this version.")
  })

  it("after a refused switch shows the mode the host reports, not a guess", async () => {
    let hostMode = "ollama"
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "get_backend_mode") return hostMode
      if (cmd === "set_backend_mode") {
        hostMode = "premium"
        throw BYOK_REFUSAL
      }
      return undefined
    })
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    await radio(wrapper, "byok").setValue(true)
    await vi.advanceTimersByTimeAsync(0)
    expect((radio(wrapper, "premium").element as HTMLInputElement).checked).toBe(true)
  })

  it("does not ask the host to switch to the mode it is already in", async () => {
    const calls: Record<string, unknown>[] = []
    hostInMode("ollama", async (args) => {
      calls.push(args)
    })
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    await radio(wrapper, "ollama").trigger("change")
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toEqual([])
    expect(mockAddToast).not.toHaveBeenCalled()
  })

  it("locks the mode control while a switch is in progress", async () => {
    let finish!: () => void
    hostInMode("ollama", () => new Promise<void>((resolve) => (finish = resolve)))
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    await radio(wrapper, "byok").setValue(true)
    const fieldset = radio(wrapper, "byok").element.closest("fieldset")!
    expect(fieldset.hasAttribute("disabled")).toBe(true)
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(fieldset.hasAttribute("disabled")).toBe(false)
  })

  it("follows the host back to local mode when the OpenAI key is removed in BYOK", async () => {
    let hostMode = "byok"
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "get_backend_mode") return hostMode
      if (cmd === "has_api_key") return args?.provider === "openai"
      if (cmd === "delete_api_key") hostMode = "ollama"
      return undefined
    })
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    expect((radio(wrapper, "byok").element as HTMLInputElement).checked).toBe(true)
    await wrapper.findAll("button").find((b) => b.text() === "Remove")!.trigger("click")
    await vi.advanceTimersByTimeAsync(0)
    expect((radio(wrapper, "ollama").element as HTMLInputElement).checked).toBe(true)
  })

  it("with the mode unknown, asks the host first and does nothing when it is already in that mode", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    let reads = 0
    const switches: Record<string, unknown>[] = []
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "get_backend_mode") {
        reads++
        if (reads === 1) throw "IPC hiccup"
        return "ollama"
      }
      if (cmd === "set_backend_mode") switches.push(args!)
      return true
    })
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    await radio(wrapper, "ollama").setValue(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(switches).toEqual([])
    expect(mockAddToast).not.toHaveBeenCalled()
    expect(consoleError).toHaveBeenCalledWith("Failed to read backend mode:", "IPC hiccup")
    consoleError.mockRestore()
  })

  it("does not say the service is restarting when the host did not change mode", async () => {
    hostInMode("ollama", async () => false)
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    await radio(wrapper, "byok").setValue(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(mockAddToast).not.toHaveBeenCalled()
  })
})

describe("SettingsView key changes that the local service fails to follow", () => {
  const SAVED_BUT = "Key saved, but the local AI service didn't restart: spawn failed"
  const REMOVED_BUT = "Key removed, but the local AI service didn't restart: spawn failed"

  async function addOpenAiKey(wrapper: ReturnType<typeof mountSettings>, key: string) {
    await wrapper.find("select").setValue("openai")
    await wrapper.find('input[type="password"]').setValue(key)
    await wrapper.findAll("button").find((b) => b.text() === "Save secret")!.trigger("click")
    await vi.advanceTimersByTimeAsync(0)
  }

  it("lists a key the host saved before failing to restart, and says so", async () => {
    let stored: string | null = null
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "store_api_key") {
        stored = args!.key as string
        throw SAVED_BUT
      }
      if (cmd === "has_api_key") return args?.provider === "openai" && stored !== null
      return undefined
    })
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    await addOpenAiKey(wrapper, "sk-new")
    expect(wrapper.findAll("button").some((b) => b.text() === "Remove")).toBe(true)
    expect(mockAddToast).toHaveBeenCalledWith(SAVED_BUT, "error")
  })

  it("does not list a key the keychain refused", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "store_api_key") throw "keychain locked"
      if (cmd === "has_api_key") return false
      return undefined
    })
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    await addOpenAiKey(wrapper, "sk-new")
    expect(wrapper.findAll("button").some((b) => b.text() === "Remove")).toBe(false)
    expect(mockAddToast).toHaveBeenCalledWith("Failed to store API key: keychain locked", "error")
  })

  it("drops a key the host removed before failing to restart, and says so", async () => {
    let stored: string | null = "sk-old"
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "delete_api_key") {
        stored = null
        throw REMOVED_BUT
      }
      if (cmd === "has_api_key") return args?.provider === "openai" && stored !== null
      if (cmd === "get_backend_mode") return "ollama"
      return undefined
    })
    const wrapper = mountSettings()
    await vi.advanceTimersByTimeAsync(0)
    await wrapper.findAll("button").find((b) => b.text() === "Remove")!.trigger("click")
    await vi.advanceTimersByTimeAsync(0)
    expect(wrapper.findAll("button").some((b) => b.text() === "Remove")).toBe(false)
    expect(mockAddToast).toHaveBeenCalledWith(REMOVED_BUT, "error")
  })
})

it("offers and persists local runtime settings in a packaged build", async () => {
  vi.stubEnv("DEV", false)
  const wrapper = mountSettings()
  await vi.advanceTimersByTimeAsync(0)
  expect(wrapper.text()).toContain("apply when Rumble next starts")
  await wrapper.get('input[placeholder="http://127.0.0.1"]').setValue("http://localhost")
  await wrapper.get('input[placeholder="11434"]').setValue("11435")
  await wrapper.get('input[placeholder="elefant-legal-blend"]').setValue("llama3.2")
  await wrapper.get("form").trigger("submit")
  await vi.advanceTimersByTimeAsync(0)
  expect(invoke).toHaveBeenCalledWith("save_settings", {
    settings: expect.objectContaining({ localConfig: { host: "http://localhost", port: "11435", model: "llama3.2" } }),
  })
  wrapper.unmount()
})

it("wires persisted local config into sidecar startup and validates saves", async () => {
  const { readFileSync } = await import("node:fs")
  const host = readFileSync("src-tauri/src/lib.rs", "utf8")
  expect(host).toContain('startup_local_config_env(settings_path(app).and_then(|path| read_settings(&path)))')
  expect(host).toContain('.envs(local_env)')
  expect(host).toContain('env.push(("OLLAMA_BASE_URL",')
  expect(host).toContain('env.push(("OLLAMA_DEFAULT_MODEL",')
  expect(host).toContain('local_config_env(Some(&settings))?;')
})

it("leaves an unchosen model blank and lets a saved model be cleared", async () => {
  const wrapper = mountSettings()
  await vi.advanceTimersByTimeAsync(0)
  const model = wrapper.get('input[placeholder="elefant-legal-blend"]')
  expect((model.element as HTMLInputElement).value).toBe("")
  expect(wrapper.text()).toContain("Model (optional)")
  await wrapper.get("form").trigger("submit")
  await vi.advanceTimersByTimeAsync(0)
  expect(invoke).toHaveBeenLastCalledWith("save_settings", {
    settings: expect.objectContaining({ localConfig: expect.objectContaining({ model: "" }) }),
  })
  wrapper.unmount()

  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "load_settings") return { localConfig: { model: "llama3.2" } }
  })
  const restored = mountSettings()
  await vi.advanceTimersByTimeAsync(0)
  const savedModel = restored.get('input[placeholder="elefant-legal-blend"]')
  expect((savedModel.element as HTMLInputElement).value).toBe("llama3.2")
  await savedModel.setValue("")
  await restored.get("form").trigger("submit")
  await vi.advanceTimersByTimeAsync(0)
  expect(invoke).toHaveBeenLastCalledWith("save_settings", {
    settings: expect.objectContaining({ localConfig: expect.objectContaining({ model: "" }) }),
  })
  restored.unmount()
})
