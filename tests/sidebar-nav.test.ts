// ABOUTME: Tests for SidebarNav.vue component.
// ABOUTME: Covers tool reordering, boundary checks, active highlighting, disabled clicks.

import { mount, flushPromises } from "@vue/test-utils"
import SidebarNav from "../src/modules/navigation/SidebarNav.vue"
import { currentUser } from "../src/composables/user"
import { invoke } from "@tauri-apps/api/core"
import { backendMode } from "../src/composables/backendMode"

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}))

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(invoke).mockResolvedValue("ollama")
  backendMode.value = null
  currentUser.value.name = ""
  currentUser.value.version = "Rumble v1.2.3-test"
})

function mountSidebar(activePath = "/review") {
  return mount(SidebarNav, {
    props: { open: true, activePath },
    global: {
      stubs: {
        // Stub lucide icons to avoid import resolution issues
        FileText: { template: "<span />" },
        Edit3: { template: "<span />" },
        Microscope: { template: "<span />" },
        BookOpen: { template: "<span />" },
        Globe: { template: "<span />" },
        Settings: { template: "<span />" },
        ArrowUp: { template: "<span />" },
        ArrowDown: { template: "<span />" },
      },
    },
  })
}

describe("SidebarNav", () => {
  it("renders all reorderable tools without dead Evidence Review link", () => {
    const wrapper = mountSidebar()
    expect(wrapper.text()).toContain("Document Review")
    expect(wrapper.text()).toContain("Research")
    expect(wrapper.text()).toContain("Document Draft")
    expect(wrapper.text()).toContain("Translation")
    expect(wrapper.text()).not.toContain("Evidence Review")
    expect(wrapper.text()).not.toContain("Coming Soon")
  })

  it("renders fixed tools (Settings)", () => {
    const wrapper = mountSidebar()
    expect(wrapper.text()).toContain("Settings")
  })

  it("emits navigate on tool click", async () => {
    const wrapper = mountSidebar()
    // Click the first non-disabled tool button
    const toolButtons = wrapper.findAll("nav button")
    await toolButtons[0].trigger("click")
    expect(wrapper.emitted("navigate")).toBeTruthy()
    expect(wrapper.emitted("navigate")![0]).toEqual(["/review"])
  })

  it("renders no disabled placeholder tools", () => {
    const wrapper = mountSidebar()
    const disabledButton = wrapper.findAll("nav button").find(
      (btn) => btn.attributes("aria-disabled") === "true",
    )
    expect(disabledButton).toBeUndefined()
  })

  it("moves tool down when down arrow is clicked", async () => {
    const wrapper = mountSidebar()
    // Find move-down buttons (ArrowDown stubs inside nav)
    const moveDownButtons = wrapper.findAll('[aria-label*="down"]')
    // Click "Move Document Review down"
    await moveDownButtons[0].trigger("click")

    // After moving, Research should be first, Document Review second
    const navText = wrapper.find("nav").text()
    const researchIdx = navText.indexOf("Research")
    const reviewIdx = navText.indexOf("Document Review")
    expect(researchIdx).toBeLessThan(reviewIdx)
  })

  it("moves tool up when up arrow is clicked", async () => {
    const wrapper = mountSidebar()
    // Move "Research" (index 1) up — it should become first
    const moveUpButtons = wrapper.findAll('[aria-label*="up"]')
    // moveUpButtons[1] is the "Move Research up" button (index 0 is disabled for first item)
    await moveUpButtons[1].trigger("click")

    const navText = wrapper.find("nav").text()
    const researchIdx = navText.indexOf("Research")
    const reviewIdx = navText.indexOf("Document Review")
    expect(researchIdx).toBeLessThan(reviewIdx)
  })

  it("disables move-up for first tool", () => {
    const wrapper = mountSidebar()
    const moveUpButtons = wrapper.findAll('[aria-label*="up"]')
    expect(moveUpButtons[0].attributes("disabled")).toBeDefined()
  })

  it("disables move-down for last tool", () => {
    const wrapper = mountSidebar()
    const moveDownButtons = wrapper.findAll('[aria-label*="down"]')
    const lastDown = moveDownButtons[moveDownButtons.length - 1]
    expect(lastDown.attributes("disabled")).toBeDefined()
  })

  it("hides the session block when no user name is set", () => {
    const wrapper = mountSidebar()
    expect(wrapper.text()).not.toContain("Local User")
    expect(wrapper.text()).not.toContain("Session")
  })

  it("displays version info", () => {
    const wrapper = mountSidebar()
    expect(wrapper.text()).toContain("Rumble v1.2.3-test")
  })
})

describe("SidebarNav confidentiality notice", () => {
  it("stays hidden while the mode is still loading", async () => {
    vi.mocked(invoke).mockImplementation(() => new Promise(() => {}))
    const wrapper = mountSidebar()
    await flushPromises()
    // Checking only the local-mode text would still pass if the gate were
    // removed: the unknown-state text would render in its place. Asserting
    // both are absent actually proves the element itself is gone.
    expect(wrapper.text()).not.toContain("stays on this device")
    expect(wrapper.text()).not.toContain("Could not determine where your data goes.")
  })

  it("shows the local-mode notice once ollama resolves", async () => {
    vi.mocked(invoke).mockResolvedValue("ollama")
    const wrapper = mountSidebar()
    await flushPromises()
    expect(wrapper.text()).toContain("Your data stays on this device.")
  })
})

it("makes only the closed mobile drawer inert and closes it with Escape", async () => {
  let resize!: (event: { matches: boolean }) => void
  const remove = vi.fn()
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: (_: string, callback: typeof resize) => { resize = callback }, removeEventListener: remove }))
  const wrapper = mountSidebar()
  try {
    await wrapper.setProps({ open: false })
    expect(wrapper.get("aside").attributes("inert")).toBeDefined()
    expect(wrapper.get("aside").attributes("aria-hidden")).toBe("true")
    await wrapper.setProps({ open: true })
    expect(wrapper.get("aside").attributes("inert")).toBeUndefined()
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    expect(wrapper.emitted("close")).toHaveLength(1)
    await wrapper.setProps({ open: false })
    resize({ matches: true })
    await wrapper.vm.$nextTick()
    expect(wrapper.get("aside").attributes("inert")).toBeUndefined()
    expect(wrapper.get("aside").attributes("aria-hidden")).toBeUndefined()
  } finally {
    wrapper.unmount()
    expect(remove).toHaveBeenCalled()
    vi.unstubAllGlobals()
  }
})

it("wires Show Hide and Quit tray actions to the main window and app exit", async () => {
  const { readFileSync } = await import("node:fs")
  const host = readFileSync("src-tauri/src/lib.rs", "utf8")
  for (const [id, label] of [["show", "Show"], ["hide", "Hide"], ["quit", "Quit"]]) {
    expect(host).toContain(`MenuItem::with_id(app, "${id}", "${label}", true, None::<&str>)`)
  }
  expect(host).toContain('Menu::with_items(app, &[&show, &hide, &quit])')
  expect(host).toContain('.tooltip("Elefant - Rumble")')
  expect(host).toContain('.menu(&menu)')
  expect(host).toMatch(/dispatch_tray_action\(\s*event.id.as_ref\(\),\s*\|\| focus_main_window\(app\),/)
  expect(host).toMatch(/\|\| \{\s*if let Some\(window\) = app.get_webview_window\(MAIN_WINDOW_LABEL\) \{\s*let _ = window.hide\(\)/)
  expect(host).toContain('|code| app.exit(code)')
  expect(host).toContain('"quit" => quit(0)')
})
