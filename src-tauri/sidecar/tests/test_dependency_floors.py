# ABOUTME: Pin patched dependency floors in the shipped sidecar lockfile.
# ABOUTME: Reject missing packages and locked versions below each security floor.

import tomllib
from pathlib import Path

import pytest
from packaging.version import Version


@pytest.mark.parametrize(
    ("name", "minimum"),
    [
        ("certifi", "2026.10.18"),
        ("authlib", "1.9.0"),
        ("pyjwt", "2.14.0"),
        ("anyio", "4.14.2"),
        ("fastmcp", "3.2.0"),
    ],
)
def test_dependency_floor(name, minimum):
    lock_path = Path(__file__).resolve().parents[1] / "uv.lock"
    with lock_path.open("rb") as lock_file:
        packages = tomllib.load(lock_file)["package"]

    versions = [package["version"] for package in packages if package["name"] == name]
    assert versions, f"{name} is missing from uv.lock"
    assert all(Version(version) >= Version(minimum) for version in versions), (
        f"{name} must be >= {minimum}; locked versions: {versions}"
    )
