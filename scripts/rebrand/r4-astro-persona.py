#!/usr/bin/env python3
"""Rebrand R4, part 2: the assistant persona says Astro and the product LakeSpace.

Idempotent; run from the repository root. In tracked backend files:

* The word Neva (and the older persona name Nove) becomes Astro.
* Lower-case persona names in code and fixtures follow: test aliases and
  variables named ``neva``, thread ids such as ``neva-thread`` and test users
  such as ``neva.sql.<id>``.
* The knowledge page ``neva-workflows`` becomes ``astro-workflows``, and the
  SQL audit scripts ``*_nove_sql.py`` become ``*_astro_sql.py``.
* In the assistant module and those scripts, which R3f left for this phase,
  the product word Nova becomes LakeSpace with the R3f rules
  (``scripts/rebrand/r3f-product-word.py``).

Left as written: applied metadata migrations, the generated coverage report,
paths to historical evidence under ``docs/`` and the frontend parity fixture
(the redesign owns the frontend), ``unevaluated``, lines marked
``rebrand-<phase>: keep``, and files an open engine branch changes
(``DEFERRED``; rerun with the set emptied once it has merged).
"""

import importlib.util
import re
import subprocess
from pathlib import Path

#: Files an open branch changes that should move after it merges (none now).
DEFERRED: set[str] = set()
SKIP = re.compile(r"^backend/(metadata_migrations/|coverage\.xml$)")
SUFFIXES = {".py", ".md", ".json", ".jsonl", ".toml", ".yml", ".yaml", ".txt", ".sh"}
PRODUCT_SCOPE = re.compile(r"^backend/(app/modules/assistant/|scripts/\w+_(nove|astro)_sql\.py$)")
KEEP = re.compile(r"rebrand-[a-z0-9]+: keep|NEVA_SQL_PLANNING\)_")
#: Names kept inside a line: paths to historical evidence and the frontend
#: parity fixture, which the redesign owns.
PROTECTED = re.compile(
    r"docs/(?:testing/neva/|research/neva-[\w-]+|reports/native-dataviz/neva-[\w.-]+)"
    r"|neva-live-attempt-\d+|neva-parity(?:\.json)?|neva_specs"
)
MOVES = {
    "backend/app/modules/assistant/knowledge_library/neva-workflows.md":
        "backend/app/modules/assistant/knowledge_library/astro-workflows.md",
    "backend/scripts/audit_nove_sql.py": "backend/scripts/audit_astro_sql.py",
    "backend/scripts/judge_nove_sql.py": "backend/scripts/judge_astro_sql.py",
}
RULES = [
    (re.compile(r"\bNeva\b|\bNove\b"), "Astro"),
    (re.compile(r"\bneva-(workflows|thread|files|timezone|live-test)\b"), r"astro-\1"),
    (re.compile(r"\bneva\.(audit|sql)\."), r"astro.\1."),
    (re.compile(r"(?<![A-Za-z])nove([_-])sql"), r"astro\1sql"),
]
#: ``neva`` as a Python name or a bare string, not part of a path or a longer name.
IDENTIFIER = re.compile(r"(?<![\w/.-])neva(?![\w/-])")


def _product_rule():
    spec = importlib.util.spec_from_file_location(
        "r3f_product_word", "scripts/rebrand/r3f-product-word.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module._rename_line


def tracked(*paths: str) -> list[str]:
    out = subprocess.run(
        ["git", "ls-files", "-z", "--", *paths], check=True, capture_output=True, text=True
    ).stdout
    return [name for name in out.split("\0") if name]


def rewrite(path: str, product) -> None:
    with open(path, newline="") as handle:
        try:
            source = handle.read()
        except UnicodeDecodeError:
            return
    lines = []
    for line in source.splitlines(keepends=True):
        if not KEEP.search(line):
            held: list[str] = []

            def hold(match: re.Match[str]) -> str:
                held.append(match.group())
                return f"\x01{len(held) - 1}\x01"  # r3f's rule holds with \0

            line = PROTECTED.sub(hold, line)
            for pattern, replacement in RULES:
                line = pattern.sub(replacement, line)
            if path.endswith(".py"):
                line = IDENTIFIER.sub("astro", line)
            if PRODUCT_SCOPE.search(path):
                line = product(line)
            line = re.sub("\x01([0-9]+)\x01", lambda m: held[int(m.group(1))], line)
        lines.append(line)
    result = "".join(lines)
    if result != source:
        with open(path, "w", newline="") as handle:
            handle.write(result)


if __name__ == "__main__":
    for old, new in MOVES.items():
        if Path(old).exists():
            subprocess.run(["git", "mv", old, new], check=True)
    product = _product_rule()
    for name in tracked("backend"):
        if name in DEFERRED or SKIP.search(name) or Path(name).suffix not in SUFFIXES:
            continue
        rewrite(name, product)
