#!/usr/bin/env python3
"""Rebrand R8e part 2: the names left in the backend's tests lose nova and neva.
Idempotent; run from the repository root after R8a to R8f2.

R8a renamed only the names no other area carried. With the application, the
engine, the metadata store and the notebook kernel renamed (R8b to R8f2),
what remains under ``backend/tests/`` is test data and the names the tests
pass to the renamed code: catalog names (``lakespace.public.emp``), service
principals, settings, hosts and fixtures. Every one becomes the new name,
keeping the case: ``nova`` → ``lakespace``, ``Nova`` → ``LakeSpace``,
``NOVA`` → ``LAKESPACE``, ``neva`` → ``astro``.

Left as they are:

- names on the guard's allowlist (StarRocks names until W5, ticket and
  protocol IDs, English words, the Supernova benchmark);
- lines marked ``rebrand-<phase>: keep``: the tests that feed a reader of
  values written before the rename, or check that an old name is refused.

Test files named after a ticket (``test_nova101_second_order_sqli.py``) lose
the ticket prefix; the ticket stays in the module's docstring. The Supernova
benchmark's unit tests are named after what they test (``test_ontology_*``).
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, ".github/scripts")
import rebrand_guard  # noqa: E402

TESTS = "backend/tests/"
OLD = re.compile(r"nova|Nova|NOVA|neva|Neva|NEVA")
NEW = {"nova": "lakespace", "Nova": "LakeSpace", "NOVA": "LAKESPACE",
       "neva": "astro", "Neva": "Astro", "NEVA": "ASTRO"}
KEEP_LINE = re.compile(r"rebrand-[a-z0-9]+: keep")
TICKET_FILE = re.compile(r"(test_)nova\d+_")
SUFFIXES = {".py", ".json", ".yaml", ".yml", ".sql", ".md", ".txt", ".csv", ".toml",
            ".cfg", ".ini", ".sh", ".jsonl", ".ipynb", ".env"}


def tracked() -> list[str]:
    return subprocess.run(["git", "ls-files", "--", TESTS],
                          capture_output=True, text=True, check=True).stdout.split()


def allowlist() -> rebrand_guard.Allowlist:
    phases = rebrand_guard.load_phases(Path(".github/rebrand-guard/phases.toml").read_text())
    return rebrand_guard.load_allowlist(
        Path(".github/rebrand-guard/allowlist.toml").read_text(), phases)


def rename(line: str, tokens: list[re.Pattern[str]]) -> str:
    if KEEP_LINE.search(line):
        return line
    kept = [m.span() for token in tokens for m in token.finditer(line)]

    def swap(match: re.Match[str]) -> str:
        start = match.start()
        if any(a <= start < b for a, b in kept):
            return match.group(0)
        return NEW[match.group(0)]

    return OLD.sub(swap, line)


def move_ticket_files() -> int:
    moved = 0
    for path in tracked():
        name = Path(path).name
        if TICKET_FILE.match(name):
            target = str(Path(path).with_name(TICKET_FILE.sub(r"\1", name, count=1)))
            subprocess.run(["git", "mv", path, target], check=True)
            old_module, new_module = Path(name).stem, Path(target).stem
            for other in subprocess.run(
                ["git", "grep", "-l", old_module], capture_output=True, text=True,
            ).stdout.split():
                text = Path(other).read_text()
                Path(other).write_text(text.replace(old_module, new_module))
            moved += 1
    return moved


def main() -> None:
    moved = move_ticket_files()
    tokens = list(allowlist().tokens)
    changed = 0
    for path in tracked():
        file = Path(path)
        if file.suffix not in SUFFIXES or not file.is_file():
            continue
        text = file.read_text()
        lines = text.split("\n")
        renamed = [rename(line, tokens) for line in lines]
        if renamed != lines:
            file.write_text("\n".join(renamed))
            changed += 1
    for path in tracked():
        name = Path(path).name
        if name.startswith("test_supernova_"):
            target = str(Path(path).with_name(name.replace("supernova", "ontology", 1)))
            subprocess.run(["git", "mv", path, target], check=True)
            moved += 1
            continue
        if OLD.search(name) and not any(t.search(name) for t in tokens):
            target = str(Path(path).with_name(rename(name, tokens)))
            if target != path:
                subprocess.run(["git", "mv", path, target], check=True)
                moved += 1
    print(f"r8e2: {moved} files moved, {changed} files changed")


if __name__ == "__main__":
    main()
