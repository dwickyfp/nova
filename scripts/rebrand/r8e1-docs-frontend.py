#!/usr/bin/env python3
"""Rebrand R8e part 1: documentation prose and frontend-only names.

Idempotent; run from the repository root. Renames:

* the product words in the prose of the current docs (Markdown under docs/
  outside the history folders, and the tour notebook's text cells): Nova
  becomes LakeSpace and Neva becomes Astro. Code names such as
  ``con.nova(...)``, ``metadata.nova`` or ``nova_role`` are left to the
  phase that renames their owner;
* the files ``docs/arch-20-nova-notebook.md``, ``docs/sql_docs/13-nova-streams.md``
  and ``docs/arch-09-neva-application-assistant.md``, with every link to them
  outside history;
* example hosts, buckets and secret names in the docs (``www.nova.io``,
  ``nova-stages`` and the like);
* frontend-only identifiers: the table drag MIME constant, the "attach"
  action id, the browser token storage key (LakeSpace starts fresh, so the
  key moves without a migration), a connection placeholder, and test
  fixture names.

Lines that describe the rename itself keep their wording with
``rebrand-r8e1: keep``. API fields the backend sends, the notebook format,
StarRocks names (W5 B2) and the policy store's tables are left to R8b, B2
and R8f; R8e part 2 renames the doc references to them after they land.
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

MOVES = {
    "docs/arch-20-nova-notebook.md": "docs/arch-20-lakespace-notebook.md",
    "docs/sql_docs/13-nova-streams.md": "docs/sql_docs/13-lakespace-streams.md",
    "docs/arch-09-neva-application-assistant.md": "docs/arch-09-astro-application-assistant.md",
}
HISTORY = (
    "docs/reports/", "docs/benchmarks/", "docs/research/", "docs/proposals/",
    "docs/testing/", "docs/specs/", "docs/design/", "scripts/rebrand/",
    ".github/rebrand-guard/",
)
DATED = re.compile(r"docs/[^/]*-20\d\d-\d\d-\d\d[^/]*\.md$")
SOURCE = re.compile(r"docs/architecture/[^/]+/source/")

PROSE = [
    (re.compile(r"(?<![\w$./`'\"-])Nova Studio\b"), "LakeStudio"),
    (re.compile(r"(?<![\w$./`'\"-])Nova(?![\w$`'\"]|[-.][A-Za-z0-9_]*[A-Z_])"), "LakeSpace"),
    (re.compile(r"(?<![\w$./`'\"-])Neva(?![\w$`'\"])"), "Astro"),
]
EXAMPLES = [
    ("www.nova.io", "lakespace.example.com"),
    ("pymysql.connect(host=\"www.nova.io\", port=4406, ...)      ", "pymysql.connect(host=\"lakespace.example.com\", port=4406) "),
    ("http://nova-web:8000", "http://lakespace-web:8000"),
    ("thrift://nova-hms:9083", "thrift://lakespace-hms:9083"),
    ("shared_data_from_nova", "shared_data_from_lakespace"),
    ("s3://nova-stages/", "s3://lakespace-stages/"),
    ("minio://nova-stages/", "minio://lakespace-stages/"),
    ("azure://nova-backup/", "azure://lakespace-backup/"),
    ("bucket: nova-stages", "bucket: lakespace-stages"),
    ("/nova-stages/", "/lakespace-stages/"),
    ("`nova-stages`", "`lakespace-stages`"),
    ("  nova-web:\n", "  lakespace-web:\n"),
    ("bucket: nova-backup", "bucket: lakespace-backup"),
    ("bucket: nova-archive-us-east-1", "bucket: lakespace-archive-us-east-1"),
    ("secret:nova/s3-prod", "secret:lakespace/s3-prod"),
    ("/tmp/nova-autopilot-retail", "/tmp/lakespace-autopilot-retail"),
]
FRONTEND = [
    ("NOVA_TABLE_MIME", "LAKESPACE_TABLE_MIME"),
    ('"attach-to-nova"', '"attach-to-lakespace"'),
    ("'nova_access_token'", "'lakespace_access_token'"),
    ("aws://nova/sales-", "aws://lakespace/sales-"),
    ("FROM NOVA_EXAMPLE.orders", "FROM sales.orders"),
    ("nova_sales_orders", "sales_orders"),
    ("nova_mask_phone", "mask_phone"),
    ("NOVA_SVC", "LAKESPACE_SVC"),
    ("NOVA_FIELD_SALES", "FIELD_SALES"),
    ("NOVA_SALES", "SALES"),
    ("NOVA_TASK_DEMO_RUNTIME_ANALYST", "LAKESPACE_TASK_DEMO_RUNTIME_ANALYST"),
]
#: Hand-picked prose the general rules leave (a possessive, a code-like class name).
TEXT_FIXES = [
    ("docs/architecture/native-dataviz/IMPLEMENTATION.md", None, [("Neva's command", "Astro's command")]),
    ("docs/arch-07-mysql-proxy.md", None, [("NovaMySQLProxy", "MySQLProxyServer")]),
    ("docs/research-frontend-patterns.md", None, [("(nova_access_token)", "(lakespace_access_token)")]),
    ("docs/assets/readme/support-nova.svg", None, [
        ("Help sustain Nova", "Help sustain LakeSpace"),
        ("If Nova helps your work", "If LakeSpace helps your work"),
    ]),
]
SUPPORT = ("docs/assets/readme/support-nova.svg", "docs/assets/readme/support-lakespace.svg")
#: Lines that describe the rename keep their wording.
DESCRIBES_RENAME = re.compile(r"rebrand-r6[efg]: keep")


def tracked(*paths: str) -> list[str]:
    out = subprocess.run(["git", "ls-files", "-z", *paths], capture_output=True, check=True)
    return [p for p in out.stdout.decode().split("\0") if p]


def history(path: str) -> bool:
    return path.startswith(HISTORY) or bool(DATED.match(path)) or bool(SOURCE.match(path))


def prose(text: str) -> str:
    out = []
    for line in text.splitlines(keepends=True):
        if DESCRIBES_RENAME.search(line):
            if "rebrand-r8e1: keep" not in line:
                line = re.sub(
                    r"(rebrand-r6[efg]: keep)", r"\1, rebrand-r8e1: keep, rebrand-r8: keep", line, count=1
                )
        else:
            for rx, new in PROSE:
                line = rx.sub(new, line)
        out.append(line)
    return "".join(out)


def main() -> None:
    for old, new in MOVES.items():
        if Path(old).exists():
            subprocess.run(["git", "mv", old, new], check=True)
    links = {Path(o).name: Path(n).name for o, n in MOVES.items()}
    for path in tracked():
        p = Path(path)
        if not p.is_file() or history(path):
            continue
        try:
            text = p.read_text()
        except UnicodeDecodeError:
            continue
        new = text
        for old, renamed in links.items():
            new = new.replace(old, renamed)
        if path.startswith("docs/") and (path.endswith(".md") or path.endswith(".ipynb")):
            new = prose(new)
            for old, renamed in EXAMPLES:
                new = new.replace(old, renamed)
        if path.startswith("frontend/") and path.endswith((".ts", ".tsx")):
            for old, renamed in FRONTEND:
                new = new.replace(old, renamed)
        if new != text:
            p.write_text(new)
    for old, renamed, edits in TEXT_FIXES:
        p = Path(old)
        if p.exists():
            text = p.read_text()
            for a, b in edits:
                text = text.replace(a, b)
            p.write_text(text)
    if Path(SUPPORT[0]).exists():
        subprocess.run(["git", "mv", *SUPPORT], check=True)


if __name__ == "__main__":
    main()
