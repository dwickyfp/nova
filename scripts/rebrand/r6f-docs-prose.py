#!/usr/bin/env python3
"""Rebrand R6f: the product name in the remaining docs prose (Nova -> LakeSpace).

Repeatable and idempotent. Run it from the repository root on any branch,
before or after merging the R6f commit, to apply the same renames to the
branch's own changes:

    python3 scripts/rebrand/r6f-docs-prose.py

It applies the R6e rules (scripts/rebrand/r6e-docs-prose.py: "Nova Studio" ->
"LakeStudio", the word "Nova" -> "LakeSpace" in prose, headings, link text and
Mermaid labels, and links to changed anchors) to the files below. Here the
word also renames inside code blocks, which in these pages hold diagrams, UI
mockups and comments; compound code names (NovaEngine, NOVA_SYSTEM, nova.yaml)
still stay. The files:
  * Markdown directly under docs/ and under docs/sql_docs and docs/roadmap,
    except dated reviews and audits (a date in the file name), which are history;
  * the README of each docs/benchmarks run.

It also gives the run instructions in docs/benchmarks (the READMEs and the
current harness and operations pages) the test settings renamed in R3d,
NOVA_BENCH_* -> LAKESPACE_BENCH_* and the rest of that list, taken from
scripts/rebrand/r3d-test-env.sh. Snowflake fixture objects such as
NOVA_CATALOG_TEST, NOVA_TEST_WH and NOVA_SVC are account names, not settings,
and stay.

Lines that carry `rebrand-<phase>: keep` are skipped. Benchmark results and
other reports stay as written.
"""

from __future__ import annotations

import importlib.util
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATED = ":(exclude,glob)docs/*20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]*.md"
PROSE = (":(glob)docs/*.md", DATED, ":(glob)docs/sql_docs/**/*.md",
         ":(glob)docs/roadmap/*.md", ":(glob)docs/benchmarks/*/README.md")
# Current run instructions; the Snowflake fixture README holds account names only.
RUN_DOCS = (":(glob)docs/benchmarks/*/README.md",
            "docs/benchmarks/studio-capability/HARNESS_V2.md",
            "docs/benchmarks/business-intelligence/operations.md",
            "docs/benchmarks/business-intelligence/failure-modes.md",
            "docs/benchmarks/sql-frontend-migration.md",
            ":(exclude,glob)docs/benchmarks/snowflake-jdbc-*/README.md")


def load_r6e():
    spec = importlib.util.spec_from_file_location("r6e", HERE / "r6e-docs-prose.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def r3d_settings() -> re.Pattern[str]:
    """The R3d test-setting prefix, read from its script so both stay one list."""
    source = (HERE / "r3d-test-env.sh").read_text()
    lists = {"FAMILIES": [], "NAMES": []}
    for name, value in re.findall(r"^(FAMILIES|NAMES)\+?='([^']*)'", source, re.M):
        lists[name].append(value.lstrip("|"))
    families, names = ("|".join(lists[k]) for k in ("FAMILIES", "NAMES"))
    if not families or not names:
        raise SystemExit("could not read the R3d setting names from r3d-test-env.sh")
    return re.compile(rf"\bNOVA_(?=(?:{families})_[A-Z0-9*]|(?:{names})\b)")


def main() -> int:
    if not Path(".git").exists():
        print("run from the repository root", file=sys.stderr)
        return 1
    r6e = load_r6e()
    r6e.rename_docs(*PROSE, fences=True)
    setting = r3d_settings()
    for path in r6e.tracked(*RUN_DOCS):
        lines = path.read_text().splitlines(keepends=True)
        new = [line if r6e.KEEP.search(line) else
               setting.sub("LAKESPACE_", line.replace(
                   "NOVA_NEVA_SQL_PLANNING_RANGER_ACCEPTANCE",
                   "LAKESPACE_ASTRO_SQL_PLANNING_RANGER_ACCEPTANCE"))
               for line in lines]
        if new != lines:
            path.write_text("".join(new))
    print("R6f renames applied; review with: git diff --word-diff")
    return 0


if __name__ == "__main__":
    sys.exit(main())
