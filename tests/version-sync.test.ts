// ABOUTME: Verifies the desktop, Rust, and sidecar manifests share one app version.
// ABOUTME: Guards release documentation, archived planning notes, and Rust metadata.

import { existsSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

const read = (relativePath: string) =>
  readFileSync(resolve(repoRoot, relativePath), "utf8")

const cargoVersion = (cargoToml: string) =>
  cargoToml.match(/^version = "([^"]+)"/m)?.[1]

const cargoAuthors = (cargoToml: string) =>
  cargoToml.match(/^authors = \["([^"]+)"\]/m)?.[1]

const sidecarVersion = (pyprojectToml: string) =>
  pyprojectToml.match(/^version = "([^"]+)"/m)?.[1]

describe("release manifest metadata", () => {
  it("keeps every app manifest on the package version", () => {
    const packageJson = JSON.parse(read("package.json")) as { version: string }
    const tauriConfig = JSON.parse(read("src-tauri/tauri.conf.json")) as {
      version: string
    }
    const cargoToml = read("src-tauri/Cargo.toml")
    const pyprojectToml = read("src-tauri/sidecar/pyproject.toml")

    expect(packageJson.version).toBe("0.1.12")
    expect(tauriConfig.version).toBe("../package.json")
    expect(cargoVersion(cargoToml)).toBe(packageJson.version)
    expect(sidecarVersion(pyprojectToml)).toBe(packageJson.version)
  })

  it("keeps literal release versions out of the README", () => {
    const readme = read("README.md")

    expect(readme).not.toMatch(/\d+\.\d+\.\d+/)
    expect(readme).toContain("Elefant - Rumble_<version>_aarch64.dmg")
    expect(readme).toContain("git tag v<version> && git push origin v<version>")
    expect(readme).toContain("CI=true pnpm tauri build")
  })

  it("archives all four planning notes outside the repo root", () => {
    for (const filename of [
      "spec.md",
      "imp_plan.md",
      "2026-04-03-readiness-spec.md",
      "2026-04-03-readiness-imp-plan.md",
    ]) {
      expect(existsSync(resolve(repoRoot, filename)), filename).toBe(false)
      expect(existsSync(resolve(repoRoot, "agent_docs/archive", filename)), filename).toBe(true)
    }
  })

  it("identifies the Cargo package author", () => {
    const cargoToml = read("src-tauri/Cargo.toml")

    expect(cargoAuthors(cargoToml)).toBe("Elegant Elephant Pte Ltd")
  })
})
