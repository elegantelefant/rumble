// ABOUTME: Guards against offering inert Appearance/Theme controls in Settings.
// ABOUTME: Verifies dead appearanceSettings and sidebar layout selects remain absent.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync("src/views/SettingsView.vue", "utf8");

describe("Settings appearance controls", () => {
  it("has no Theme select", () => {
    expect(source).not.toMatch(/<label\b[^>]*>\s*Theme\s*<select\b/);
    expect(source).not.toMatch(/<select\b[^>]*v-model="appearanceSettings\.theme"/);
  });

  it("has no dead appearanceSettings object", () => {
    expect(source).not.toMatch(/const appearanceSettings\b/);
  });

  it("has no dead sidebar layout selects", () => {
    expect(source).not.toMatch(/<label\b[^>]*>\s*Navigation sidebar\s*<select\b/);
    expect(source).not.toMatch(/<label\b[^>]*>\s*Chat\/history sidebar\s*<select\b/);
  });
});
