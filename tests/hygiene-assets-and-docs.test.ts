// ABOUTME: Guards launch hygiene across favicon/assets, deleted dead views, and user/security docs.
// ABOUTME: Ensures template starter SVGs, unrouted stub views, and drifted doc claims do not creep back.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function listFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      results.push(...listFiles(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

describe("favicon and unused template assets", () => {
  it("uses the Elefant favicon in index.html and ships public/elefant.svg", () => {
    const html = readFileSync(join(ROOT, "index.html"), "utf8");
    expect(html).toContain('href="/elefant.svg"');
    expect(html).not.toContain("/vite.svg");
    expect(existsSync(join(ROOT, "public", "elefant.svg"))).toBe(true);
  });

  it("removes starter template SVGs with zero remaining references in index.html and src/", () => {
    for (const removed of ["public/vite.svg", "public/tauri.svg", "src/assets/vue.svg"]) {
      expect(existsSync(join(ROOT, removed)), `${removed} should be removed`).toBe(false);
    }

    const scanned = [join(ROOT, "index.html"), ...listFiles(join(ROOT, "src"))];
    for (const file of scanned) {
      if (!/\.(?:html|vue|ts|css)$/.test(file)) continue;
      const content = readFileSync(file, "utf8");
      for (const token of ["vite.svg", "tauri.svg", "vue.svg"]) {
        expect(content, `${file} should not reference ${token}`).not.toContain(token);
      }
    }
  });
});

describe("removed unrouted dead views", () => {
  it("keeps EvalsView, EvidenceReviewView, and PluginsView deleted and unreferenced in src/", () => {
    const removedViews = ["EvalsView.vue", "EvidenceReviewView.vue", "PluginsView.vue"];
    for (const view of removedViews) {
      expect(existsSync(join(ROOT, "src", "views", view)), `${view} should be removed`).toBe(false);
    }

    for (const file of listFiles(join(ROOT, "src"))) {
      if (!/\.(?:vue|ts)$/.test(file)) continue;
      const content = readFileSync(file, "utf8");
      for (const view of removedViews) {
        expect(content, `${file} should not reference ${view}`).not.toContain(view);
      }
    }
  });
});

describe("documentation accuracy guards", () => {
  it("keeps README.md free of Apple-Silicon-only and Pinia drift", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    expect(readme).not.toContain("Apple Silicon only");
    expect(readme).not.toMatch(/\bPinia\b/);
    expect(readme).toContain("Apple Silicon and Intel");
  });

  it("keeps NETWORK.md aligned with host BYOK enforcement, ResearchView opener link, and Sync tab removal", () => {
    const network = readFileSync(join(ROOT, "NETWORK.md"), "utf8");
    expect(network).not.toContain("the host itself accepts all three");
    expect(network).not.toContain("a UI gate only");
    expect(network).not.toContain('Settings\' sync "Test connection"');
    expect(network).toContain("cfg!(debug_assertions)");
    expect(network).toContain("src/views/ResearchView.vue");
    expect(network).toContain("https://elefant.legal");
  });

  it("keeps getting-started and installation guides free of false PDF export, theme toggle, and packaged BYOK claims", () => {
    const gettingStarted = readFileSync(join(ROOT, "agent_docs", "2026-03-05-getting-started.md"), "utf8");
    const installGuide = readFileSync(join(ROOT, "agent_docs", "2026-03-05-installation-guide.md"), "utf8");

    expect(gettingStarted).not.toContain("export to Word or PDF");
    expect(gettingStarted).not.toContain("how the app looks and feels");
    expect(gettingStarted).not.toContain("add an OpenAI or Anthropic API key");
    expect(gettingStarted).not.toContain("unless you explicitly configure a hosted AI provider");
    expect(installGuide).not.toContain("BYOK and Premium modes available in Settings");
    expect(installGuide).toContain("BYOK_SELECTABLE");
  });
});
