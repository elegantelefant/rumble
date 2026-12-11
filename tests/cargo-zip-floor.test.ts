// ABOUTME: Pins the zip security floor on the updater's archive extraction dependency.
// ABOUTME: Allows docx-rs to retain its separate zip version for document writing.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("updater archive extraction dependency", () => {
  it("locks tauri-plugin-updater to zip >= 9.0.5", () => {
    const lockfile = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../src-tauri/Cargo.lock"),
      "utf8",
    );
    const packages = lockfile.split("[[package]]").slice(1);
    const updater = packages.find((entry) =>
      /^name = "tauri-plugin-updater"$/m.test(entry),
    );
    expect(updater, "tauri-plugin-updater must be locked").toBeDefined();

    const dependency = updater!.match(/^ "zip(?: ([^"]+))?",$/m);
    expect(dependency, "updater must depend on zip").not.toBeNull();

    const zipPackages = packages.filter((entry) => {
      if (!/^name = "zip"$/m.test(entry)) return false;
      const version = entry.match(/^version = "([^"]+)"$/m)?.[1];
      return !dependency![1] || version === dependency![1];
    });
    expect(zipPackages, "updater zip dependency must resolve uniquely").toHaveLength(1);

    const version = zipPackages[0].match(/^version = "([^"]+)"$/m)![1];
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    const [major, minor, patch] = version.split(".").map(Number);
    expect(
      major > 9 || (major === 9 && (minor > 0 || patch >= 5)),
      `updater zip ${version} must be >= 9.0.5`,
    ).toBe(true);
  });
});
