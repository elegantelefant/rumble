// ABOUTME: Static security boundary guard for the Tauri webview and its capability manifest.
// ABOUTME: Bans direct network/XSS/dialog APIs in src/ and locks capabilities/default.json to minimal permissions.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC_ROOT = join(ROOT, "src");
const EXCLUDED_MODELS_PREFIX = join("src", "api", "models") + sep;
const CAPABILITIES_PATH = join(ROOT, "src-tauri", "capabilities", "default.json");
const SCANNED_EXTENSIONS = [".vue", ".ts"];

const ALLOWED_PERMISSIONS = [
  "core:default",
  "opener:default",
  "updater:default",
] as const;

type BannedRule = {
  name: string;
  pattern: RegExp;
};

const BANNED_RULES: readonly BannedRule[] = [
  { name: "fetch(", pattern: /\bfetch\s*\(/g },
  { name: "EventSource(", pattern: /\bEventSource\s*\(/g },
  { name: "WebSocket(", pattern: /\bWebSocket\s*\(/g },
  { name: "v-html", pattern: /\bv-html\b/g },
  { name: "innerHTML", pattern: /\binnerHTML\b/g },
  { name: "outerHTML", pattern: /\bouterHTML\b/g },
  { name: "insertAdjacentHTML", pattern: /\binsertAdjacentHTML\b/g },
  { name: "document.write(", pattern: /\bdocument\.write(?:ln)?\s*\(/g },
  { name: "eval(", pattern: /\beval\s*\(/g },
  { name: "new Function", pattern: /\bnew\s+Function\b/g },
  // Follow-up: ban bare confirm( once TranslationView.vue replaces native confirm() with an in-app dialog.
  {
    name: "window.alert/confirm/prompt",
    pattern: /\b(?:window|globalThis)\.(?:alert|confirm|prompt)\b/g,
  },
];

function stripJsComments(code: string): string {
  // Match string/template literals so "//" or "/*" inside strings are preserved,
  // while replacing line and block comments with whitespace/newlines to keep line numbers.
  const tokenPattern =
    /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
  return code.replace(tokenPattern, (match) => {
    if (match.startsWith("//")) return "";
    if (match.startsWith("/*")) return match.replace(/[^\n]/g, "");
    return match;
  });
}

function stripCssComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ""));
}

function stripHtmlComments(code: string): string {
  return code.replace(/<!--[\s\S]*?-->/g, (match) => match.replace(/[^\n]/g, ""));
}

function stripCommentsForFile(filePath: string, source: string): string {
  if (!filePath.endsWith(".vue")) {
    return stripJsComments(source);
  }
  const blockPattern =
    /(<script\b[^>]*>)([\s\S]*?)(<\/script>)|(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi;
  let result = "";
  let lastIndex = 0;

  for (const match of source.matchAll(blockPattern)) {
    const start = match.index ?? 0;
    result += stripHtmlComments(source.slice(lastIndex, start));

    if (match[1] !== undefined) {
      result += match[1] + stripJsComments(match[2]) + match[3];
    } else {
      result += match[4] + stripCssComments(match[5]) + match[6];
    }
    lastIndex = start + match[0].length;
  }

  result += stripHtmlComments(source.slice(lastIndex));
  return result;
}

function listScannedSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const rel = relative(ROOT, full);
    if (rel === join("src", "api", "models") || rel.startsWith(EXCLUDED_MODELS_PREFIX)) {
      continue;
    }
    if (statSync(full).isDirectory()) {
      files.push(...listScannedSourceFiles(full));
    } else if (SCANNED_EXTENSIONS.some((ext) => entry.endsWith(ext))) {
      files.push(full);
    }
  }
  return files.sort();
}

function scanSourceForViolations(filePath: string, source: string): string[] {
  const stripped = stripCommentsForFile(filePath, source);
  const violations: string[] = [];

  for (const rule of BANNED_RULES) {
    rule.pattern.lastIndex = 0;
    for (const match of stripped.matchAll(rule.pattern)) {
      const index = match.index ?? 0;
      const line = stripped.slice(0, index).split("\n").length;
      violations.push(`${filePath}:${line} uses banned API ${rule.name}`);
    }
  }

  return violations;
}

type PermissionEntry =
  | string
  | {
      identifier?: unknown;
      allow?: unknown;
      deny?: unknown;
    };

type CapabilityManifest = {
  identifier?: unknown;
  windows?: unknown;
  permissions?: unknown;
};

function auditCapabilityManifest(manifest: CapabilityManifest): string[] {
  const issues: string[] = [];

  if (!Array.isArray(manifest.windows) || manifest.windows.length === 0) {
    issues.push("windows must be a non-empty array");
  } else {
    for (const win of manifest.windows) {
      if (typeof win !== "string" || win.includes("*")) {
        issues.push(`disallowed wildcard or non-string window target: ${JSON.stringify(win)}`);
      }
    }
  }

  if (!Array.isArray(manifest.permissions)) {
    issues.push("permissions must be an array");
    return issues;
  }

  const allowedSet = new Set<string>(ALLOWED_PERMISSIONS);
  const seen = new Set<string>();

  for (const rawEntry of manifest.permissions as PermissionEntry[]) {
    const isString = typeof rawEntry === "string";
    const identifier = isString
      ? rawEntry
      : rawEntry && typeof rawEntry === "object" && typeof rawEntry.identifier === "string"
        ? rawEntry.identifier
        : "";

    if (!identifier) {
      issues.push(`malformed permission entry: ${JSON.stringify(rawEntry)}`);
      continue;
    }

    if (identifier.includes("*")) {
      issues.push(`wildcard permission forbidden: ${identifier}`);
      continue;
    }

    if (/^shell:/i.test(identifier)) {
      issues.push(`shell permission forbidden: ${identifier}`);
      continue;
    }

    if (/^http:/i.test(identifier)) {
      issues.push(`http plugin permission forbidden: ${identifier}`);
      continue;
    }

    if (/^fs:/i.test(identifier)) {
      const hasExplicitScope =
        !isString &&
        rawEntry &&
        typeof rawEntry === "object" &&
        Array.isArray(rawEntry.allow) &&
        rawEntry.allow.length > 0 &&
        rawEntry.allow.every((entry) => !JSON.stringify(entry).includes("*"));
      issues.push(
        hasExplicitScope
          ? `unapproved fs permission: ${identifier}`
          : `unscoped fs permission forbidden: ${identifier}`,
      );
      continue;
    }

    if (!isString || !allowedSet.has(identifier)) {
      issues.push(`permission outside strict allowlist: ${JSON.stringify(rawEntry)}`);
      continue;
    }

    seen.add(identifier);
  }

  for (const required of ALLOWED_PERMISSIONS) {
    if (!seen.has(required)) {
      issues.push(`missing expected minimal permission: ${required}`);
    }
  }

  return issues;
}

describe("webview IPC XSS and dialog boundary guard", () => {
  it("scans src Vue and TypeScript files excluding generated API models with zero banned APIs", () => {
    const files = listScannedSourceFiles(SRC_ROOT);
    expect(files.length).toBeGreaterThan(0);

    const leakedModels = files.filter((f) => relative(ROOT, f).startsWith(EXCLUDED_MODELS_PREFIX));
    expect(leakedModels).toEqual([]);

    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(ROOT, file);
      const content = readFileSync(file, "utf-8");
      violations.push(...scanSourceForViolations(rel, content));
    }

    expect(
      violations,
      `Webview code must route network through Tauri IPC and avoid unsafe DOM/dialog APIs:\n${violations.join("\n")}`,
    ).toEqual([]);
  });

  it("ignores commented mentions while catching live banned calls", () => {
    const commentedTs = [
      "// fetch('https://example.com')",
      "/* new WebSocket('ws://x'); new EventSource('/s'); el.innerHTML = x; el.outerHTML = x; el.insertAdjacentHTML('beforeend', x); document.write('x'); eval('1'); new Function('return 1'); window.alert('hi') */",
      "const note = 'https://example.com'; // safe url literal",
    ].join("\n");
    expect(scanSourceForViolations("src/example.ts", commentedTs)).toEqual([]);

    const commentedVue = [
      "<template>",
      "  <!-- <div v-html=\"raw\"></div> -->",
      "  <p>You'll stay safe here.</p>",
      "</template>",
      "<script setup lang=\"ts\">",
      "// window.confirm('no')",
      "</script>",
    ].join("\n");
    expect(scanSourceForViolations("src/Example.vue", commentedVue)).toEqual([]);

    const offendingVue = [
      "<template><div v-html=\"raw\"></div></template>",
      "<script setup lang=\"ts\">",
      "fetch('/api');",
      "new EventSource('/events');",
      "new WebSocket('ws://localhost');",
      "document.body.innerHTML = 'x';",
      "document.body.outerHTML = 'y';",
      "document.body.insertAdjacentHTML('beforeend', 'z');",
      "document.write('w');",
      "eval('1 + 1');",
      "new Function('return 1')();",
      "window.alert('a');",
      "window.confirm('b');",
      "window.prompt('c');",
      "</script>",
    ].join("\n");
    const hits = scanSourceForViolations("src/Bad.vue", offendingVue);
    expect(hits).toHaveLength(13);
    expect(hits).toEqual(
      expect.arrayContaining([
        expect.stringContaining("v-html"),
        expect.stringContaining("fetch("),
        expect.stringContaining("EventSource("),
        expect.stringContaining("WebSocket("),
        expect.stringContaining("innerHTML"),
        expect.stringContaining("outerHTML"),
        expect.stringContaining("insertAdjacentHTML"),
        expect.stringContaining("document.write("),
        expect.stringContaining("eval("),
        expect.stringContaining("new Function"),
        expect.stringContaining("src/Bad.vue:12 uses banned API window.alert/confirm/prompt"),
        expect.stringContaining("src/Bad.vue:13 uses banned API window.alert/confirm/prompt"),
        expect.stringContaining("src/Bad.vue:14 uses banned API window.alert/confirm/prompt"),
      ]),
    );
  });
});

describe("Tauri capability boundary guard", () => {
  it("allows only core:default, opener:default, and updater:default", () => {
    const manifest = JSON.parse(readFileSync(CAPABILITIES_PATH, "utf-8")) as CapabilityManifest;
    expect(auditCapabilityManifest(manifest)).toEqual([]);
  });

  it("rejects wildcard, shell, http, and unscoped fs capabilities", () => {
    expect(
      auditCapabilityManifest({
        windows: ["*"],
        permissions: [...ALLOWED_PERMISSIONS],
      }),
    ).toEqual([expect.stringContaining("wildcard")]);

    for (const dangerous of [
      "core:*",
      "shell:allow-execute",
      "http:default",
      "fs:allow-read",
      { identifier: "fs:read-all", allow: ["**"] },
      "dialog:default",
    ]) {
      const issues = auditCapabilityManifest({
        windows: ["main"],
        permissions: [...ALLOWED_PERMISSIONS, dangerous],
      });
      expect(issues.length, `expected rejection for ${JSON.stringify(dangerous)}`).toBeGreaterThan(0);
    }
  });
});
