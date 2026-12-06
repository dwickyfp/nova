#!/usr/bin/env python3
"""Rename the product word in backend prose and messages for one R3f domain.

Usage, from the repository root:

    python3 scripts/rebrand/r3f-product-word.py <path> [<path> ...]

Each path is a file or a directory. Only tracked ``*.py``, ``*.md``, ``*.json``,
``*.toml``, ``*.yml``, ``*.yaml``, ``*.sql`` and ``*.txt`` files change. "Nova Studio"
becomes "LakeStudio" and the word "Nova" becomes "LakeSpace". Lower-case and
upper-case identifiers (``nova_*``, ``NOVA_*``, ``nova://``) are not touched:
they are stored, engine-visible or belong to another phase. A line carrying a
``rebrand-<phase>: keep`` comment is left as it is. The script is idempotent.
Afterwards wrap any line that now exceeds the Ruff line length.
"""

import re
import subprocess
import sys
from pathlib import Path

SUFFIXES = {".py", ".md", ".json", ".toml", ".yml", ".yaml", ".sql", ".txt"}
PRODUCT = re.compile(r"\bNova(?: Studio)?\b")
KEEP = re.compile(r"rebrand-[a-z0-9]+: keep")


def _product(match: re.Match[str]) -> str:
    return "LakeStudio" if match.group() == "Nova Studio" else "LakeSpace"


def rename(path: Path) -> bool:
    try:
        source = path.read_text()
    except UnicodeDecodeError:
        return False
    lines = [
        line if KEEP.search(line) else PRODUCT.sub(_product, line)
        for line in source.splitlines(keepends=True)
    ]
    result = "".join(lines)
    if result == source:
        return False
    path.write_text(result)
    return True


def files(arguments: list[str]) -> list[Path]:
    """Tracked files only, so local outputs and untracked work stay untouched."""
    missing = [argument for argument in arguments if not Path(argument).exists()]
    if missing:
        raise SystemExit(f"No such path: {', '.join(missing)}")
    listed = subprocess.run(
        ["git", "ls-files", "-z", "--", *arguments], check=True, capture_output=True, text=True
    ).stdout
    return [Path(name) for name in listed.split("\0") if name and Path(name).suffix in SUFFIXES]


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    changed = [str(path) for path in files(sys.argv[1:]) if rename(path)]
    print("\n".join(changed))
