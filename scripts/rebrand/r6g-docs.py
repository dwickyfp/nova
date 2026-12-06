#!/usr/bin/env python3
"""Rebrand R6g: engineering prose, repository guides and skills. Idempotent.

Run from the repository root. ``skills/nova-page-layout`` moves to
``skills/lakespace-page-layout`` and links follow. The word Nova (and Nova
Studio) becomes LakeSpace (LakeStudio) in the tracked Markdown below
``docs/`` (outside the historical directories the guard allowlists), the root
guides, ``patches/``, ``skills/`` and ``workspace/``.

Left as written: the owner-provided specifications under ``docs/**/source/``,
generated inventories (CSV, JSON), the example notebook,
anti-slop audits, code spans, hyphenated names (``X-Nova-Internal-Token``),
file paths and identifiers that still carry the old name, lines that describe the rename
itself (they name both products or an arrow), and lines marked
``rebrand-<phase>: keep``.
"""

import re
import subprocess
from pathlib import Path

ROOTS = ["docs", "patches", "skills", "workspace", ":(top,glob)*.md"]
HISTORICAL = re.compile(
    r"^docs/(reports|benchmarks|research|proposals|testing|specs)/|/source/|^anti-slop/"
)
PRODUCT = re.compile(r"(?<![-\w])Nova(?: Studio)?(?![-\w])")
CODE = re.compile(r"(`[^`]*`)")
SKIP = re.compile(r"rebrand-[a-z0-9]+: keep|LakeSpace|LakeStudio|Astro|→|->|renam", re.I)
SKILL_OLD, SKILL_NEW = "nova-page-layout", "lakespace-page-layout"
LINKERS = ["frontend/AGENTS.md", "docs/arch-08-validation.md"]


def _product(match: re.Match[str]) -> str:
    return "LakeStudio" if match.group() == "Nova Studio" else "LakeSpace"


def tracked(*paths: str) -> list[str]:
    out = subprocess.run(
        ["git", "ls-files", "-z", "--", *paths], check=True, capture_output=True, text=True
    ).stdout
    return [name for name in out.split("\0") if name]


def rewrite(path: str) -> None:
    file = Path(path)
    source = file.read_text()
    lines = []
    for line in source.splitlines(keepends=True):
        line = line.replace(SKILL_OLD, SKILL_NEW)
        if not SKIP.search(line):
            # Code spans hold literal names and stored values; leave them.
            parts = CODE.split(line)
            line = "".join(
                part if part.startswith("`") else PRODUCT.sub(_product, part) for part in parts
            )
        lines.append(line)
    result = "".join(lines)
    if result != source:
        file.write_text(result)


if __name__ == "__main__":
    if Path(f"skills/{SKILL_OLD}").is_dir():
        subprocess.run(["git", "mv", f"skills/{SKILL_OLD}", f"skills/{SKILL_NEW}"], check=True)
    for name in tracked(*ROOTS):
        if name.endswith(".md") and not HISTORICAL.search(name):
            rewrite(name)
    for name in LINKERS:
        file = Path(name)
        text = file.read_text()
        if SKILL_OLD in text:
            file.write_text(text.replace(SKILL_OLD, SKILL_NEW))
