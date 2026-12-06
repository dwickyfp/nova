"""Read Ranger and write the LakeSpace policy migration plan (ADR-003 D1.6).

Read-only: it reads the roles and policies of LakeSpace's Ranger service and
writes files. Nothing is applied to any engine or to Ranger.

    python -m app.integrations.ranger.migrate --out DIR [--column-types FILE]
        [--snapshot FILE | --from-snapshot FILE]

* ``DIR/nova_grants.sql``: LakeSpace statements in apply order.
* ``DIR/report.json``: the summary, notes, every policy that was not
  translated with its item and reason, information entries (translations
  to know about that need no decision, such as ``mask_hash_as_null``), and
  the source the plan was made from.

``--snapshot FILE`` also writes what was read from Ranger to ``FILE``, so the
plan can be made again offline and the equivalence check (ADR-003 D1.7) tests
LakeSpace against the same roles and policies. ``--from-snapshot FILE`` makes the
plan from such a file instead of reading Ranger. Both name the snapshot's
SHA-256 in the report.

``--column-types`` is a JSON object from ``database.table.column`` to the LakeSpace
type the table migration (ADR-003 D4) gives that column. Row access and
masking policies need it for their argument types; without it they are
reported with ``column_type_unknown``.

The exit status is 0 when the report is empty and 3 when it is not: a
non-empty report needs an owner decision before cutover. It is 4, with no
plan written, when Ranger role names differ only in case: LakeSpace folds role
names to lowercase, so they would become one role.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from app.integrations.ranger.migration import (
    NamespaceMap,
    ObjectNameCollision,
    RoleNameCollision,
    render_sql,
    translate,
)

#: What a snapshot file says it is; a different format or version is refused.
SNAPSHOT_FORMAT = "nova-ranger-snapshot"
SNAPSHOT_VERSION = 1


class SnapshotError(ValueError):
    """A snapshot file that is not one this tool wrote."""


async def _read_ranger() -> tuple[list[dict], list[dict]]:
    from app.integrations.ranger.client import RangerClient

    client = RangerClient()
    return await client.list_roles(), await client.list_policies()


def _service() -> str:
    from app.core.config import settings

    return settings.RANGER_SERVICE_NAME


def write_snapshot(path: Path, service: str, roles: list[dict], policies: list[dict]) -> str:
    """Write what was read from Ranger; returns the file's SHA-256.

    Roles and policies only: they name roles, users, resources and policy
    expressions, never a Ranger or engine credential. The file is still
    governance data, so only its owner may read it.
    """
    body = json.dumps(
        {
            "format": SNAPSHOT_FORMAT,
            "version": SNAPSHOT_VERSION,
            "service": service,
            "taken_at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "roles": roles,
            "policies": policies,
        },
        indent=2,
        sort_keys=True,
    ).encode("utf-8") + b"\n"
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "wb") as file:
        file.write(body)
    os.chmod(path, 0o600)  # an existing file keeps its mode on open
    return hashlib.sha256(body).hexdigest()


def read_snapshot(path: Path) -> tuple[dict[str, Any], str]:
    """A snapshot this tool wrote, and its SHA-256; refuses anything else."""
    body = path.read_bytes()
    try:
        snapshot = json.loads(body)
    except ValueError as error:
        raise SnapshotError(f"{path} is not JSON") from error
    if not isinstance(snapshot, dict) or snapshot.get("format") != SNAPSHOT_FORMAT:
        raise SnapshotError(f"{path} is not a Ranger snapshot")
    if snapshot.get("version") != SNAPSHOT_VERSION:
        raise SnapshotError(f"{path} has snapshot version {snapshot.get('version')!r}")
    for part in ("roles", "policies"):
        rows = snapshot.get(part)
        if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
            raise SnapshotError(f"{path}: {part} is not a list of objects")
    if not isinstance(snapshot.get("service"), str):
        raise SnapshotError(f"{path}: service is not named")
    return snapshot, hashlib.sha256(body).hexdigest()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--column-types", type=Path)
    parser.add_argument("--schema", default="public", help="LakeSpace schema for migrated tables")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--snapshot", type=Path, help="also write what was read from Ranger")
    source.add_argument("--from-snapshot", type=Path, help="plan from a snapshot, not Ranger")
    args = parser.parse_args(argv)

    column_types = {}
    if args.column_types is not None:
        column_types = json.loads(args.column_types.read_text(encoding="utf-8"))
        if not isinstance(column_types, dict):
            parser.error("--column-types must be a JSON object")
    if args.from_snapshot is not None:
        try:
            snapshot, digest = read_snapshot(args.from_snapshot)
        except (OSError, SnapshotError) as error:
            parser.error(str(error))
        roles, policies = snapshot["roles"], snapshot["policies"]
        origin = {
            "snapshot_sha256": digest,
            "service": snapshot["service"],
            "taken_at": snapshot.get("taken_at"),
        }
    else:
        roles, policies = asyncio.run(_read_ranger())
        origin = {"service": _service(), "read_at": datetime.now(UTC).strftime(
            "%Y-%m-%dT%H:%M:%SZ")}
        if args.snapshot is not None:
            origin["snapshot_sha256"] = write_snapshot(
                args.snapshot, origin["service"], roles, policies
            )
    try:
        plan = translate(
            roles, policies, namespace=NamespaceMap(schema=args.schema),
            column_types=column_types,
        )
    except (RoleNameCollision, ObjectNameCollision) as collision:
        # LakeSpace folds role names and plain object names to lowercase; no plan
        # is written for names that would merge. A snapshot, if asked for, is
        # already written.
        print(f"error: {collision}", file=sys.stderr)
        return 4
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "nova_grants.sql").write_text(render_sql(plan), encoding="utf-8")
    report = {
        "source": origin,
        "summary": plan.summary(),
        "notes": plan.notes,
        "reported": [entry.as_dict() for entry in plan.report],
        "info": [entry.as_dict() for entry in plan.info],
    }
    (args.out / "report.json").write_text(
        json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    print(json.dumps(plan.summary(), sort_keys=True))
    return 3 if plan.report else 0


if __name__ == "__main__":
    sys.exit(main())
