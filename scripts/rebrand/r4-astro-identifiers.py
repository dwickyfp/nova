#!/usr/bin/env python3
"""Rebrand R4, part 1: the assistant's backend identifiers become Astro. Idempotent.

Run from the repository root. Backend files whose names carry ``neva`` move to
the ``astro`` name, and in tracked backend Python every compound identifier
that contains ``neva`` (``NevaAppContext``, ``neva_memory``, ``NEVA_*``,
``test_neva_*``) is renamed with its case kept. The memory store key
``neva-assistant`` becomes ``astro-assistant``; metadata migration
``*_astro_memory_agent_id.sql`` moves the stored rows.

Left for part 2, which ships with the redesigned UI: the standalone word Neva
in prompts, messages and docstrings, and the knowledge library (including the
``neva-workflows`` page). Also kept: ``unevaluated``, the frontend parity fixture's
``neva_specs`` key, the old-setting pattern in ``tests/conftest.py``, lines
marked ``rebrand-<phase>: keep`` and the frontend, which the redesign owns.

Afterwards, from ``backend/``, sort the imports the renames reorder:
``uv run ruff check --select I --fix <changed files>``.
"""

import re
import subprocess
from pathlib import Path

PART_TWO = re.compile(r"knowledge_library/|skill_library/")
TOKEN = re.compile(r"[A-Za-z0-9_]*(?i:neva)[A-Za-z0-9_]*")
#: Old names that must keep matching: the frontend parity fixture's key and the
#: pattern that refuses old test settings.
KEEP = re.compile(r"rebrand-[a-z0-9]+: keep|\"neva_specs\"|NEVA_SQL_PLANNING\)_")
WORDS = {"neva", "Neva", "NEVA"}


def _case(old: str) -> str:
    if old.isupper():
        return "ASTRO"
    return "Astro" if old[0].isupper() else "astro"


def rename_token(match: re.Match[str]) -> str:
    token = match.group()
    if token in WORDS or "nevaluat" in token.lower():
        return token
    return re.sub(r"(?i)neva", lambda m: _case(m.group()), token)


def tracked(*paths: str) -> list[str]:
    out = subprocess.run(
        ["git", "ls-files", "-z", "--", *paths], check=True, capture_output=True, text=True
    ).stdout
    return [name for name in out.split("\0") if name]


def move_files() -> None:
    for name in tracked("backend"):
        base = Path(name).name
        if "neva" in base and not PART_TWO.search(name) and "nevaluat" not in base:
            target = str(Path(name).with_name(base.replace("neva", "astro")))
            subprocess.run(["git", "mv", name, target], check=True)


def rewrite(path: str) -> None:
    with open(path, newline="") as handle:
        source = handle.read()
    lines = []
    for line in source.splitlines(keepends=True):
        if not KEEP.search(line):
            line = TOKEN.sub(rename_token, line)
            line = re.sub(r"neva-assistant(?!-harness)", "astro-assistant", line)
            line = line.replace('f"neva-{', 'f"astro-{').replace('"neva-call-', '"astro-call-')
        lines.append(line)
    result = "".join(lines)
    if result != source:
        with open(path, "w", newline="") as handle:
            handle.write(result)


if __name__ == "__main__":
    move_files()
    for name in tracked("backend"):
        if name.endswith(".py") and not PART_TWO.search(name):
            rewrite(name)
    # Paths to moved files from documentation and CI.
    # Taken from the tree, so a second run still updates paths moved by the first.
    old_names = {
        Path(name).name.replace("astro", "neva"): Path(name).name
        for name in tracked("backend")
        if "astro" in Path(name).name and not PART_TWO.search(name)
    }
    for name in tracked(".github", "docs", "backend", ":(top,glob)*.md"):
        if not name.endswith((".md", ".yml", ".yaml", ".toml", ".sh", ".csv")):
            continue
        with open(name, newline="") as handle:
            text = handle.read()
        updated = text
        for old, new in old_names.items():
            updated = updated.replace(old, new)
        if updated != text:
            with open(name, "w", newline="") as handle:
                handle.write(updated)
