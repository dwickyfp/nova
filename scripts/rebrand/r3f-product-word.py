#!/usr/bin/env python3
"""Rename the product word in backend prose and messages for one R3f domain.

Usage, from the repository root:

    python3 scripts/rebrand/r3f-product-word.py <path> [<path> ...]

Each path is a file or a directory. Only tracked ``*.py``, ``*.md``, ``*.json[l]``,
``*.toml``, ``*.yml``, ``*.yaml``, ``*.sql``, ``*.txt``, ``*.sh`` and ``*.example`` files
change. "Nova Studio" becomes "LakeStudio" and the word "Nova" becomes "LakeSpace".
Names the rebrand guard's allowlist keeps stay as written. Lower-case and
upper-case identifiers (``nova_*``, ``NOVA_*``, ``nova://``) are not touched:
they are stored, engine-visible or belong to another phase. A line carrying a
``rebrand-<phase>: keep`` comment is left as it is. The script is idempotent.
Afterwards wrap any line that now exceeds the Ruff line length.
"""

import re
import subprocess
import sys
import tomllib
from pathlib import Path

SUFFIXES = {
    ".py", ".md", ".json", ".jsonl", ".toml", ".yml", ".yaml", ".sql", ".txt", ".sh", ".example",
}
PRODUCT = re.compile(r"\bNova(?: Studio)?\b")
KEEP = re.compile(r"rebrand-[a-z0-9]+: keep")
#: Old names the rebrand guard's allowlist keeps on purpose (stored or external
#: values such as the ML UDF's header); they stay as written.
ALLOWED = [
    re.compile(entry["pattern"])
    for entry in tomllib.loads(
        Path(".github/rebrand-guard/allowlist.toml").read_text()
    ).get("tokens", [])
]


def _product(match: re.Match[str]) -> str:
    return "LakeStudio" if match.group() == "Nova Studio" else "LakeSpace"


def _rename_line(line: str) -> str:
    if KEEP.search(line):
        return line
    kept: list[str] = []

    def hold(match: re.Match[str]) -> str:
        kept.append(match.group())
        return f"\0{len(kept) - 1}\0"

    for pattern in ALLOWED:
        line = pattern.sub(hold, line)
    line = PRODUCT.sub(_product, line)
    return re.sub("\0([0-9]+)\0", lambda m: kept[int(m.group(1))], line)


def rename(path: Path) -> bool:
    try:
        with open(path, newline="") as handle:
            source = handle.read()
    except UnicodeDecodeError:
        return False
    result = "".join(_rename_line(line) for line in source.splitlines(keepends=True))
    if result == source:
        return False
    with open(path, "w", newline="") as handle:
        handle.write(result)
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
