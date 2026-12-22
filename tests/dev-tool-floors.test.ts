// ABOUTME: Pins patched dev-tool versions in both package-manager lockfiles.
// ABOUTME: Checks every locked Vitest package and cross-spawn, including nested copies.
// @vitest-environment node

import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

type LockedPackage = { name: string; version: string }

function meetsFloor(version: string, floor: number[]): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)(-[^+]+)?(?:\+.*)?$/.exec(version)
  if (!match) return false
  const difference = Number(match[1]) - floor[0]
    || Number(match[2]) - floor[1]
    || Number(match[3]) - floor[2]
  return difference > 0 || (difference === 0 && !match[4])
}

function checkFloors(packages: LockedPackage[], requiredNames: string[]) {
  for (const name of requiredNames) {
    expect(packages.some((pkg) => pkg.name === name), `missing ${name}`).toBe(true)
  }
  const outdated = packages.filter(({ name, version }) => {
    if (name === "cross-spawn") return !meetsFloor(version, [7, 1, 0])
    if (name === "vitest" || name.startsWith("@vitest/")) {
      return !meetsFloor(version, [4, 1, 0])
    }
    return false
  })
  expect(outdated).toEqual([])
}

describe("dev-tool lockfile floors", () => {
  it("keeps every pnpm dev tool at its patched floor", () => {
    const lock = readFileSync(new URL("../pnpm-lock.yaml", import.meta.url), "utf8")
    const packages = Array.from(
      lock.matchAll(/^  ['"]?(@vitest\/[^@'"\s]+|vitest|cross-spawn)@([^('":\s]+)[^\n]*:/gm),
      (match) => ({ name: match[1], version: match[2] }),
    )
    checkFloors(packages, ["vitest", "cross-spawn"])
  })

  it("keeps every Selenium dev tool at its patched floor", () => {
    const lock = JSON.parse(readFileSync(
      new URL("../selenium-tests/package-lock.json", import.meta.url), "utf8",
    )) as { packages: Record<string, { version: string }> }
    const packages = Object.entries(lock.packages).map(([path, pkg]) => ({
      name: path.split("node_modules/").at(-1)!,
      version: pkg.version,
    }))
    checkFloors(packages, ["cross-spawn"])
  })
})
