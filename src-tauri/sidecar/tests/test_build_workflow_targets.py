# ABOUTME: Pins native macOS runners and DMG bundles in the release build matrix.
# ABOUTME: Keeps the Tauri build native so it matches the PyInstaller sidecar.

import shlex
from pathlib import Path

import yaml

WORKFLOW = Path(__file__).resolve().parents[3] / ".github/workflows/build.yml"


def test_macos_matrix_uses_native_runners_and_dmg_bundles():
    workflow = yaml.safe_load(WORKFLOW.read_text())
    rows = workflow["jobs"]["build"]["strategy"]["matrix"]["include"]
    macos_rows = [row for row in rows if row["target"].endswith("-apple-darwin")]
    assert macos_rows == [
        {"runner": "macos-15", "target": "aarch64-apple-darwin", "bundle": "dmg"},
        {"runner": "macos-15-intel", "target": "x86_64-apple-darwin", "bundle": "dmg"},
    ]


def test_tauri_build_uses_native_target():
    workflow = yaml.safe_load(WORKFLOW.read_text())
    steps = workflow["jobs"]["build"]["steps"]
    build_step = next(step for step in steps if step.get("name") == "Build Tauri app")
    arguments = shlex.split(build_step["run"])
    assert arguments[:3] == ["pnpm", "tauri", "build"]
    assert not any(arg == "--target" or arg.startswith("--target=") for arg in arguments)
