// ABOUTME: Tests for DocumentDraftView.vue form validation logic.
// ABOUTME: Covers field validation, form-level validation, error display, submission gating, and export.

import { mount, flushPromises } from "@vue/test-utils"
import { createMemoryHistory, createRouter } from "vue-router"
import AppShell from "../src/layouts/AppShell.vue"
import DocumentDraftView from "../src/views/DocumentDraftView.vue"
import { TOAST_KEY } from "../src/composables/toast"
import { invoke } from "@tauri-apps/api/core"
import { createDraftJob, getJobResult, listJobs, waitForJob } from "../src/api/sidecar"
import { backendMode } from "../src/composables/backendMode"

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}))

vi.mock("../src/api/sidecar", () => ({
  createDraftJob: vi.fn(),
  waitForJob: vi.fn(),
  listJobs: vi.fn(),
  getJobResult: vi.fn(),
}))

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(invoke).mockImplementation(async (cmd) => (cmd === "list_templates" ? [] : true))
  vi.mocked(listJobs).mockResolvedValue([])
  backendMode.value = null
})

async function fillAndGenerate(wrapper: ReturnType<typeof mountDraft>) {
  await wrapper.find('input[placeholder="Company name"]').setValue("Acme Ltd")
  await wrapper.find('input[placeholder="Full name"]').setValue("Jane Doe")
  await wrapper.find('input[type="date"]').setValue("2025-01-01")
  await wrapper.find('input[placeholder="$100,000"]').setValue("120000")
  await wrapper.find('input[placeholder="Role"]').setValue("Engineer")
  await wrapper.find("button.btn-primary").trigger("click")
  await flushPromises()
}

const mockAddToast = vi.fn()

function mountDraft() {
  return mount(DocumentDraftView, {
    global: {
      provide: {
        [TOAST_KEY as symbol]: { addToast: mockAddToast },
      },
    },
  })
}

describe("DocumentDraftView", () => {
  it("renders the page title", () => {
    const wrapper = mountDraft()
    expect(wrapper.text()).toContain("Document Draft")
  })

  it("renders template library", () => {
    const wrapper = mountDraft()
    expect(wrapper.text()).toContain("Employment Agreement")
    expect(wrapper.text()).toContain("Non-Disclosure Agreement")
    expect(wrapper.text()).toContain("Service Contract")
  })

  it("shows Employer Name first with the Company name placeholder", () => {
    const wrapper = mountDraft()
    const employerField = wrapper.findAll("form label")[0]
    expect(employerField.find("span").text()).toBe("Employer Name")
    expect(employerField.find("input").attributes("placeholder")).toBe("Company name")
  })

  it("shows validation error when required field is empty on blur", async () => {
    const wrapper = mountDraft()
    const nameInput = wrapper.find('input[placeholder="Full name"]')
    await nameInput.setValue("")
    await nameInput.trigger("blur")
    expect(wrapper.text()).toContain("Employee name is required")
  })

  it("clears validation error when field is filled", async () => {
    const wrapper = mountDraft()
    const nameInput = wrapper.find('input[placeholder="Full name"]')

    // Trigger error
    await nameInput.setValue("")
    await nameInput.trigger("blur")
    expect(wrapper.text()).toContain("Employee name is required")

    // Fix it
    await nameInput.setValue("Jane Doe")
    await nameInput.trigger("blur")
    expect(wrapper.text()).not.toContain("Employee name is required")
  })

  it("shows errors for all required fields on Generate Draft click", async () => {
    const wrapper = mountDraft()
    await wrapper.find("button.btn-primary").trigger("click")
    expect(wrapper.text()).toContain("Employer name is required")
    expect(wrapper.text()).toContain("Employee name is required")
    expect(wrapper.text()).toContain("Start date is required")
    expect(wrapper.text()).toContain("Salary is required")
    expect(wrapper.text()).toContain("Position is required")
  })

  it("does not show errors when all required fields are filled", async () => {
    const wrapper = mountDraft()

    await wrapper.find('input[placeholder="Company name"]').setValue("Acme Ltd")
    await wrapper.find('input[placeholder="Full name"]').setValue("Jane Doe")
    await wrapper.find('input[type="date"]').setValue("2025-01-01")
    await wrapper.find('input[placeholder="$100,000"]').setValue("120000")
    await wrapper.find('input[placeholder="Role"]').setValue("Engineer")

    await wrapper.find("button.btn-primary").trigger("click")

    expect(wrapper.text()).not.toContain("is required")
  })

  it("selects a different template on click", async () => {
    const wrapper = mountDraft()
    const templateButtons = wrapper.findAll("aside button")
    // Click "Non-Disclosure Agreement" (index 1)
    await templateButtons[1].trigger("click")
    // The selected template button should have the active class
    expect(templateButtons[1].classes()).toContain("bg-[var(--primary-200)]")
  })

  it("offers Word export only", () => {
    const wrapper = mountDraft()
    expect(wrapper.text()).toContain("Export to Word")
    expect(wrapper.text()).not.toContain("Export to PDF")
  })

  it("has no Manage Templates button", () => {
    const wrapper = mountDraft()
    expect(wrapper.text()).not.toContain("Manage Templates")
  })
})


describe("DocumentDraftView fields payload", () => {
  it("sends key, label, type, value and aliases for each filled field", async () => {
    vi.mocked(createDraftJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      result: { draft: "Sample draft text.", warnings: [] },
    } as never)

    const wrapper = mountDraft()
    await fillAndGenerate(wrapper)

    expect(createDraftJob).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: [
          { key: "employerName", label: "Employer Name", type: undefined, value: "Acme Ltd", aliases: ["Employer", "Company", "Name of Employer"] },
          { key: "employeeName", label: "Employee Name", type: undefined, value: "Jane Doe", aliases: ["Name of Employee", "Full Name"] },
          { key: "startDate", label: "Start Date", type: "date", value: "2025-01-01", aliases: ["Commencement Date"] },
          { key: "salary", label: "Salary", type: undefined, value: "120000", aliases: ["Compensation", "Annual Salary", "Base Salary"] },
          { key: "position", label: "Position", type: undefined, value: "Engineer", aliases: ["Role", "Job Title", "Employee Title"] },
        ],
      }),
    )
  })

  it("appends Additional Terms as a freetext field when the box is filled", async () => {
    vi.mocked(createDraftJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      result: { draft: "Sample draft text.", warnings: [] },
    } as never)

    const wrapper = mountDraft()
    await wrapper.find('textarea[placeholder="Enter additional clauses or notes"]').setValue("Confidentiality survives termination.")
    await fillAndGenerate(wrapper)

    const sentFields = vi.mocked(createDraftJob).mock.calls[0][0].fields
    expect(sentFields).toContainEqual({
      key: "terms",
      label: "Additional Terms",
      type: "freetext",
      value: "Confidentiality survives termination.",
    })
  })

  it("does not send a terms field when the box is left blank", async () => {
    vi.mocked(createDraftJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      result: { draft: "Sample draft text.", warnings: [] },
    } as never)

    const wrapper = mountDraft()
    await fillAndGenerate(wrapper)

    const sentFields = vi.mocked(createDraftJob).mock.calls[0][0].fields
    expect(sentFields?.some((f) => f.key === "terms")).toBe(false)
  })
})


describe("DocumentDraftView export", () => {
  it("shows info toast when exporting with no draft generated", async () => {
    const wrapper = mountDraft()
    await flushPromises()
    // Mount reads the backend mode for the confidentiality notice; isolate
    // the export click's own effect on invoke from that unrelated read.
    vi.mocked(invoke).mockClear()
    const buttons = wrapper.findAll("button")
    const exportWordButton = buttons.find((b) => b.text() === "Export to Word")!
    await exportWordButton.trigger("click")
    expect(invoke).not.toHaveBeenCalled()
    expect(mockAddToast).toHaveBeenCalledWith(
      "Generate a draft before exporting.",
      "info",
    )
  })

  it("calls export_draft_docx with draft text and template title once generated", async () => {
    vi.mocked(createDraftJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      result: { draft: "Sample draft text.", warnings: [] },
    } as never)

    const wrapper = mountDraft()
    await fillAndGenerate(wrapper)

    expect(wrapper.find('[data-testid="open-in-word"]').exists()).toBe(false)

    const buttons = wrapper.findAll("button")
    const exportWordButton = buttons.find((b) => b.text() === "Export to Word")!
    await exportWordButton.trigger("click")
    await flushPromises()

    expect(invoke).toHaveBeenCalledWith("export_draft_docx", {
      text: "Sample draft text.",
      title: "Employment Agreement",
    })
    expect(wrapper.find('[data-testid="open-in-word"]').exists()).toBe(true)
  })

  it("opens the just-exported document via host-pinned open_exported_docx without passing any path", async () => {
    vi.mocked(createDraftJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      result: { draft: "# Employment Agreement\n\n**Acme Ltd**", warnings: [] },
    } as never)

    const wrapper = mountDraft()
    await fillAndGenerate(wrapper)

    const exportWordButton = wrapper.findAll("button").find((b) => b.text() === "Export to Word")!
    await exportWordButton.trigger("click")
    await flushPromises()

    vi.mocked(invoke).mockClear()
    const openWordButton = wrapper.get('[data-testid="open-in-word"]')
    expect(openWordButton.text()).toBe("Open in Word")
    await openWordButton.trigger("click")
    await flushPromises()

    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith("open_exported_docx")
  })

  it("shows error toast when open_exported_docx rejects", async () => {
    vi.mocked(createDraftJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      result: { draft: "Sample draft text.", warnings: [] },
    } as never)

    const wrapper = mountDraft()
    await fillAndGenerate(wrapper)

    const exportWordButton = wrapper.findAll("button").find((b) => b.text() === "Export to Word")!
    await exportWordButton.trigger("click")
    await flushPromises()

    vi.mocked(invoke).mockRejectedValueOnce("The exported Word document could not be found.")
    mockAddToast.mockClear()

    await wrapper.get('[data-testid="open-in-word"]').trigger("click")
    await flushPromises()

    expect(mockAddToast).toHaveBeenCalledWith(
      "The exported Word document could not be found.",
      "error",
    )
  })

  it("does not toast success or reveal Open in Word when the user cancels the save dialog", async () => {
    vi.mocked(createDraftJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      result: { draft: "Sample draft text.", warnings: [] },
    } as never)

    const wrapper = mountDraft()
    await fillAndGenerate(wrapper)

    vi.mocked(invoke).mockResolvedValue(false)
    mockAddToast.mockClear()

    const buttons = wrapper.findAll("button")
    const exportWordButton = buttons.find((b) => b.text() === "Export to Word")!
    await exportWordButton.trigger("click")
    await flushPromises()

    expect(mockAddToast).not.toHaveBeenCalledWith(
      "Draft exported as Word document.",
      "success",
    )
    expect(wrapper.find('[data-testid="open-in-word"]').exists()).toBe(false)
  })

  it("hides Open in Word when switching to a different draft from history", async () => {
    vi.mocked(createDraftJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      result: { draft: "Sample draft text.", warnings: [] },
    } as never)
    vi.mocked(listJobs).mockResolvedValue([
      {
        id: "job-2",
        type: "draft",
        status: "completed",
        query: "Draft a Non-Disclosure Agreement:",
        created_at: "2026-12-08T09:00:00+00:00",
      },
    ])
    vi.mocked(getJobResult).mockResolvedValue({
      id: "job-2",
      status: "completed",
      result: { draft: "# Mutual NDA\n\nBody.", warnings: [] },
    } as never)

    const wrapper = mountDraft()
    await fillAndGenerate(wrapper)

    const exportWordButton = wrapper.findAll("button").find((b) => b.text() === "Export to Word")!
    await exportWordButton.trigger("click")
    await flushPromises()
    expect(wrapper.find('[data-testid="open-in-word"]').exists()).toBe(true)

    await wrapper.get('[data-testid="draft-history-item"]').trigger("click")
    await flushPromises()
    expect(wrapper.find('[data-testid="open-in-word"]').exists()).toBe(false)
  })

  it("shows error toast when export_draft_docx invoke fails", async () => {
    vi.mocked(createDraftJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      result: { draft: "Sample draft text.", warnings: [] },
    } as never)
    // Tauri rejects with the raw string payload, not an Error object. Scoped
    // to the export command so the mount-time backend-mode read still
    // resolves cleanly rather than logging an unrelated failure.
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "get_backend_mode"
        ? Promise.resolve("ollama")
        : Promise.reject("failed to create file: permission denied"),
    )

    const wrapper = mountDraft()
    await fillAndGenerate(wrapper)

    const buttons = wrapper.findAll("button")
    const exportWordButton = buttons.find((b) => b.text() === "Export to Word")!
    await exportWordButton.trigger("click")
    await flushPromises()

    expect(invoke).toHaveBeenCalledWith("export_draft_docx", {
      text: "Sample draft text.",
      title: "Employment Agreement",
    })
    expect(mockAddToast).toHaveBeenCalledWith(
      "failed to create file: permission denied",
      "error",
    )
    expect(wrapper.find('[data-testid="open-in-word"]').exists()).toBe(false)
  })
})

describe("DocumentDraftView result type guards (#49)", () => {
  it("renders each warning as its own bullet when warnings is a real array", async () => {
    vi.mocked(createDraftJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      result: { draft: "Sample draft text.", warnings: ["Check the dates.", "Confirm the salary."] },
    } as never)

    const wrapper = mountDraft()
    await fillAndGenerate(wrapper)

    expect(wrapper.findAll("li").map((li) => li.text())).toEqual(["Check the dates.", "Confirm the salary."])
  })

  it("shows no warnings, rather than one bullet per character, when warnings is a string", async () => {
    vi.mocked(createDraftJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      // A payload the contract doesn't promise: `warnings` as a plain string
      // instead of a string[]. A bare `?? []` null guard lets this through,
      // and the template's v-for then iterates it character by character.
      result: { draft: "Sample draft text.", warnings: "Check the dates." },
    } as never)

    const wrapper = mountDraft()
    await fillAndGenerate(wrapper)

    expect(wrapper.findAll("li")).toHaveLength(0)
  })

  it("shows no draft text, rather than throwing, when draft is not a string", async () => {
    vi.mocked(createDraftJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockResolvedValue({
      status: "completed",
      result: { draft: { unexpected: "shape" }, warnings: [] },
    } as never)

    const wrapper = mountDraft()
    await fillAndGenerate(wrapper)

    expect(mockAddToast).toHaveBeenCalledWith("Draft completed but returned no content.", "info")
  })
})

describe("DocumentDraftView confidentiality notice", () => {
  it("stays hidden while the mode is still loading", async () => {
    vi.mocked(invoke).mockImplementation(() => new Promise(() => {}))
    const wrapper = mountDraft()
    await flushPromises()
    // Checking only the local-mode text would still pass if the gate were
    // removed: the unknown-state text would render in its place. Asserting
    // both are absent actually proves the element itself is gone.
    expect(wrapper.text()).not.toContain("stays on this device")
    expect(wrapper.text()).not.toContain("Could not determine where your data goes.")
  })

  it("shows the local-mode notice once ollama resolves", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd) => (cmd === "list_templates" ? [] : "ollama"))
    const wrapper = mountDraft()
    await flushPromises()
    expect(wrapper.text()).toContain("Your data stays on this device.")
  })

  it("shows the byok-mode notice once byok resolves", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd) => (cmd === "list_templates" ? [] : "byok"))
    const wrapper = mountDraft()
    await flushPromises()
    expect(wrapper.text()).toContain("Your data goes to your chosen provider using your API key.")
  })
})

describe("DocumentDraftView templates folder", () => {
  function mockFolder(extract: (fileName: string) => Promise<string>) {
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === "list_templates") return ["Firm NDA.docx"]
      if (cmd === "extract_template") return extract((args as { fileName: string }).fileName)
      return "ollama"
    })
  }

  async function generateFromFolderTemplate() {
    const wrapper = mountDraft()
    await flushPromises()
    await wrapper.findAll("aside button").find((b) => b.text() === "Firm NDA")!.trigger("click")
    await wrapper.find("button.btn-primary").trigger("click")
    await flushPromises()
    return wrapper
  }

  it("lists the folder's templates alongside the built-in ones", async () => {
    mockFolder(async () => "")
    const wrapper = mountDraft()
    await flushPromises()
    expect(wrapper.findAll("aside button").map((b) => b.text())).toEqual([
      "Employment Agreement",
      "Non-Disclosure Agreement",
      "Service Contract",
      "Firm NDA",
    ])
  })

  it("shows why the folder couldn't be listed, and keeps the built-in templates", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "list_templates") throw "The templates folder /firm/templates wasn't found. Choose another in Settings."
      return "ollama"
    })
    const wrapper = mountDraft()
    await flushPromises()
    expect([
      wrapper.text().includes("The templates folder /firm/templates wasn't found."),
      wrapper.text().includes("Employment Agreement"),
    ]).toEqual([true, true])
  })

  it("drafts from the folder template's extracted text", async () => {
    mockFolder(async (fileName) => `Text of ${fileName}: the parties agree.`)
    vi.mocked(createDraftJob).mockResolvedValue({ job_id: "job-1" } as never)
    vi.mocked(waitForJob).mockResolvedValue({ status: "completed", result: { draft: "Draft.", warnings: [] } } as never)

    await generateFromFolderTemplate()

    expect(vi.mocked(createDraftJob).mock.calls[0][0].prompt).toContain("Text of Firm NDA.docx: the parties agree.")
  })

  it("shows the host's reason when a folder template can't be read", async () => {
    mockFolder(async () => {
      throw "Couldn't read Firm NDA.docx (offline). Make it available offline, then try again."
    })

    await generateFromFolderTemplate()

    expect(mockAddToast).toHaveBeenCalledWith(
      "Couldn't read Firm NDA.docx (offline). Make it available offline, then try again.",
      "error",
    )
  })

  it("lists drafts kept from an earlier session and opens one into the draft panel", async () => {
    vi.mocked(listJobs).mockResolvedValue([
      { id: "job-7", type: "draft", status: "completed", query: "Draft a Non-Disclosure Agreement with the following details:\nDisclosing Party: Acme", created_at: "2026-12-08T09:00:00+00:00" },
    ])
    vi.mocked(getJobResult).mockResolvedValue({ id: "job-7", status: "completed", result: { draft: "MUTUAL NDA between Acme and Beta.", warnings: ["Missing: Duration"] } } as never)
    const wrapper = mountDraft()
    await flushPromises()

    expect(listJobs).toHaveBeenCalledWith("draft")
    const item = wrapper.get('[data-testid="draft-history-item"]')
    expect(item.text()).toContain("Draft a Non-Disclosure Agreement with the following details")
    await item.trigger("click")
    await flushPromises()

    expect(wrapper.text()).toContain("MUTUAL NDA between Acme and Beta.")
    expect(wrapper.text()).toContain("Missing: Duration")
  })

  it("shows no recent drafts once local data is deleted", async () => {
    const wrapper = mountDraft()
    await flushPromises()

    expect(wrapper.text()).not.toContain("Recent Drafts")
    expect(wrapper.find('[data-testid="draft-history-item"]').exists()).toBe(false)
  })

  it("adds a new draft to the recent list once it is ready", async () => {
    vi.mocked(createDraftJob).mockResolvedValue({ job_id: "job-9" } as never)
    vi.mocked(waitForJob).mockResolvedValue({ status: "completed", result: { draft: "Employment draft.", warnings: [] } } as never)
    const wrapper = mountDraft()
    await flushPromises()
    vi.mocked(listJobs).mockResolvedValue([
      { id: "job-9", type: "draft", status: "completed", query: "Draft a Employment Agreement with the following details:", created_at: "2026-12-09T09:00:00+00:00" },
    ])

    await fillAndGenerate(wrapper)

    expect(wrapper.get('[data-testid="draft-history-item"]').text()).toContain("Draft a Employment Agreement with the following details")
  })
})

it("confirms a dirty template switch and clears the old result only on acceptance", async () => {
  vi.mocked(createDraftJob).mockResolvedValue({ job_id: "draft" } as never)
  vi.mocked(waitForJob).mockResolvedValue({ status: "completed", result: { draft: "Matter A draft", warnings: [] } } as never)
  const confirmSwitch = vi.fn().mockReturnValue(false)
  vi.stubGlobal("confirm", confirmSwitch)
  const wrapper = mountDraft()
  try {
    await fillAndGenerate(wrapper)
    await wrapper.findAll("aside button")[1].trigger("click")
    expect(confirmSwitch).toHaveBeenCalledOnce()
    expect(wrapper.text()).toContain("Matter A draft")
    expect(wrapper.get<HTMLInputElement>('input[placeholder="Company name"]').element.value).toBe("Acme Ltd")
    confirmSwitch.mockReturnValue(true)
    await wrapper.findAll("aside button")[1].trigger("click")
    expect(wrapper.text()).not.toContain("Matter A draft")
    expect(wrapper.get<HTMLInputElement>('input[placeholder="Company or person"]').element.value).toBe("")
  } finally {
    wrapper.unmount()
    vi.unstubAllGlobals()
  }
})

it("focuses the first invalid field and associates its error", async () => {
  const wrapper = mount(DocumentDraftView, {
    attachTo: document.body,
    global: { provide: { [TOAST_KEY as symbol]: { addToast: mockAddToast } } },
  })
  try {
    await wrapper.get("button.btn-primary").trigger("click")
    await flushPromises()
    const input = wrapper.get('input[placeholder="Company name"]')
    expect(document.activeElement).toBe(input.element)
    expect(input.attributes("aria-invalid")).toBe("true")
    expect(wrapper.get(`#${input.attributes("aria-describedby")}`).text()).toBe("Employer name is required")
  } finally { wrapper.unmount() }
})

it("keeps entered details and generated output across app navigation", async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: "/draft", component: DocumentDraftView },
    { path: "/elsewhere", component: { template: "<p>Elsewhere</p>" } },
  ] })
  await router.push("/draft")
  vi.mocked(createDraftJob).mockResolvedValue({ job_id: "draft" } as never)
  vi.mocked(waitForJob).mockResolvedValue({ status: "completed", result: { draft: "Preserved draft", warnings: [] } } as never)
  const wrapper = mount(AppShell, {
    global: { plugins: [router], stubs: { SidebarNav: true, TopBar: true }, provide: { [TOAST_KEY as symbol]: { addToast: mockAddToast } } },
  })
  try {
    await fillAndGenerate(wrapper)
    await router.push("/elsewhere")
    await flushPromises()
    expect(wrapper.text()).not.toContain("Preserved draft")
    await router.push("/draft")
    await flushPromises()
    expect(wrapper.get<HTMLInputElement>('input[placeholder="Company name"]').element.value).toBe("Acme Ltd")
    expect(wrapper.text()).toContain("Preserved draft")
    expect(createDraftJob).toHaveBeenCalledOnce()
  } finally { wrapper.unmount() }
})
