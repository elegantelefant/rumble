// ABOUTME: Guards Rumble's wabi-sabi breath motion tokens, cadence, reduced-motion stillness, and BreathMark loaders.
// ABOUTME: Ensures zero legacy spinning/pulsing loaders across src/ and zero em dashes in aligned views.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  createDraftJob,
  createResearchJob,
  createReviewJob,
  extractDocument,
  listJobs,
  listModels,
  listReviewSessions,
  sidecarStatus,
  translate,
  waitForJob,
  waitForResearch,
} from "../src/api/sidecar";
import BreathMark from "../src/components/BreathMark.vue";
import { backendMode } from "../src/composables/backendMode";
import { invalidateModels } from "../src/composables/models";
import { TOAST_KEY } from "../src/composables/toast";
import {
  breathCadenceCss,
  breathCadenceMs,
  DAY_BREATH_MS,
  isNightBreathWindow,
  NIGHT_BREATH_MS,
} from "../src/utils/breathCadence";
import DocumentDraftView from "../src/views/DocumentDraftView.vue";
import DocumentReviewView from "../src/views/DocumentReviewView.vue";
import LoginView from "../src/views/LoginView.vue";
import ResearchView from "../src/views/ResearchView.vue";
import SettingsView from "../src/views/SettingsView.vue";
import SetupView from "../src/views/SetupView.vue";
import TranslationView from "../src/views/TranslationView.vue";

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(),
}));

vi.mock("vue-router", () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    currentRoute: { value: { query: {} } },
  }),
}));

vi.mock("../src/router", () => ({
  setupVerified: { value: false },
}));

vi.mock("../src/api/sidecar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api/sidecar")>()),
  createChat: vi.fn(),
  createDraftJob: vi.fn(),
  createResearchJob: vi.fn(),
  createReviewJob: vi.fn(),
  extractDocument: vi.fn(),
  getChat: vi.fn(),
  getJobResult: vi.fn(),
  health: vi.fn(),
  listJobs: vi.fn(),
  listModels: vi.fn(),
  listReviewSessions: vi.fn(),
  pollResearchResult: vi.fn(),
  ready: vi.fn(),
  seedContext: vi.fn(),
  sidecarStatus: vi.fn(),
  streamMessage: vi.fn(),
  translate: vi.fn(),
  waitForJob: vi.fn(),
  waitForResearch: vi.fn(),
}));

function rootDeclarations(css: string): Record<string, string> {
  const root = css.match(/:root\s*\{([\s\S]*?)\}/);
  if (!root) throw new Error("style.css has no :root block");
  return Object.fromEntries(
    [...root[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]),
  );
}

function collectTextFiles(dir: string): string[] {
  const entries = readdirSync(dir);
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      files.push(...collectTextFiles(full));
    } else if (/\.(?:css|vue|ts|js|html)$/.test(entry)) {
      files.push(full);
    }
  }
  return files.sort();
}

function localTime(hour: number, minute = 0): Date {
  return new Date(2026, 11, 9, hour, minute, 0);
}

function provideToast() {
  return {
    global: {
      stubs: { "router-link": true, RouterLink: true },
      provide: {
        [TOAST_KEY as symbol]: { addToast: vi.fn() },
      },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  backendMode.value = "ollama";
  invalidateModels();
  vi.mocked(invoke).mockImplementation(async (cmd) => {
    if (cmd === "list_templates") return [];
    if (cmd === "get_backend_mode") return "ollama";
    return null;
  });
  vi.mocked(listJobs).mockResolvedValue([]);
  vi.mocked(listReviewSessions).mockResolvedValue([]);
  vi.mocked(listModels).mockResolvedValue({
    models: [{ id: "qwen3:8b", name: "qwen3:8b", provider: "ollama", default: true }],
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("wabi-sabi breath tokens and CSS rules", () => {
  it("declares --ease-breath and --duration-breath in :root", () => {
    const style = readFileSync("src/style.css", "utf8");
    const declared = rootDeclarations(style);
    expect(declared["--ease-breath"]).toBe("cubic-bezier(0.37, 0, 0.63, 1)");
    expect(declared["--duration-breath"]).toBe("4000ms");
  });

  it("defines @keyframes breath and .animate-breath driven by breath tokens", () => {
    const style = readFileSync("src/style.css", "utf8");
    expect(style).toMatch(/@keyframes\s+breath\s*\{[\s\S]*?opacity:\s*[\d.]+;[\s\S]*?transform:\s*scale\(/);
    expect(style).toMatch(
      /\.animate-breath\s*\{[^}]*animation:\s*breath\s+var\(--duration-breath\)\s+var\(--ease-breath\)\s+infinite;/,
    );
  });

  it("holds a still frame under prefers-reduced-motion: reduce", () => {
    const style = readFileSync("src/style.css", "utf8");
    const reducedBlock = style.match(/@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)\s*\{([\s\S]*?\})\s*\}/);
    expect(reducedBlock).not.toBeNull();
    expect(reducedBlock![1]).toMatch(/\.animate-breath\s*\{[\s\S]*?animation:\s*none;/);
    expect(reducedBlock![1]).toMatch(/transform:\s*none;/);
    expect(reducedBlock![1]).toMatch(/opacity:\s*[\d.]+;/);
  });
});

describe("breathCadence time-of-day schedule", () => {
  it("returns 4000ms during daytime hours (04:00 through 21:59)", () => {
    expect(DAY_BREATH_MS).toBe(4000);
    for (const [hour, minute] of [
      [4, 0],
      [9, 30],
      [14, 0],
      [21, 59],
    ]) {
      const time = localTime(hour, minute);
      expect(isNightBreathWindow(time)).toBe(false);
      expect(breathCadenceMs(time)).toBe(4000);
      expect(breathCadenceCss(time)).toBe("4000ms");
    }
  });

  it("returns 5000ms overnight from 22:00 to 04:00", () => {
    expect(NIGHT_BREATH_MS).toBe(5000);
    for (const [hour, minute] of [
      [22, 0],
      [23, 45],
      [0, 0],
      [2, 15],
      [3, 59],
    ]) {
      const time = localTime(hour, minute);
      expect(isNightBreathWindow(time)).toBe(true);
      expect(breathCadenceMs(time)).toBe(5000);
      expect(breathCadenceCss(time)).toBe("5000ms");
    }
  });
});

describe("BreathMark component", () => {
  it("renders data-test, aria-hidden, animate-breath, and time-of-day --duration-breath", () => {
    vi.useFakeTimers();
    vi.setSystemTime(localTime(14, 0));
    const dayMark = mount(BreathMark);
    expect(dayMark.attributes("data-test")).toBe("breath-mark");
    expect(dayMark.attributes("aria-hidden")).toBe("true");
    expect(dayMark.classes()).toContain("animate-breath");
    expect(dayMark.attributes("style")).toContain("--duration-breath: 4000ms");

    vi.setSystemTime(localTime(23, 15));
    const nightMark = mount(BreathMark);
    expect(nightMark.attributes("style")).toContain("--duration-breath: 5000ms");
  });

  it("uses CSS tokens only with no literal colors or hardcoded motion timings", () => {
    const source = readFileSync("src/components/BreathMark.vue", "utf8");
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(source).not.toMatch(/\b(?:rgb|rgba|hsl|hsla)\s*\(/);
    expect(source).not.toMatch(/\b(?:4000ms|5000ms|cubic-bezier)\b/);
    expect(source).toContain("--duration-breath");
  });
});

describe("views swap legacy loaders for BreathMark and avoid em dashes", () => {
  it("LoginView shows BreathMark and keeps Authenticating... busy text while submitting", async () => {
    vi.useFakeTimers();
    const wrapper = mount(LoginView);
    expect(wrapper.find('[data-test="breath-mark"]').exists()).toBe(false);

    await wrapper.find('input[type="password"]').setValue("secret-passphrase");
    await wrapper.find("form").trigger("submit");

    expect(wrapper.find('[data-test="breath-mark"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("Authenticating...");
    expect(wrapper.find(".loading").exists()).toBe(false);
  });

  it("ResearchView shows BreathMark only while isResearching is active", async () => {
    let finishResearch!: (value: unknown) => void;
    vi.mocked(createResearchJob).mockResolvedValue({ report_id: "job-r1", status: "queued" } as never);
    vi.mocked(waitForResearch).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishResearch = resolve;
        }) as never,
    );

    const wrapper = mount(ResearchView, provideToast());
    await flushPromises();
    expect(wrapper.find('[data-test="breath-mark"]').exists()).toBe(false);

    await wrapper.find("textarea").setValue("Enforceability of limitation of liability clauses");
    await wrapper
      .findAll("button")
      .find((b) => b.text() === "Start Research")!
      .trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-test="breath-mark"]').exists()).toBe(true);

    finishResearch({ report_id: "job-r1", status: "completed", result: "Findings ready.", sources: [] });
    await flushPromises();

    expect(wrapper.find('[data-test="breath-mark"]').exists()).toBe(false);
  });

  it("SetupView, DocumentDraftView, DocumentReviewView, SettingsView, and TranslationView render BreathMark while busy", async () => {
    // SetupView checking state
    vi.mocked(sidecarStatus).mockReturnValue(new Promise(() => {}));
    const setupWrapper = mount(SetupView, provideToast());
    expect(setupWrapper.find('[data-test="breath-mark"]').exists()).toBe(true);
    setupWrapper.unmount();

    // DocumentDraftView generating state
    vi.mocked(createDraftJob).mockResolvedValue({ job_id: "draft-1" } as never);
    vi.mocked(waitForJob).mockReturnValue(new Promise(() => {}));
    const draftWrapper = mount(DocumentDraftView, provideToast());
    await flushPromises();
    await draftWrapper.find('input[placeholder="Company name"]').setValue("Acme Legal LLP");
    await draftWrapper.find('input[placeholder="Full name"]').setValue("Jane Doe");
    await draftWrapper.find('input[type="date"]').setValue("2026-01-01");
    await draftWrapper.find('input[placeholder="$100,000"]').setValue("120000");
    await draftWrapper.find('input[placeholder="Role"]').setValue("Counsel");
    await draftWrapper.find("button.btn-primary").trigger("click");
    await flushPromises();
    expect(draftWrapper.find('[data-test="breath-mark"]').exists()).toBe(true);
    draftWrapper.unmount();

    // DocumentReviewView syncing state
    vi.mocked(extractDocument).mockResolvedValue("Clause one.");
    vi.mocked(createReviewJob).mockResolvedValue({ job_id: "review-1" } as never);
    vi.mocked(waitForJob).mockReturnValue(new Promise(() => {}));
    const reviewWrapper = mount(DocumentReviewView, provideToast());
    await flushPromises();
    const fileInput = reviewWrapper.find('input[type="file"]');
    Object.defineProperty(fileInput.element, "files", {
      value: [new File(["Clause one."], "nda.txt", { type: "text/plain" })],
      configurable: true,
    });
    await fileInput.trigger("change");
    await flushPromises();
    expect(reviewWrapper.find('[data-test="breath-mark"]').exists()).toBe(true);
    reviewWrapper.unmount();

    // SettingsView saving state
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "save_settings") return new Promise(() => {});
      return null;
    });
    const settingsWrapper = mount(SettingsView, provideToast());
    await flushPromises();
    await settingsWrapper.find("form").trigger("submit");
    expect(settingsWrapper.find('[data-test="breath-mark"]').exists()).toBe(true);
    settingsWrapper.unmount();

    // TranslationView translating state
    vi.mocked(translate).mockReturnValue(new Promise(() => {}));
    const translationWrapper = mount(TranslationView, provideToast());
    await flushPromises();
    await translationWrapper.find("textarea").setValue("Confidentiality obligations survive termination.");
    await translationWrapper
      .findAll("button")
      .find((b) => b.text() === "Translate")!
      .trigger("click");
    expect(translationWrapper.find('[data-test="breath-mark"]').exists()).toBe(true);
    translationWrapper.unmount();
  });

  it("contains zero em dashes across style.css, breath helpers, and aligned views", () => {
    const checkedFiles = [
      "src/style.css",
      "src/utils/breathCadence.ts",
      "src/components/BreathMark.vue",
      "src/components/ModelDriftBanner.vue",
      "src/components/ModelSelector.vue",
      "src/views/DocumentDraftView.vue",
      "src/views/DocumentReviewView.vue",
      "src/views/LoginView.vue",
      "src/views/ResearchView.vue",
      "src/views/SettingsView.vue",
      "src/views/SetupView.vue",
      "src/views/TranslationView.vue",
    ];
    const violations = checkedFiles.filter((file) => readFileSync(file, "utf8").includes("\u2014"));
    expect(violations).toEqual([]);
  });
});

describe("zero legacy spinners or pulses in src/", () => {
  it("has 0 occurrences of animate-spin, animate-pulse, animate-bounce, .spinner, or @keyframes pulse in src/", () => {
    const banned = /\banimate-spin\b|\banimate-pulse\b|\banimate-bounce\b|\.spinner\b|class="[^"]*\bspinner\b|class="[^"]*\bloading\b|@keyframes\s+pulse\b/;
    const hits: string[] = [];
    for (const file of collectTextFiles("src")) {
      const content = readFileSync(file, "utf8");
      const match = content.match(banned);
      if (match) {
        hits.push(`${file}: ${match[0]}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
