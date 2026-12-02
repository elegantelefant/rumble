// ABOUTME: Pins Rumble's theme tokens to the Elefant web app's values.
// ABOUTME: Constants are copied from the monorepo at origin/dev, cited by file:line.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import tailwindConfig from "../tailwind.config.js";

const style = readFileSync("src/style.css", "utf8");

// elefant_monorepo frontend/apps/nuxt/app/assets/css/theme.css (origin/dev), light :root
const WEB_LIGHT_TOKENS: Record<string, string> = {
  "--background": "#F7FBFC", // :150
  "--foreground": "#132C35", // :151
  "--card": "#ffffff", // :152
  "--card-foreground": "#132C35", // :153
  "--primary": "#030213", // :156
  "--primary-foreground": "#F7FBFC", // :157
  "--link": "#030213", // :162
  "--secondary": "#2E7288", // :163
  "--secondary-foreground": "#F7FBFC", // :164
  "--muted": "#D5E6EB", // :165
  "--muted-foreground": "#1F3C46", // :166
  "--accent": "#166D7E", // :170
  "--accent-foreground": "#E9FBFF", // :174
  "--destructive": "#984637", // :175
  "--destructive-foreground": "#FDF8F8", // :176
  "--warning": "#B45309", // :181
  "--success": "#1F7656", // :187
  "--info": "#236A8E", // :192
  "--border": "#B7D1D9", // :194
  "--input": "#C6DDE4", // :195
  "--ring": "#030213", // :196
  "--sidebar": "#F4F9FB", // :202
  "--sidebar-foreground": "#132C35", // :203
  "--sidebar-accent": "#2E7288", // :206
  "--sidebar-accent-foreground": "#F7FBFC", // :207
  "--sidebar-border": "#B7D1D9", // :208
  "--radius": "0.75rem", // :211
};

// theme.css:61 (--font-body); the family nuxt.config.ts:496 loads
const WEB_FONT_FAMILY = ["DM Sans", "system-ui", "-apple-system", "BlinkMacSystemFont", "Segoe UI", "sans-serif"];

// theme.css:41-44
const WEB_RADIUS = {
  sm: "calc(var(--radius) - 4px)",
  md: "calc(var(--radius) - 2px)",
  lg: "var(--radius)",
  xl: "calc(var(--radius) + 4px)",
};

function rootDeclarations(css: string): Record<string, string> {
  const root = css.match(/:root\s*\{([\s\S]*?)\}/);
  if (!root) throw new Error("style.css has no :root block");
  return Object.fromEntries(
    [...root[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]),
  );
}

describe("Rumble design tokens match the web app", () => {
  const declared = rootDeclarations(style);

  it.each(Object.entries(WEB_LIGHT_TOKENS))("%s is %s", (name, value) => {
    expect(declared[name]?.toLowerCase()).toBe(value.toLowerCase());
  });

  it("every var() the source reads is declared in :root", () => {
    const views = import.meta.glob<string>("../src/**/*.vue", { query: "?raw", import: "default", eager: true });
    const sources = [style, ...Object.values(views)];
    const used = new Set(sources.flatMap((s) => [...s.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1])));
    const missing = [...used].filter((name) => !(name in declared));
    expect(missing).toEqual([]);
  });

  it("no view or component paints a literal colour", () => {
    const views = import.meta.glob<string>("../src/**/*.vue", { query: "?raw", import: "default", eager: true });
    const literal = new RegExp(
      [
        String.raw`\b(?:bg|text|border(?:-[trblxy])?|ring|outline|divide|fill|stroke|from|via|to|shadow|placeholder|accent|caret|decoration)-(?:white|black|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})\b`,
        String.raw`\[#[0-9a-fA-F]{3,8}\]`,
        String.raw`(?:color|background(?:-color)?|fill|stroke)\s*:\s*#[0-9a-fA-F]{3,8}`,
        String.raw`[_,(]\s*(?:white|black)\s*[_,)]`,
      ].join("|"),
      "g",
    );
    const found = Object.entries(views).flatMap(([file, source]) =>
      [...source.matchAll(literal)].map((m) => `${file.replace("../", "")}: ${m[0]}`),
    );
    expect(found).toEqual([]);
  });

  it("the sans font is the web app's DM Sans stack", () => {
    expect(tailwindConfig.theme?.extend?.fontFamily).toEqual({ sans: WEB_FONT_FAMILY });
  });

  it("DM Sans is bundled, not fetched", () => {
    const faces = [...style.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => m[1]);
    const sources = faces.map((face) => face.match(/url\("([^"]+)"\)/)?.[1]);
    expect(faces.every((face) => /font-family:\s*"DM Sans"/.test(face))).toBe(true);
    expect(sources.length).toBeGreaterThan(0);
    expect(sources.every((src) => /^\.\/assets\/fonts\/dm-sans-[\w-]+\.woff2$/.test(src ?? ""))).toBe(true);
  });

  it("the radius scale is the web app's", () => {
    expect(tailwindConfig.theme?.extend?.borderRadius).toEqual(WEB_RADIUS);
  });
});
