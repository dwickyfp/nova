#!/usr/bin/env python3
"""Rebrand R8f2: names the metadata store keeps. Run from the repository root; idempotent.

Metadata migration 0132 renames them in the database: the session settings
(``nova.principal`` and the rest) and preference keys become ``lakespace.*``,
the service principals ``nova-*`` become ``lakespace-*``, the service roles
``NOVA_WORKER`` and ``NOVA_SERVICE`` become ``LAKESPACE_*``, the built-in owner
``__nova__`` becomes ``__lakespace__``, the skill-body pointer and the
bootstrap marker take the ``lakespace-`` prefix, the audit column
``nova_execution_id`` becomes ``lakespace_execution_id``, a catalog's source
``nova`` becomes ``lakespace`` and a managed connection's credential reference
``nova://<name>`` becomes ``lakespace://<name>``. This script renames the same
names in the code and tests that set, read or write them, and in the gateway's
policy-store client.

Not renamed: the applied migrations and their rollbacks (history), lines
marked ``rebrand-<phase>: keep`` (the readers of values written before the
rename), and the engine's own Flight keys and table properties (R8c).
"""

import re
import subprocess
from pathlib import Path

ROOTS = (
    "backend/app", "backend/scripts", "backend/tests", "backend/metadata_import",
    "backend/.env.example", "engine/crates/lakespace-gateway/src/policy_store.rs",
    "engine/crates/lakespace-gateway/tests/it/policy_store.rs", "frontend/src",
)
SKIP = re.compile(r"backend/metadata_migrations/|scripts/rebrand/")
SUFFIXES = {".py", ".rs", ".ts", ".tsx", ".json", ".example", ".sql", ".md", ".toml"}

SETTINGS = (
    "principal_type|principal|active_role|security_context_version|service_identity|"
    "session_id|request_id|workspace_roles|stage_action|stage_schema|stage_database|"
    "catalog_sync_catalog|catalog_sync_generation|edit_source|tool_usage_stats|skill_share|"
    "semantic_query_count|semantic_reference_list|mcp_oauth_forget|agent_usage_read|"
    "agent_usage_detail|agent_transfer|agent_conversation_read|operations_counters|"
    "must_change_password|news_enabled"
)
PRINCIPALS = (
    "sign-in|ai|pipes|workspace-objects|reconciler|worker|service:|object-ownership|"
    "policy|migration|\\{workload\\}|\\{"
)
RULES = (
    (re.compile(rf"(?<![\w.])nova\.(?=(?:{SETTINGS})\b)"), "lakespace."),
    (re.compile(r"``nova\.``"), "``lakespace.``"),
    (re.compile(r"\bNOVA_(WORKER|SERVICE)\b"), r"LAKESPACE_\1"),
    (re.compile(r"__nova__"), "__lakespace__"),
    (re.compile(r"\bnova-(skill-body|control-bootstrap):v1:"), r"lakespace-\1:v1:"),
    (re.compile(rf"(?<![\w-])nova-(?=(?:{PRINCIPALS}))"), "lakespace-"),
    (re.compile(r"\bnova_(learning|settings_reader|service|task_service_|task_worker_role|task_worker)\b"),
     r"lakespace_\1"),
    (re.compile(r"\bnova_execution_id\b"), "lakespace_execution_id"),
    (re.compile(r"\bnovaExecutionId\b"), "lakespaceExecutionId"),
    (re.compile(r"(?<![\w-])nova://"), "lakespace://"),
    (re.compile(r'"source": "nova"'), '"source": "lakespace"'),
    (re.compile(r"``nova`` or ``engine``"), "``lakespace`` or ``engine``"),
    (re.compile(r"(?<![\w/])nova/stages/"), "lakespace/stages/"),
    (re.compile(r"__nova_artifact__"), "__lakespace_artifact__"),
    (re.compile(r"(?<![\w-])nova-artifact\b"), "lakespace-artifact"),
)


def files() -> list[Path]:
    out = subprocess.run(["git", "ls-files", *ROOTS], check=True, capture_output=True, text=True)
    return [
        Path(p) for p in out.stdout.split()
        if not SKIP.search(p) and (Path(p).suffix in SUFFIXES or p.endswith(".env.example"))
    ]


#: The import contract's source column: StarRocks keeps that name until W5.
SOURCE_COLUMN = '"name": "nova_execution_id"'


def rename(line: str) -> str:
    if "rebrand-" in line or SOURCE_COLUMN in line:
        return line
    for pattern, new in RULES:
        line = pattern.sub(new, line)
    return line


def main() -> None:
    changed = 0
    for path in files():
        text = path.read_text(encoding="utf-8")
        new = "".join(rename(line) for line in text.splitlines(keepends=True))
        if new != text:
            path.write_text(new, encoding="utf-8")
            changed += 1
    print(f"r8f2: {changed} files changed")


if __name__ == "__main__":
    main()
