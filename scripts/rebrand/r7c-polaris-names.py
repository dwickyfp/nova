#!/usr/bin/env python3
"""Rebrand R7c: the Polaris engine principals nova_planner, nova_executor,
nova_writer, nova_maintenance and nova_policy_admin become lakespace_*, their
credential settings NOVA_<PRINCIPAL>_CLIENT_ID/SECRET become LAKESPACE_*, and
the lake's role ARN role/nova-lake becomes role/lakespace-lake. Idempotent;
run from the repository root.

The Polaris realm and the lake catalog keep their names on a deployment that
has them (a realm or catalog cannot be renamed); they are settings with
``lakespace`` defaults, changed by hand. The engine bootstrap moves an earlier
deployment's principal grants to the new principals
(``docker/lakespace-engine/bootstrap.py``). Reports, design history and the
rebrand tooling keep what they recorded. A line marked ``rebrand-r7c: keep``
is left as it is. Runs ``cargo fmt`` in ``engine/`` afterwards.
"""

import re
import subprocess
from pathlib import Path

PRINCIPAL = re.compile(r"\bnova_(planner|executor|writer|maintenance|policy_admin)\b")
SETTING = re.compile(
    r"\bNOVA_(PLANNER|EXECUTOR|WRITER|MAINTENANCE|POLICY_ADMIN|\{\w+\})_CLIENT_(ID|SECRET)\b")
ROLE_ARN = re.compile(r"\brole/nova-lake\b")
KEEP = re.compile(r"rebrand-r7c: keep")
HISTORY = re.compile(
    r"^(?:engine/crates/[^/]+/migrations/"
    r"|backend/metadata_migrations/(?:rollback/)?\d{4}_[^/]+\.sql"
    r"|docs/reports/|docs/design/|docs/architecture/[^ ]*/source/"
    r"|scripts/rebrand/|\.github/rebrand-guard/|\.github/scripts/test_rebrand_guard\.py)"
)


def rename(line: str) -> str:
    line = PRINCIPAL.sub(r"lakespace_\1", line)
    line = SETTING.sub(r"LAKESPACE_\1_CLIENT_\2", line)
    return ROLE_ARN.sub("role/lakespace-lake", line)


def main() -> None:
    files = subprocess.run(
        ["git", "grep", "-lI", "-E", r"nova_|NOVA_|role/nova-lake"],
        capture_output=True, text=True, check=False,
    ).stdout.split()
    changed = 0
    for name in files:
        if HISTORY.match(name):
            continue
        path = Path(name)
        text = path.read_text(encoding="utf-8")
        lines = text.splitlines(keepends=True)
        result = "".join(line if KEEP.search(line) else rename(line) for line in lines)
        if result != text:
            path.write_text(result, encoding="utf-8")
            changed += 1
    subprocess.run(["cargo", "fmt", "--all"], cwd="engine", check=True)
    print(f"r7c: {changed} files changed")


if __name__ == "__main__":
    main()
