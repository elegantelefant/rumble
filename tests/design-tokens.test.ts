// ABOUTME: Pins Rumble's light and dark theme tokens to the Elefant web app's values.
// ABOUTME: Constants are copied from the monorepo at origin/dev, cited by file:line.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import tailwindConfig from "../tailwind.config.js";
import { DARK_MODE_MEDIA_QUERY, syncSystemTheme } from "../src/main";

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

// elefant_monorepo frontend/apps/nuxt/app/assets/css/theme.css (origin/dev), .dark
const WEB_DARK_TOKENS: Record<string, string> = {
  "--background": "#08141A", // :343
  "--foreground": "#E3F3F8", // :344
  "--card": "#0F1F27", // :345
  "--card-foreground": "#E3F3F8", // :346
  "--primary": "#030213", // :349
  "--primary-foreground": "#F7FBFC", // :352
  "--link": "#A3A8E8", // :355
  "--secondary": "#5FBBD0", // :356
  "--secondary-foreground": "#041015", // :357
  "--muted": "#132630", // :358
  "--muted-foreground": "#BBD8E2", // :359
  "--accent": "#49C2E2", // :362
  "--accent-foreground": "#041015", // :364
  "--destructive": "#F06A5C", // :365
  "--destructive-foreground": "#041015", // :366
  "--warning": "#FBBF24", // :370
  "--success": "#7CC4A0", // :374
  "--info": "#6FB0DC", // :376
  "--border": "rgba(227, 243, 248, 0.1)", // :383
  "--input": "#1B4151", // :384
  "--ring": "#A3A8E8", // :385
  "--sidebar": "#0B1A20", // :402
  "--sidebar-foreground": "#E3F3F8", // :403
  "--sidebar-accent": "#5FBBD0", // :407
  "--sidebar-accent-foreground": "#041015", // :408
  "--sidebar-border": "rgba(227, 243, 248, 0.1)", // :410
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

function darkDeclarations(css: string): Record<string, string> {
  const dark = css.match(/\n\.dark\s*\{([\s\S]*?)\}/);
  if (!dark) throw new Error("style.css has no .dark block");
  return Object.fromEntries(
    [...dark[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]),
  );
}

// WCAG 2.2 SC 1.4.11 non-text contrast floor: the least that tells a placeholder from typed text.
const PLACEHOLDER_TEXT_CONTRAST_MIN = 3;
// WCAG 2.2 SC 1.4.3 AA normal-text contrast floor.
const WCAG_AA_TEXT_CONTRAST_MIN = 4.5;

type Rgb = [number, number, number];

// Substitutes every var() in a value with its theme declaration, recursively.
function resolve(value: string, declared: Record<string, string>): string {
  return value.replace(/var\((--[\w-]+)\)/g, (_, name: string) => resolve(declared[name] ?? `missing(${name})`, declared));
}

// A Tailwind arbitrary value (`color:color-mix(in_srgb,...)`) as plain CSS.
function arbitrary(value: string): string {
  return value.replace(/^color:/, "").replace(/_/g, " ");
}

function hex(value: string): Rgb {
  const m = value.trim().match(/^#([0-9a-f]{6})$/i);
  if (!m) throw new Error(`not a hex colour: ${value}`);
  return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) as Rgb;
}

// A resolved hex, rgba(), or `color-mix(in srgb, ...)`, painted over a background RGB.
function paint(value: string, over: Rgb): Rgb {
  const trimmed = value.trim();
  const mixTransparent = trimmed.match(/^color-mix\(in srgb,\s*(#[0-9a-f]{6})\s+([\d.]+)%,\s*transparent\)$/i);
  if (mixTransparent) {
    const alpha = Number(mixTransparent[2]) / 100;
    return hex(mixTransparent[1]).map((c, i) => Math.round(c * alpha + over[i] * (1 - alpha))) as Rgb;
  }
  const mixTwo = trimmed.match(/^color-mix\(in srgb,\s*(#[0-9a-f]{6})\s+([\d.]+)%,\s*(#[0-9a-f]{6})\)$/i);
  if (mixTwo) {
    const weight = Number(mixTwo[2]) / 100;
    const second = hex(mixTwo[3]);
    return hex(mixTwo[1]).map((c, i) => Math.round(c * weight + second[i] * (1 - weight))) as Rgb;
  }
  const rgba = trimmed.match(/^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/i);
  if (rgba) {
    const alpha = Number(rgba[4]);
    return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3])].map((c, i) =>
      Math.round(c * alpha + over[i] * (1 - alpha)),
    ) as Rgb;
  }
  return hex(trimmed);
}

function contrast(a: Rgb, b: Rgb): number {
  const luminance = (rgb: Rgb) => {
    const [r, g, bl] = rgb.map((c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// The utilities a style.css component class applies.
function applied(css: string, selector: string): string {
  const rule = css.match(new RegExp(`\\n\\${selector}\\s*\\{\\s*@apply([^;]+);`));
  if (!rule) throw new Error(`style.css has no ${selector} rule`);
  return rule[1];
}

// The arbitrary value of a resting (unprefixed) utility, e.g. `border` in `border-[var(--x)]`.
function utility(classes: string, prop: string): string | undefined {
  return classes.match(new RegExp(`(?<![\\w:-])${prop}-\\[([^\\]]+)\\]`))?.[1];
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

describe("Rumble's token aliases keep states visible", () => {
  const declared = rootDeclarations(style);
  const colour = (value: string) => resolve(arbitrary(value), declared).toLowerCase();

  it("every hover colour differs from the resting colour it replaces", () => {
    const views = import.meta.glob<string>("../src/**/*.vue", { query: "?raw", import: "default", eager: true });
    const unchanged = Object.entries(views).flatMap(([file, source]) =>
      [...source.matchAll(/["']([^"']*\bhover:[^"']*)["']/g)].flatMap(([, classes]) =>
        [...classes.matchAll(/(?<![\w-])hover:([a-z]+(?:-[a-z]+)*)-\[([^\]]+)\]/g)]
          .filter(([, prop, hover]) => {
            const rest = utility(classes, prop);
            return rest !== undefined && colour(rest) === colour(hover);
          })
          .map(([match]) => `${file.replace("../", "")}: ${match}`),
      ),
    );
    expect(unchanged).toEqual([]);
  });

  it.each([
    ["--card", "a card"],
    ["--muted", "the review drop zone"],
  ])("an .input placeholder stands apart from typed text on %s (%s)", (background) => {
    const input = applied(style, ".input");
    const over = hex(resolve(declared[background], declared));
    const placeholder = paint(colour(utility(input, "placeholder:text")!), over);
    const typed = paint(colour(utility(input, "text")!), over);
    expect(contrast(placeholder, typed)).toBeGreaterThanOrEqual(PLACEHOLDER_TEXT_CONTRAST_MIN);
  });

  it("Setup's error boxes draw a border that shows on the card", () => {
    const setup = readFileSync("src/views/SetupView.vue", "utf8");
    const boxes = [...setup.matchAll(/<p v-if="errorDetail" class="([^"]+)"/g)].map(([, classes]) =>
      classes
        .split(/\s+/)
        .map((name) => (new RegExp(`\\n\\.${name}\\s*\\{`).test(style) ? applied(style, `.${name}`) : name))
        .join(" "),
    );
    const card = hex(resolve(declared["--card"], declared));
    const visible = boxes.map((classes) => {
      const border = utility(classes, "border");
      return /(?<![\w:-])border(?:\s|$)/.test(classes) && border !== undefined && paint(colour(border), card).join() !== card.join();
    });
    expect(boxes.length).toBeGreaterThan(0);
    expect(visible.every(Boolean)).toBe(true);
  });
});

describe("Rumble dark-mode tokens match the web app", () => {
  const light = rootDeclarations(style);
  const darkOnly = darkDeclarations(style);
  const dark = { ...light, ...darkOnly };
  const darkColour = (value: string) => resolve(arbitrary(value), dark).toLowerCase();

  it.each(Object.entries(WEB_DARK_TOKENS))(".dark %s is %s", (name, value) => {
    expect(darkOnly[name]?.toLowerCase()).toBe(value.toLowerCase());
  });

  it("every hover colour differs from the resting colour it replaces in dark mode", () => {
    const views = import.meta.glob<string>("../src/**/*.vue", { query: "?raw", import: "default", eager: true });
    const unchanged = Object.entries(views).flatMap(([file, source]) =>
      [...source.matchAll(/["']([^"']*\bhover:[^"']*)["']/g)].flatMap(([, classes]) =>
        [...classes.matchAll(/(?<![\w-])hover:([a-z]+(?:-[a-z]+)*)-\[([^\]]+)\]/g)]
          .filter(([, prop, hover]) => {
            const rest = utility(classes, prop);
            return rest !== undefined && darkColour(rest) === darkColour(hover);
          })
          .map(([match]) => `${file.replace("../", "")}: ${match}`),
      ),
    );
    expect(unchanged).toEqual([]);
  });

  it.each([
    ["--card", "a card"],
    ["--muted", "the review drop zone"],
  ])("an .input placeholder stands apart from typed text on %s (%s) in dark mode", (background) => {
    const input = applied(style, ".input");
    const over = hex(resolve(dark[background], dark));
    const placeholder = paint(darkColour(utility(input, "placeholder:text")!), over);
    const typed = paint(darkColour(utility(input, "text")!), over);
    expect(contrast(placeholder, typed)).toBeGreaterThanOrEqual(PLACEHOLDER_TEXT_CONTRAST_MIN);
  });

  it("Setup's error boxes draw a visible border on the dark card", () => {
    const setup = readFileSync("src/views/SetupView.vue", "utf8");
    const boxes = [...setup.matchAll(/<p v-if="errorDetail" class="([^"]+)"/g)].map(([, classes]) =>
      classes
        .split(/\s+/)
        .map((name) => (new RegExp(`\\n\\.${name}\\s*\\{`).test(style) ? applied(style, `.${name}`) : name))
        .join(" "),
    );
    const card = hex(resolve(dark["--card"], dark));
    const visible = boxes.map((classes) => {
      const border = utility(classes, "border");
      return /(?<![\w:-])border(?:\s|$)/.test(classes) && border !== undefined && paint(darkColour(border), card).join() !== card.join();
    });
    expect(boxes.length).toBeGreaterThan(0);
    expect(visible.every(Boolean)).toBe(true);
  });

  it.each<[string, string]>([
    ["--foreground", "--background"],
    ["--foreground", "--card"],
    ["--card-foreground", "--card"],
    ["--muted-foreground", "--background"],
    ["--muted-foreground", "--card"],
    ["--muted-foreground", "--muted"],
    ["--link", "--background"],
    ["--link", "--card"],
    ["--link", "--muted"],
    ["--accent", "--background"],
    ["--accent", "--card"],
    ["--accent-foreground", "--accent"],
    ["--secondary-foreground", "--secondary"],
    ["--primary-foreground", "--primary"],
    ["--destructive", "--background"],
    ["--destructive", "--card"],
    ["--destructive-foreground", "--destructive"],
    ["--warning", "--background"],
    ["--warning", "--card"],
    ["--success", "--background"],
    ["--success", "--card"],
    ["--info", "--background"],
    ["--info", "--card"],
    ["--sidebar-foreground", "--sidebar"],
    ["--sidebar-accent-foreground", "--sidebar-accent"],
    ["--accent-700", "--card"],
    ["--accent-700", "--muted"],
    ["--accent-600", "--card"],
    ["--accent-600", "--muted"],
    ["--accent-500", "--card"],
    ["--accent-500", "--muted"],
  ])("dark mode %s on %s meets WCAG AA (>= 4.5:1)", (fgToken, bgToken) => {
    const bg = hex(resolve(dark[bgToken], dark));
    const fg = paint(resolve(dark[fgToken], dark), bg);
    expect(contrast(fg, bg)).toBeGreaterThanOrEqual(WCAG_AA_TEXT_CONTRAST_MIN);
  });
});

describe("Rumble's neutral token scale preserves hierarchy without collapsing", () => {
  const light = rootDeclarations(style);
  const dark = { ...light, ...darkDeclarations(style) };

  it.each([
    ["light", light],
    ["dark", dark],
  ])("in %s mode, --primary-500, --primary-600, and --primary-700 are distinct", (_mode, theme) => {
    const bg = hex(resolve(theme["--background"], theme));
    const resolved = ["--primary-500", "--primary-600", "--primary-700"].map((token) =>
      paint(resolve(theme[token], theme), bg).join(","),
    );
    expect(new Set(resolved).size).toBe(3);
  });

  it.each([
    ["light", light],
    ["dark", dark],
  ])("in %s mode, --primary-50 and --primary-100 are distinct", (_mode, theme) => {
    const bg = hex(resolve(theme["--background"], theme));
    const p50 = paint(resolve(theme["--primary-50"], theme), bg).join(",");
    const p100 = paint(resolve(theme["--primary-100"], theme), bg).join(",");
    expect(p50).not.toBe(p100);
  });

  it.each([
    ["light", light],
    ["dark", dark],
  ])("in %s mode, --primary-800 and --primary-900 are distinct", (_mode, theme) => {
    const bg = hex(resolve(theme["--background"], theme));
    const p800 = paint(resolve(theme["--primary-800"], theme), bg).join(",");
    const p900 = paint(resolve(theme["--primary-900"], theme), bg).join(",");
    expect(p800).not.toBe(p900);
  });

  const themes = { light, dark } as const;

  it.each<["light" | "dark", string, string]>(
    (["--primary-900", "--primary-800", "--primary-700", "--primary-600", "--primary-500"] as const).flatMap((fg) =>
      (["--background", "--card", "--muted"] as const).flatMap((bg): ["light" | "dark", string, string][] => [
        ["light", fg, bg],
        ["dark", fg, bg],
      ]),
    ),
  )("%s mode %s on %s meets WCAG AA (>= 4.5:1)", (mode, fgToken, bgToken) => {
    const theme = themes[mode];
    const bg = hex(resolve(theme[bgToken], theme));
    const fg = paint(resolve(theme[fgToken], theme), bg);
    expect(contrast(fg, bg)).toBeGreaterThanOrEqual(WCAG_AA_TEXT_CONTRAST_MIN);
  });
});

describe("OS dark-mode class sync", () => {
  afterEach(() => {
    document.documentElement.classList.remove("dark");
  });

  function createMockMedia(initialMatches: boolean) {
    let matches = initialMatches;
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    const media = {
      get matches() {
        return matches;
      },
      media: DARK_MODE_MEDIA_QUERY,
      addEventListener: vi.fn((type: string, cb: EventListenerOrEventListenerObject) => {
        if (type === "change" && typeof cb === "function") {
          listeners.add(cb as (event: MediaQueryListEvent) => void);
        }
      }),
      removeEventListener: vi.fn((type: string, cb: EventListenerOrEventListenerObject) => {
        if (type === "change" && typeof cb === "function") {
          listeners.delete(cb as (event: MediaQueryListEvent) => void);
        }
      }),
      emit(nextMatches: boolean) {
        matches = nextMatches;
        const event = { matches: nextMatches, media: DARK_MODE_MEDIA_QUERY } as MediaQueryListEvent;
        for (const cb of listeners) cb(event);
      },
    };
    return media;
  }

  it("applies .dark on boot when OS prefers dark and toggles on live OS changes", () => {
    const media = createMockMedia(true);
    const matchMedia = vi.fn().mockReturnValue(media);

    const stop = syncSystemTheme(document.documentElement, { matchMedia } as unknown as Window);
    expect(matchMedia).toHaveBeenCalledWith(DARK_MODE_MEDIA_QUERY);
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    media.emit(false);
    expect(document.documentElement.classList.contains("dark")).toBe(false);

    media.emit(true);
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    stop();
    expect(media.removeEventListener).toHaveBeenCalledTimes(1);
    media.emit(false);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("removes stale .dark on boot when OS prefers light", () => {
    document.documentElement.classList.add("dark");
    const media = createMockMedia(false);
    const matchMedia = vi.fn().mockReturnValue(media);

    const stop = syncSystemTheme(document.documentElement, { matchMedia } as unknown as Window);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    stop();
  });

  it("supports legacy addListener / removeListener MediaQueryList fallback", () => {
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    const media = {
      matches: false,
      media: DARK_MODE_MEDIA_QUERY,
      addListener: vi.fn((cb: (event: MediaQueryListEvent) => void) => listeners.add(cb)),
      removeListener: vi.fn((cb: (event: MediaQueryListEvent) => void) => listeners.delete(cb)),
    };
    const matchMedia = vi.fn().mockReturnValue(media);

    const stop = syncSystemTheme(document.documentElement, { matchMedia } as unknown as Window);
    expect(document.documentElement.classList.contains("dark")).toBe(false);

    for (const cb of listeners) cb({ matches: true, media: DARK_MODE_MEDIA_QUERY } as MediaQueryListEvent);
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    stop();
    expect(media.removeListener).toHaveBeenCalledTimes(1);
  });

  it("guards cleanly when matchMedia is undefined (e.g. jsdom)", () => {
    document.documentElement.classList.remove("dark");
    const stop = syncSystemTheme(document.documentElement, {});
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(() => stop()).not.toThrow();
  });
});
