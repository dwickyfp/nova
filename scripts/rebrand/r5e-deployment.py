#!/usr/bin/env python3
"""Rebrand R5e: deployment and CI names. Run from the repository root; idempotent.

* The Compose network ``nova`` becomes ``lakespace``. Docker recreates the
  network on the next ``up``; volumes keep their pinned names.
* CI's disposable projects and directories (``nova-metadata-ci``,
  ``nova-metadata-pg``, ``nova-engine-ci``, ``nova-engine-pg``) become
  ``lakespace-*``.
* ``docker/nova-engine`` moves to ``docker/lakespace-engine``.
* The word Nova becomes LakeSpace in the tracked text below ``docker/``,
  ``deploy/``, ``.github/workflows/`` and ``engine/catalog-stack/``.

Kept: the engine catalog stack's project name ``nova-engine-catalog`` (its
volume names derive from it), the engine state mount ``/nova-engine`` (the
generated gateway configuration in that volume names it), physical names
(R7), ``novaduck`` (R3e), the notebook kernel's display name (renamed with
the backend's kernelspec after R3f), dashboard UIDs and Prometheus job names,
and lines marked ``rebrand-<phase>: keep``. The Grafana datasource rename
also deletes the old provisioned name (a one-time edit, already applied).
"""

import re
import subprocess
from pathlib import Path

ROOTS = ["docker", "deploy", ".github/workflows", "engine/catalog-stack"]
SUFFIXES = {
    ".py",
    ".md",
    ".yml",
    ".yaml",
    ".sh",
    ".sql",
    ".json",
    ".toml",
    ".conf",
    ".example",
    ".Dockerfile",
    ".in",
    "",
}
PRODUCT = re.compile(r"\bNova\b")
KEEP = re.compile(r"rebrand-[a-z0-9]+: keep|display-name \"Python \(Nova\)\"")
NETWORK_ITEM = re.compile(r"^(\s+-\s+)nova(\s*)$")
NETWORK_DEFINITION = re.compile(r"^(  )nova(:\s*)$")
COMPOSE = re.compile(r"^(docker|deploy)/.*\.ya?ml$")


def tracked(*paths: str) -> list[str]:
    out = subprocess.run(
        ["git", "ls-files", "-z", "--", *paths], check=True, capture_output=True, text=True
    ).stdout
    return [name for name in out.split("\0") if name]


def move_engine_directory() -> None:
    if Path("docker/nova-engine").is_dir():
        subprocess.run(["git", "mv", "docker/nova-engine", "docker/lakespace-engine"], check=True)


def rewrite(path: str) -> None:
    file = Path(path)
    if file.suffix not in SUFFIXES and not file.name.startswith(".env"):
        return
    try:
        source = file.read_text()
    except UnicodeDecodeError:
        return
    lines = []
    for line in source.splitlines(keepends=True):
        if not KEEP.search(line):
            line = PRODUCT.sub("LakeSpace", line)
            line = line.replace("nova-metadata-ci", "lakespace-metadata-ci")
            line = line.replace("nova-metadata-pg", "lakespace-metadata-pg")
            line = line.replace("nova-engine-ci", "lakespace-engine-ci")
            line = line.replace("nova-engine-pg", "lakespace-engine-pg")
            line = line.replace("docker/nova-engine", "docker/lakespace-engine")
            line = line.replace("./nova-engine/", "./lakespace-engine/")
            if COMPOSE.match(path):
                body = line.rstrip("\n")
                body = NETWORK_ITEM.sub(r"\1lakespace\2", body)
                body = NETWORK_DEFINITION.sub(r"\1lakespace\2", body)
                line = body + line[len(line.rstrip("\n")) :]
        lines.append(line)
    result = "".join(lines)
    if result != source:
        file.write_text(result)


if __name__ == "__main__":
    move_engine_directory()
    for name in tracked(*ROOTS):
        rewrite(name)
    # Paths to the moved directory from outside the deployment roots.
    for name in tracked(
        ".github/scripts/changed-areas.sh",
        "HOW_TO_RUN.md",
        "backend/tests/unit/test_nova_engine_bootstrap.py",
    ):
        file = Path(name)
        text = file.read_text()
        moved = text.replace("docker/nova-engine", "docker/lakespace-engine")
        if moved != text:
            file.write_text(moved)
    # The CI Ranger overlay extends the engine file's Ranger services, which
    # join the renamed network, so it names the same network.
    # The overlay was removed with Ranger (2026-12-07); a branch that still has it is renamed.
    overlay = Path("backend/docker-compose.test-ranger.yml")
    text = overlay.read_text() if overlay.exists() else ""
    renamed = "".join(
        NETWORK_DEFINITION.sub(r"\1lakespace\2", NETWORK_ITEM.sub(r"\1lakespace\2", line))
        for line in text.splitlines(keepends=True)
    )
    if renamed != text:
        overlay.write_text(renamed)
