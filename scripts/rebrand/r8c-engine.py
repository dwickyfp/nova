#!/usr/bin/env python3
"""Rebrand R8c: the engine workspace loses its last ``nova`` names.

Idempotent; run from the repository root. Renames, under ``engine/``:

* the persisted Iceberg names the engine writes: table properties and
  snapshot summary keys ``nova.*`` become ``lakespace.*``, staged table names
  ``_nova_creating_`` / ``_nova_replacing_`` and write prefixes ``nova-txn-``
  become ``lakespace``, and the dynamic-table policy digest domain. Tables,
  snapshots, connections and dynamic tables written before stay readable
  through the two compat modules (``lakespace-iceberg/src/legacy.rs`` and
  ``lakespace-sql/src/legacy.rs``), which this script leaves alone;
* the managed credential scheme ``nova://`` becomes ``lakespace://``;
* wire names that were never persisted: the scan descriptor and distributed
  plan magic, the Spark Connect error domain, the migration report format,
  the gateway instance lock key, and the Flight listing keys
  ``nova.table_uuid`` / ``nova.schema_id`` (with their backend reader);
* the fixture and test catalog ``nova`` (``nova.public.t``), test secrets,
  test-stack project, catalog and bucket names, the Java fixture group and
  local variables;
* links to ADR-002, whose file is renamed repository-wide.

Left alone: applied migrations, the policy store's PostgreSQL names (R8f and
R8f2 own ``policy_store.rs`` and its test), protocol document IDs
(``NOVA-TXN-002``), the catalog stack's Compose project (``nova-engine-catalog``,
W5) and lines marked ``rebrand-<phase>: keep`` (upgrade paths for a stack or
database created before), which gain ``rebrand-r8c: keep`` and the final guard's ``rebrand-r8: keep``.

The R1/R2 refusal of old ``NOVA_*`` engine settings was removed by hand in
the same change: LakeSpace starts fresh, so there is nothing to refuse.
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

ADR_OLD = "docs/architecture/native-engine/ADR-002-nova-sql-dialect.md"
ADR_NEW = "docs/architecture/native-engine/ADR-002-lakespace-sql-dialect.md"

SKIP = {
    "engine/crates/lakespace-iceberg/src/legacy.rs",
    "engine/crates/lakespace-sql/src/legacy.rs",
    # The policy store's PostgreSQL tables, session settings and actors (R8f, R8f2).
    "engine/crates/lakespace-gateway/src/policy_store.rs",
    "engine/crates/lakespace-gateway/tests/it/policy_store.rs",
}
SKIP_GLOBS = ("engine/crates/*/migrations/**",)

#: Tokens that keep their spelling (allowlisted elsewhere or history).
PROTECT = re.compile(
    r"NOVA-[A-Z]+-[0-9]{3}|nova-engine-catalog|(?i:unevaluat\w*)|\bnova_admin\b"
)
KEEP = re.compile(r"rebrand-r(?!8c)[0-9a-z]+: keep")

#: Exact rewrites, applied before the general rules.
EXACT = [
    ("ADR-002-nova-sql-dialect", "ADR-002-lakespace-sql-dialect"),
    ("NOVA_RECOVERY_PROTOCOL §", "recovery protocol §"),
    ('b"NOVAICE\\x01"', 'b"LAKESPACE-ICE\\x01"'),
    ("MAGIC: &[u8; 8]", "MAGIC: &[u8; 14]"),
    ("The first byte (0x4E, wire type 6)", "The first byte (0x4C, wire type 4)"),
    ('b"nova1"', 'b"lakespace1"'),
    # Java fixture: the sketch LakeSpace wrote, as a local variable.
    ("Sketch nova =", "Sketch written ="),
    ("hashes(nova)", "hashes(written)"),
    ("nova.getThetaLong", "written.getThetaLong"),
    ("nova.isEstimationMode", "written.isEstimationMode"),
    ("nova.getRetainedEntries", "written.getRetainedEntries"),
    ("(long) nova.getEstimate", "(long) written.getEstimate"),
    # The README describes the app's engine selector, which W5 B2 removes.
    ("With `LAKESPACE_ENGINE=nova`,\n  LakeSpace's monitoring", "LakeSpace's\n  monitoring"),
    ("  With `LAKESPACE_ENGINE=nova`, LakeSpace's API, proxy", "  LakeSpace's API, proxy"),
]

GENERAL = [
    (re.compile(r"NOVA"), "LAKESPACE"),
    (re.compile(r"Nova"), "LakeSpace"),
    (re.compile(r"nova"), "lakespace"),
]


def tracked(*paths: str) -> list[str]:
    out = subprocess.run(["git", "ls-files", "-z", *paths], capture_output=True, check=True)
    return [p for p in out.stdout.decode().split("\0") if p]


def skipped(path: str) -> bool:
    return path in SKIP or any(Path(path).match(g) for g in SKIP_GLOBS) or "/migrations/" in path


def rename_line(line: str) -> str:
    if KEEP.search(line):
        if "nova" in line.lower() and "rebrand-r8c: keep" not in line:
            line = re.sub(
                r"(rebrand-r[0-9a-z]+: keep)", r"\1, rebrand-r8c: keep, rebrand-r8: keep", line, count=1
            )
        return line
    kept: list[str] = []

    def hold(m: re.Match[str]) -> str:
        kept.append(m.group(0))
        return f"\0{len(kept) - 1}\0"

    line = PROTECT.sub(hold, line)
    for rx, new in GENERAL:
        line = rx.sub(new, line)
    return re.sub(r"\0(\d+)\0", lambda m: kept[int(m.group(1))], line)


def rename_text(text: str) -> str:
    for old, new in EXACT:
        text = text.replace(old, new)
    return "".join(rename_line(line) for line in text.splitlines(keepends=True))


def main() -> None:
    if Path(ADR_OLD).exists():
        subprocess.run(["git", "mv", ADR_OLD, ADR_NEW], check=True)
    for path in tracked():
        p = Path(path)
        if not p.is_file():
            continue
        try:
            text = p.read_text()
        except UnicodeDecodeError:
            continue
        if path.startswith("engine/") and not skipped(path):
            new = rename_text(text)
        elif "ADR-002-nova-sql-dialect" in text and not path.startswith(
            ("scripts/rebrand/", ".github/rebrand-guard/", "docs/reports/")
        ):
            new = text.replace("ADR-002-nova-sql-dialect", "ADR-002-lakespace-sql-dialect")
        else:
            continue
        if new != text:
            p.write_text(new)
    # The backend reads the gateway's listing keys.
    reader = Path("backend/app/sql_frontend/engine/lakespace.py")
    text = reader.read_text()
    reader.write_text(
        text.replace('b"nova.table_uuid"', 'b"lakespace.table_uuid"').replace(
            'b"nova.schema_id"', 'b"lakespace.schema_id"'
        )
    )
    # Engineering docs that name the table properties the engine writes.
    for doc in tracked("docs/architecture/native-engine/grammar"):
        p = Path(doc)
        text = p.read_text()
        new = re.sub(
            r"`nova\.(declared-types|change-tracking|row-ttl\.column|row-ttl\.seconds|"
            r"retention-days|txn-id|changes)`",
            r"`lakespace.\1`",
            text,
        )
        new = new.replace("_nova_creating_", "_lakespace_creating_").replace(
            "_nova_replacing_", "_lakespace_replacing_"
        )
        if new != text:
            p.write_text(new)


if __name__ == "__main__":
    main()
