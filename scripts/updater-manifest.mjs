// ABOUTME: Builds a Tauri latest.json from the signatures of release updater artifacts.
// ABOUTME: Explicit platform mappings avoid guessing target architectures from filenames.
import { realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

const PLATFORM_PATTERN = /^(darwin|linux|windows)-(aarch64|x86_64|i686)(-\w+)?$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/**
 * GitHub Releases replaces spaces in uploaded asset filenames with dots.
 * Matching that normalization ensures latest.json URLs resolve against the release.
 */
export function githubReleaseAssetName(filename) {
  return filename.replaceAll(" ", ".");
}

export async function buildUpdaterManifest({
  version,
  tag,
  entries,
  pubDate = new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
}) {
  if (!version || !tag || !Array.isArray(entries) || entries.length === 0) {
    throw new Error("Usage: updater-manifest.mjs VERSION TAG PLATFORM=ARTIFACT.sig [...]");
  }
  if (typeof version !== "string" || !SEMVER_PATTERN.test(version)) {
    throw new Error(`Invalid semver version: ${version}`);
  }
  if (tag !== `v${version}`) {
    throw new Error(`Tag must match version (expected v${version}, got ${tag})`);
  }
  const platforms = {};
  for (const entry of entries) {
    const separator = entry.indexOf("=");
    const platform = entry.slice(0, separator);
    const signaturePath = entry.slice(separator + 1);
    if (
      separator < 1
      || !PLATFORM_PATTERN.test(platform)
      || !signaturePath.endsWith(".sig")
      || platforms[platform]
    ) {
      throw new Error(`Invalid or duplicate platform mapping: ${entry}`);
    }
    const artifact = signaturePath.slice(0, -4);
    let artifactInfo;
    try {
      artifactInfo = await stat(artifact);
    } catch {
      throw new Error(`Missing updater artifact: ${artifact}`);
    }
    if (!artifactInfo.isFile()) {
      throw new Error(`Missing updater artifact: ${artifact}`);
    }
    const signature = (await readFile(signaturePath, "utf8")).trim();
    if (!signature) {
      throw new Error(`Empty signature: ${signaturePath}`);
    }
    const assetName = githubReleaseAssetName(basename(artifact));
    platforms[platform] = {
      signature,
      url: `https://github.com/elegantelefant/rumble/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`,
    };
  }
  return { version, pub_date: pubDate, platforms };
}

// node scripts/updater-manifest.mjs VERSION TAG darwin-aarch64=PATH.app.tar.gz.sig [...]
function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const [version, tag, ...entries] = process.argv.slice(2);
  const manifest = await buildUpdaterManifest({ version, tag, entries });
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}
