// ABOUTME: Validates updater-manifest.mjs generation, GitHub asset URL normalization, and release wiring.
// ABOUTME: Guards build.yml updater signing, Windows sidecar console=False, and smoke pipe checks (#219).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildUpdaterManifest,
  githubReleaseAssetName,
} from "../scripts/updater-manifest.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rumble-updater-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeSignedArtifact(dir: string, filename: string, signature: string): string {
  const artifactPath = join(dir, filename);
  const sigPath = `${artifactPath}.sig`;
  writeFileSync(artifactPath, "stub-binary-payload");
  writeFileSync(sigPath, signature);
  return sigPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("scripts/updater-manifest.mjs", () => {
  it("builds a Tauri latest.json with normalized GitHub release URLs for every platform", async () => {
    const dir = makeTempDir();
    const darwinArmSig = writeSignedArtifact(
      dir,
      "Elefant.-.Rumble_0.1.12_aarch64.app.tar.gz",
      "sig-darwin-arm64\n",
    );
    const darwinX64Sig = writeSignedArtifact(
      dir,
      "Elefant.-.Rumble_0.1.12_x86_64.app.tar.gz",
      "sig-darwin-x64\n",
    );
    const winNsisSig = writeSignedArtifact(
      dir,
      "Elefant - Rumble_0.1.12_x64-setup.exe",
      "sig-win-nsis\n",
    );
    const winMsiSig = writeSignedArtifact(
      dir,
      "Elefant - Rumble_0.1.12_x64_en-US.msi",
      "sig-win-msi\n",
    );
    const linuxSig = writeSignedArtifact(
      dir,
      "Elefant - Rumble_0.1.12_amd64.AppImage",
      "sig-linux-appimage\n",
    );

    const manifest = await buildUpdaterManifest({
      version: "0.1.12",
      tag: "v0.1.12",
      pubDate: "2026-12-09T07:00:00Z",
      entries: [
        `darwin-aarch64=${darwinArmSig}`,
        `darwin-x86_64=${darwinX64Sig}`,
        `windows-x86_64=${winNsisSig}`,
        `windows-x86_64-nsis=${winNsisSig}`,
        `windows-x86_64-msi=${winMsiSig}`,
        `linux-x86_64=${linuxSig}`,
        `linux-x86_64-appimage=${linuxSig}`,
      ],
    });

    expect(manifest).toEqual({
      version: "0.1.12",
      pub_date: "2026-12-09T07:00:00Z",
      platforms: {
        "darwin-aarch64": {
          signature: "sig-darwin-arm64",
          url: "https://github.com/elegantelefant/rumble/releases/download/v0.1.12/Elefant.-.Rumble_0.1.12_aarch64.app.tar.gz",
        },
        "darwin-x86_64": {
          signature: "sig-darwin-x64",
          url: "https://github.com/elegantelefant/rumble/releases/download/v0.1.12/Elefant.-.Rumble_0.1.12_x86_64.app.tar.gz",
        },
        "windows-x86_64": {
          signature: "sig-win-nsis",
          url: "https://github.com/elegantelefant/rumble/releases/download/v0.1.12/Elefant.-.Rumble_0.1.12_x64-setup.exe",
        },
        "windows-x86_64-nsis": {
          signature: "sig-win-nsis",
          url: "https://github.com/elegantelefant/rumble/releases/download/v0.1.12/Elefant.-.Rumble_0.1.12_x64-setup.exe",
        },
        "windows-x86_64-msi": {
          signature: "sig-win-msi",
          url: "https://github.com/elegantelefant/rumble/releases/download/v0.1.12/Elefant.-.Rumble_0.1.12_x64_en-US.msi",
        },
        "linux-x86_64": {
          signature: "sig-linux-appimage",
          url: "https://github.com/elegantelefant/rumble/releases/download/v0.1.12/Elefant.-.Rumble_0.1.12_amd64.AppImage",
        },
        "linux-x86_64-appimage": {
          signature: "sig-linux-appimage",
          url: "https://github.com/elegantelefant/rumble/releases/download/v0.1.12/Elefant.-.Rumble_0.1.12_amd64.AppImage",
        },
      },
    });
  });

  it("normalizes spaces to dots for GitHub Release asset URLs", () => {
    expect(githubReleaseAssetName("Elefant - Rumble_0.1.12_x64-setup.exe")).toBe(
      "Elefant.-.Rumble_0.1.12_x64-setup.exe",
    );
    expect(githubReleaseAssetName("Elefant.-.Rumble_0.1.12_aarch64.app.tar.gz")).toBe(
      "Elefant.-.Rumble_0.1.12_aarch64.app.tar.gz",
    );
  });

  it("runs as a CLI and writes valid JSON with an RFC 3339 pub_date", () => {
    const dir = makeTempDir();
    const sigPath = writeSignedArtifact(
      dir,
      "Elefant - Rumble_0.2.0_amd64.AppImage",
      "minisign-payload",
    );

    const stdout = execFileSync(
      process.execPath,
      [
        resolve(repoRoot, "scripts/updater-manifest.mjs"),
        "0.2.0",
        "v0.2.0",
        `linux-x86_64=${sigPath}`,
      ],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(stdout) as {
      version: string;
      pub_date: string;
      platforms: Record<string, { signature: string; url: string }>;
    };

    expect(parsed.version).toBe("0.2.0");
    expect(parsed.pub_date).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(parsed.platforms["linux-x86_64"]).toEqual({
      signature: "minisign-payload",
      url: "https://github.com/elegantelefant/rumble/releases/download/v0.2.0/Elefant.-.Rumble_0.2.0_amd64.AppImage",
    });
  });

  it("rejects missing arguments, invalid or duplicate platforms, missing artifacts, and empty signatures", async () => {
    const dir = makeTempDir();
    const validSig = writeSignedArtifact(dir, "Rumble.app.tar.gz", "sig-ok");
    const emptySig = writeSignedArtifact(dir, "Empty.app.tar.gz", "   \n");
    const orphanSig = join(dir, "Orphan.app.tar.gz.sig");
    writeFileSync(orphanSig, "sig-orphan");

    await expect(
      buildUpdaterManifest({ version: "", tag: "v0.1.12", entries: [`darwin-aarch64=${validSig}`] }),
    ).rejects.toThrow("Usage:");

    await expect(
      buildUpdaterManifest({ version: "0.1.12", tag: "v0.1.12", entries: [] }),
    ).rejects.toThrow("Usage:");

    await expect(
      buildUpdaterManifest({
        version: "0.1.12",
        tag: "v0.1.12",
        entries: [`solaris-sparc=${validSig}`],
      }),
    ).rejects.toThrow("Invalid or duplicate platform mapping");

    await expect(
      buildUpdaterManifest({
        version: "0.1.12",
        tag: "v0.1.12",
        entries: [`darwin-aarch64=${validSig.slice(0, -4)}`],
      }),
    ).rejects.toThrow("Invalid or duplicate platform mapping");

    await expect(
      buildUpdaterManifest({
        version: "0.1.12",
        tag: "v0.1.12",
        entries: [`darwin-aarch64=${validSig}`, `darwin-aarch64=${validSig}`],
      }),
    ).rejects.toThrow("Invalid or duplicate platform mapping");

    await expect(
      buildUpdaterManifest({
        version: "0.1.12",
        tag: "v0.1.12",
        entries: [`darwin-aarch64=${orphanSig}`],
      }),
    ).rejects.toThrow("Missing updater artifact:");

    await expect(
      buildUpdaterManifest({
        version: "0.1.12",
        tag: "v0.1.12",
        entries: [`darwin-aarch64=${emptySig}`],
      }),
    ).rejects.toThrow("Empty signature:");
  });

  it("rejects non-semver versions and tag/version mismatches", async () => {
    const dir = makeTempDir();
    const validSig = writeSignedArtifact(dir, "Rumble.app.tar.gz", "sig-ok");

    await expect(
      buildUpdaterManifest({
        version: "1.2",
        tag: "v1.2",
        entries: [`darwin-aarch64=${validSig}`],
      }),
    ).rejects.toThrow("Invalid semver version:");

    await expect(
      buildUpdaterManifest({
        version: "foo",
        tag: "vfoo",
        entries: [`darwin-aarch64=${validSig}`],
      }),
    ).rejects.toThrow("Invalid semver version:");

    await expect(
      buildUpdaterManifest({
        version: "0.1.12",
        tag: "v0.1.13",
        entries: [`darwin-aarch64=${validSig}`],
      }),
    ).rejects.toThrow("Tag must match version");

    await expect(
      buildUpdaterManifest({
        version: "0.1.12",
        tag: "0.1.12",
        entries: [`darwin-aarch64=${validSig}`],
      }),
    ).rejects.toThrow("Tag must match version");

    const prerelease = await buildUpdaterManifest({
      version: "0.1.12-rc.1+build.42",
      tag: "v0.1.12-rc.1+build.42",
      pubDate: "2026-12-09T07:00:00Z",
      entries: [`darwin-aarch64=${validSig}`],
    });
    expect(prerelease.version).toBe("0.1.12-rc.1+build.42");
  });
});

describe("release workflow and Windows sidecar wiring", () => {
  const buildWorkflow = readFileSync(resolve(repoRoot, ".github/workflows/build.yml"), "utf8");
  const tauriConf = JSON.parse(
    readFileSync(resolve(repoRoot, "src-tauri/tauri.conf.json"), "utf8"),
  ) as {
    plugins: { updater: { pubkey: string; endpoints: string[] } };
  };
  const sidecarSpec = readFileSync(
    resolve(repoRoot, "src-tauri/sidecar/sidecar.spec"),
    "utf8",
  );
  const windowsSmoke = readFileSync(
    resolve(repoRoot, "scripts/smoke-windows-install.ps1"),
    "utf8",
  );

  // A release tag without the signing key must fail the build, never publish unsigned updater artifacts.
  it("wires TAURI_SIGNING_PRIVATE_KEY, createUpdaterArtifacts, and VITE_UPDATES_PUBLISHED in build.yml", () => {
    const buildSection = buildWorkflow.slice(0, buildWorkflow.indexOf("  release:"));
    const failClosedIndex = buildSection.indexOf(
      'if [ "${IS_RELEASE_TAG}" = "true" ] && [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then',
    );
    const unsignedFallbackIndex = buildSection.indexOf("skipping updater artifact signing");

    expect(buildWorkflow).toContain(
      "TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}",
    );
    expect(buildWorkflow).toContain(
      "TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}",
    );
    expect(buildWorkflow).toContain('{"bundle":{"createUpdaterArtifacts":true}}');
    expect(failClosedIndex).toBeGreaterThan(-1);
    expect(failClosedIndex).toBeLessThan(unsignedFallbackIndex);
    expect(buildSection).toMatch(
      /if \[ "\$\{IS_RELEASE_TAG\}" = "true" \] && \[ -z "\$\{TAURI_SIGNING_PRIVATE_KEY:-\}" \]; then\s+echo "release tag requires TAURI_SIGNING_PRIVATE_KEY" >&2\s+exit 1\s+fi/,
    );
    expect(buildWorkflow).toContain('if [ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then');
    expect(buildWorkflow).toContain("skipping updater artifact signing");
    expect(buildWorkflow).toContain("export VITE_UPDATES_PUBLISHED=true");
  });

  it("builds macOS app+dmg bundles, versions macOS updater archives per arch, and uploads .sig files", () => {
    const macBundleLines = buildWorkflow.match(/bundle:\s*app,dmg/g) ?? [];
    expect(macBundleLines).toHaveLength(2);

    expect(buildWorkflow).toContain("Elefant.-.Rumble_${version}_${arch}.app.tar.gz");
    expect(buildWorkflow).toContain("src-tauri/target/release/bundle/macos/*.app.tar.gz");
    expect(buildWorkflow).toContain("src-tauri/target/release/bundle/macos/*.app.tar.gz.sig");
    expect(buildWorkflow).toContain("src-tauri/target/release/bundle/msi/*.msi.sig");
    expect(buildWorkflow).toContain("src-tauri/target/release/bundle/nsis/*.exe.sig");
    expect(buildWorkflow).toContain("src-tauri/target/release/bundle/appimage/*.AppImage.sig");
  });

  it("generates artifacts/latest.json via updater-manifest.mjs in the release job and matches tauri.conf.json", () => {
    const releaseSection = buildWorkflow.slice(buildWorkflow.indexOf("  release:"));
    expect(releaseSection).toContain("uses: actions/checkout@v4");
    expect(releaseSection).toContain("node scripts/updater-manifest.mjs");
    expect(releaseSection).toContain("darwin-aarch64=");
    expect(releaseSection).toContain("darwin-x86_64=");
    expect(releaseSection).toContain("windows-x86_64=");
    expect(releaseSection).toContain("windows-x86_64-nsis=");
    expect(releaseSection).toContain("windows-x86_64-msi=");
    expect(releaseSection).toContain("linux-x86_64=");
    expect(releaseSection).toContain("linux-x86_64-appimage=");
    expect(releaseSection).toContain("> artifacts/latest.json");
    expect(releaseSection).not.toContain("skipping latest.json");
    expect(releaseSection).not.toContain("exit 0");
    expect(releaseSection).toMatch(
      /if \[ "\$\{HAS_SIGNING_KEY\}" != "true" \]; then\s+echo "Release job requires TAURI_SIGNING_PRIVATE_KEY" >&2\s+exit 1\s+fi/,
    );
    expect(releaseSection).toMatch(
      /if \[ "\$sig_count" -eq 0 \]; then\s+echo "TAURI_SIGNING_PRIVATE_KEY is configured but no \.sig files were produced" >&2\s+exit 1\s+fi/,
    );

    expect(tauriConf.plugins.updater.pubkey.length).toBeGreaterThan(20);
    expect(tauriConf.plugins.updater.endpoints).toContain(
      "https://github.com/elegantelefant/rumble/releases/latest/download/latest.json",
    );
  });

  it("sets console=False on win32 in sidecar.spec and verifies GUI subsystem plus stdio pipes in Windows smoke", () => {
    expect(sidecarSpec).toContain('CONSOLE = sys.platform != "win32"');
    expect(sidecarSpec).toContain("console=CONSOLE");
    expect(sidecarSpec).not.toMatch(/console\s*=\s*True/);

    expect(windowsSmoke).toContain("$subsystem -ne 2");
    expect(windowsSmoke).toContain("$psi.RedirectStandardOutput = $true");
    expect(windowsSmoke).toContain("$psi.RedirectStandardError = $true");
    expect(windowsSmoke).toContain("PORT:");
    expect(windowsSmoke).toContain("stderr pipe produced no startup log output");
  });
});
