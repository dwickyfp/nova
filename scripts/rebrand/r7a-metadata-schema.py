#!/usr/bin/env python3
"""Rebrand R7a: the metadata schema nova_meta and its roles nova_meta_* become
lakespace_meta and lakespace_meta_*. Idempotent; run from the repository root.

Applied migrations (``backend/metadata_migrations/0*.sql`` and their
``rollback/`` scripts) keep their bytes and checksums: the migrator reads
``nova_meta`` in them as ``lakespace_meta`` when it applies them, and renames an
existing deployment's schema first (``app/core/metadata_schema.py``). Reports,
design history and the historical source spec keep what they recorded. A line
marked ``rebrand-r7a: keep`` is left as it is.

``nova_metadata`` and other longer words are not this name and stay.
"""

import re
import subprocess
from pathlib import Path

NAME = re.compile(r"\bnova_meta(?![a-z0-9])")
KEEP = re.compile(r"rebrand-r7a: keep")
HISTORY = re.compile(
    r"^(?:backend/metadata_migrations/(?:rollback/)?\d{4}_[^/]+\.sql"
    r"|docs/reports/|docs/design/"
    r"|docs/architecture/production-refactor/source/"
    r"|scripts/rebrand/|\.github/rebrand-guard/|\.github/scripts/test_rebrand_guard\.py)"
)


def main() -> None:
    files = subprocess.run(
        ["git", "grep", "-lI", "-E", r"nova_meta"], capture_output=True, text=True, check=False,
    ).stdout.split()
    changed = 0
    for name in files:
        if HISTORY.match(name):
            continue
        path = Path(name)
        text = path.read_text(encoding="utf-8")
        lines = text.splitlines(keepends=True)
        result = "".join(
            line if KEEP.search(line) else NAME.sub("lakespace_meta", line) for line in lines
        )
        if result != text:
            path.write_text(result, encoding="utf-8")
            changed += 1
    print(f"r7a: {changed} files changed")


if __name__ == "__main__":
    main()
