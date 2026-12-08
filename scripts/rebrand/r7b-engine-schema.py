#!/usr/bin/env python3
"""Rebrand R7b: the engine schema nova_engine and its logins nova_engine_owner
and nova_engine_app become lakespace_engine, lakespace_engine_owner and
lakespace_engine_app. Idempotent; run from the repository root.

Applied engine migrations (``engine/crates/*/migrations/``) keep their bytes:
the bootstraps apply them with the old names read as the new ones, and the
engine bootstrap renames an existing deployment's schema and logins first
(``docker/lakespace-engine/bootstrap.py``). Applied metadata migrations,
reports, design history and the rebrand tooling keep what they recorded. A
line marked ``rebrand-r7b: keep`` is left as it is.

Runs ``cargo fmt`` in ``engine/`` afterwards. ``nova_engine_state`` (the dev
Compose volume) and other longer words are not these names and stay.
"""

import re
import subprocess
from pathlib import Path

NAME = re.compile(r"\bnova_engine(?=_owner\b|_app\b|\b)")
KEEP = re.compile(r"rebrand-r7b: keep")
HISTORY = re.compile(
    r"^(?:engine/crates/[^/]+/migrations/"
    r"|backend/metadata_migrations/(?:rollback/)?\d{4}_[^/]+\.sql"
    r"|docs/reports/|docs/design/"
    r"|docs/architecture/production-refactor/source/"
    r"|scripts/rebrand/|\.github/rebrand-guard/|\.github/scripts/test_rebrand_guard\.py)"
)


def main() -> None:
    files = subprocess.run(
        ["git", "grep", "-lI", "-E", r"nova_engine"], capture_output=True, text=True, check=False,
    ).stdout.split()
    changed = 0
    for name in files:
        if HISTORY.match(name):
            continue
        path = Path(name)
        text = path.read_text(encoding="utf-8")
        lines = text.splitlines(keepends=True)
        result = "".join(
            line if KEEP.search(line) else NAME.sub("lakespace_engine", line) for line in lines
        )
        if result != text:
            path.write_text(result, encoding="utf-8")
            changed += 1
    # Longer names can move a statement past rustfmt's width.
    subprocess.run(["cargo", "fmt", "--all"], cwd="engine", check=True)
    print(f"r7b: {changed} files changed")


if __name__ == "__main__":
    main()
