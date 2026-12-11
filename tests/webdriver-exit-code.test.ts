// ABOUTME: Pins WebDriver CI and npm exit propagation through Selenium teardown.
// ABOUTME: Runs the configured shell command with a failing runner, without Chrome.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = readFileSync(join(root, ".github/workflows/webdriver.yml"), "utf8");
const seleniumPackage = readFileSync(join(root, "selenium-tests/package.json"), "utf8");
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "webdriver-exit-"));
  temporaryDirectories.push(directory);
  const bin = join(directory, "node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(directory, "package.json"), seleniumPackage);
  writeFileSync(join(bin, "xvfb-run"), '#!/bin/sh\nif [ "$1" = "--auto-servernum" ]; then shift; fi\nexec "$@"\n', { mode: 0o755 });
  // Simulate a runner that has already recorded a failing test, then invokes
  // the real teardown. VM import stubs keep this regression test browser-free
  // and runnable after only the root pnpm install (no Selenium dependencies).
  writeFileSync(join(bin, "mocha"), `#!/usr/bin/env -S node --experimental-vm-modules
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { SourceTextModule, SyntheticModule } from 'node:vm';
const helperPath = process.env.WEBDRIVER_HELPER;
const module = new SourceTextModule(readFileSync(helperPath, 'utf8'), {
  initializeImportMeta(meta) { meta.url = pathToFileURL(helperPath).href; },
});
await module.link(async (specifier) => {
  const exports = specifier === 'selenium-webdriver' ? { Builder: class {}, until: {} }
    : specifier === 'selenium-webdriver/chrome.js' ? { default: {} }
    : specifier === 'vite' ? { preview() {} }
    : await import(specifier);
  return new SyntheticModule(Object.keys(exports), function () {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
  });
});
await module.evaluate();
process.exitCode = Number(process.env.FIXTURE_EXIT_CODE);
await module.namespace.stopDriver();
console.log('teardown returned control to the runner');
`, { mode: 0o755 });
  return { directory, bin };
}

function run(command: string, exitCode: number) {
  const { directory, bin } = fixture();
  return spawnSync("bash", ["-e", "-o", "pipefail", "-c", command], {
    cwd: directory,
    encoding: "utf8",
    timeout: 15_000,
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      WEBDRIVER_HELPER: join(root, "selenium-tests/test/helpers.js"),
      FIXTURE_EXIT_CODE: String(exitCode),
      npm_config_cache: join(directory, "npm-cache"),
    },
  });
}

function seleniumCommand() {
  const step = workflow.match(/      - name: Selenium \(Linux\)\n([\s\S]*?)(?=\n      - |$)/)?.[1];
  expect(step, "Linux Selenium step must remain present").toBeDefined();
  expect(step).toMatch(/^        working-directory: selenium-tests$/m);
  expect(step).toMatch(/^        shell: bash$/m);
  expect(workflow).not.toMatch(/continue-on-error:\s*(?:true|\$\{\{)/);
  const command = step?.match(/^        run: (.+)$/m)?.[1];
  expect(command, "Selenium command must be exercised by this test").toBeDefined();
  return command!;
}

describe("WebDriver exit status", () => {
  it("npm test preserves a failure after Selenium teardown", () => {
    const result = run("npm test", 7);
    expect(result.error).toBeUndefined();
    expect(result.stdout).toContain("teardown returned control to the runner");
    expect(result.status, result.stderr).toBe(7);
  });

  it("the workflow fails when the Selenium runner fails", () => {
    const result = run(seleniumCommand(), 7);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(7);
  });

  it("the workflow succeeds when the Selenium runner succeeds", () => {
    const result = run(seleniumCommand(), 0);
    expect(result.error).toBeUndefined();
    expect(result.stdout).toContain("teardown returned control to the runner");
    expect(result.status, result.stderr).toBe(0);
  });
});
