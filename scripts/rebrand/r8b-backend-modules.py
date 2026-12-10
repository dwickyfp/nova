#!/usr/bin/env python3
"""Rebrand R8b: the backend's own module, function, class, route and setting
names lose nova and neva. Idempotent; run from the repository root.

Part 1 renames, in the backend outside ``backend/tests`` and the applied
metadata migrations, and in the notebook kernel (``docker/notebook-runtime``), every remaining ``nova`` to ``lakespace`` (and ``neva``
to ``astro``), keeping case: ``nova_ms`` becomes ``lakespace_ms``,
``NOVA_PLATFORM`` becomes ``LAKESPACE_PLATFORM``, ``nova-workers`` becomes
``lakespace-workers``. Backend files whose names carry ``nova`` move too.

Part 2 applies the compound names part 1 renamed (``nova_attached``,
``application/vnd.nova.payload``, ``/tmp/nova/rpc``) to the code that shares
them: the backend tests and the frontend. The bare word
``nova`` is not propagated; its consumers are edited by hand in the same
change (the notebook cell engine, the reasoning source, the engine name).

Kept, matched by ``PROTECT``:

* names stored in the metadata store that a migration must rename (R8f2): the
  ``nova.*`` session settings and preference keys, service principals and
  roles, the built-in owner ``__nova__``, the skill body prefix, the audit
  column ``nova_execution_id``, the managed stage prefix, the catalog source
  value, the bootstrap marker, the model artifact envelope and URI scheme and the managed connection scheme ``nova://``
  (which the engine also checks, R8c);
* the Flight metadata keys ``nova.table_uuid`` and ``nova.schema_id`` (R8c,
  with the engine);
* StarRocks names, removed in W5 B2;
* paths of docs pages that R8e renames, and of historical evidence;
* ticket and protocol IDs, ordinary words, lines marked ``rebrand-<phase>: keep``;
* the compatibility modules that read old notebooks.

Afterwards, from ``backend/``, sort the imports the renames reorder:
``uv run ruff check --select I --fix <changed files>``.
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

#: Names that stay, longest first where they overlap.
PROTECT = re.compile(
    "|".join(
        (
            # R8f2: metadata session settings and preference keys.
            r"\bnova\.(?:principal(?:_type)?|active_role|security_context_version|session_id"
            r"|request_id|service_identity|workspace_roles|stage_(?:database|schema|action)"
            r"|catalog_sync_(?:catalog|generation)|edit_source|news_enabled"
            r"|must_change_password)\b",
            r"``nova\.``",
            # R8f2: service principals, roles and owners stored in metadata rows.
            r"NOVA_(?:WORKER|SERVICE)\b",
            r"__nova__",
            r"nova-skill-body:v1:",
            r"nova-sign-in|nova-artifact-converter|nova-service:|nova-workspace-objects"
            r"|nova-pipes|nova-reconciler|nova-worker\b(?!-)|nova-ai\b|nova-\{workload\}"
            r"|\bnova_(?:settings_reader|learning|service|task_service_|task_worker(?:_role)?)\b",
            r"nova-control-bootstrap:v1:",
            r"__nova_artifact__|nova-artifact\b",
            r"\bnova_execution_id\b",
            r"nova/stages/",
            r"\"source\": \"nova\"|``nova`` or ``engine``",
            r"lakespace_meta\.nova_\w+|'nova_user'",
            # R8f2 with R8c: the managed connection scheme, which a metadata
            # trigger and the engine's connection store both check.
            r"nova://",
            # R8c: Flight metadata keys the engine sends.
            r"\bnova\.(?:table_uuid|schema_id)\b",
            # W5 B2: StarRocks databases, users and objects.
            r"NOVA_(?:SYSTEM|DEMO|CATALOG|ANALYTICS|SALES|RETAIL_FIELD)\b",
            r"\bnova_(?:admin|starrocks|system)\b",
            r"__nova_stream_\w*|X-Nova-Internal-Token",
            # Docs pages R8e renames, and historical evidence.
            r"arch-20-nova-notebook\.md|13-nova-streams\.md",
            r"docs/(?:benchmarks|reports|research|specs|testing|proposals)/[\w./-]*",
            r"neva-live-attempt-\d+",
            # Tickets, protocol IDs, catalog versions and ordinary words.
            r"\bNOVA-\d+\b|\bNOVA-[A-Z]+-\d{3}\b|nova-openui-\d+",
            r"(?i:\w*supernova\w*|\b(?:in|re)novat\w*|\binovasi\w*|\w*unevaluat\w*|\bgeneva\b)",
        )
    )
)

#: The backend and the notebook kernel, which shares its runtime protocol.
OWNED = ("backend", "docker/notebook-runtime")

#: Files the rename leaves to a later phase or to hand edits.
SKIP_FILES = re.compile(
    r"^backend/(?:tests/|metadata_migrations/(?:0\d+_[^/]*\.sql|rollback/))"
    r"|legacy_notebooks\.py$"
)
OLD = re.compile(r"(?i)nova|neva")


def _case(old: str) -> str:
    new = "lakespace" if old.lower() == "nova" else "astro"
    if old.isupper():
        return new.upper()
    if old[0].isupper():
        return "LakeSpace" if new == "lakespace" else "Astro"
    return new


def rename(text: str) -> str:
    return "".join(
        line if "rebrand-" in line else _rename_line(line)
        for line in text.splitlines(keepends=True)
    )


def _rename_line(text: str) -> str:
    out = []
    last = 0
    for kept in PROTECT.finditer(text):
        out.append(OLD.sub(lambda m: _case(m.group()), text[last:kept.start()]))
        out.append(kept.group())
        last = kept.end()
    out.append(OLD.sub(lambda m: _case(m.group()), text[last:]))
    return "".join(out)


def tracked(*paths: str) -> list[str]:
    out = subprocess.run(
        ["git", "ls-files", "-z", "--", *paths], check=True, capture_output=True, text=True
    ).stdout
    return [name for name in out.split("\0") if name]


def read(path: str) -> str | None:
    raw = Path(path).read_bytes()
    if b"\0" in raw[:8192]:
        return None
    return raw.decode()


def write(path: str, text: str) -> None:
    Path(path).write_bytes(text.encode())


#: Compound names too generic to apply outside the backend's own files.
SHORT = {"nova_sales", "__nova_", "nova.get", "on_nova", "c-nova", "nova-skill"}

COMPOUND = re.compile(r"[A-Za-z0-9_$./:+-]*(?i:nova)[A-Za-z0-9_$./:+-]*")


def owned() -> list[str]:
    return [p for p in tracked(*OWNED) if not SKIP_FILES.search(p)]


def part_one() -> dict[str, str]:
    """Renames owned files; returns the compound names it changed."""
    for name in owned():
        base = Path(name).name
        if OLD.search(base) and rename(base) != base:
            subprocess.run(["git", "mv", name, str(Path(name).with_name(rename(base)))], check=True)
    mapping: dict[str, str] = {}
    for name in owned():
        text = read(name)
        if text is None:
            continue
        new = rename(text)
        if new != text:
            for line_old, line_new in zip(text.splitlines(), new.splitlines()):
                if line_old == line_new:
                    continue
                for token in COMPOUND.findall(line_old):
                    stripped = token.strip("./:-+")
                    if stripped in SHORT or len(stripped) < 7:
                        continue
                    renamed = rename(stripped)
                    if renamed != stripped and renamed in line_new:
                        mapping[stripped] = renamed
            write(name, new)
    return mapping


CONSUMERS = ("backend/tests", "frontend/src")
#: Names the code builds from a prefix (``f"__nova_a{index}"``), so the
#: consumers hold them with a suffix part 1 never saw.
PREFIXED = re.compile(r"(?<![A-Za-z0-9])(?:__nova_\w*|nova_(?:ap|lod|rows|table|pure)_\w*|nova_q\d+)")


def part_two(mapping: dict[str, str]) -> None:
    if not mapping:
        return
    names = sorted(mapping, key=len, reverse=True)
    pattern = re.compile(
        r"(?<![A-Za-z0-9_])(?:" + "|".join(re.escape(n) for n in names) + r")(?![A-Za-z0-9_])"
    )
    for name in tracked(*CONSUMERS):
        if SKIP_FILES.search(name) and not name.startswith("backend/tests/"):
            continue
        text = read(name)
        if text is None:
            continue
        lines = []
        for line in text.splitlines(keepends=True):
            if "rebrand-" not in line:
                line = pattern.sub(lambda m: mapping[m.group()], line)
                line = PREFIXED.sub(lambda m: rename(m.group()), line)
            lines.append(line)
        new = "".join(lines)
        if new != text:
            write(name, new)


#: The compound names part 1 renamed, kept so that later runs (on a branch
#: rebased over this change) still apply them to the consumers.
NAMES = Path(__file__).with_name("r8b-names.json")


if __name__ == "__main__":
    import json

    found = part_one()
    known = json.loads(NAMES.read_text()) if NAMES.exists() else {}
    known.update(found)
    NAMES.write_text(json.dumps(dict(sorted(known.items())), indent=1) + "\n")
    part_two(known)
