"""Apply a Ranger snapshot and gate the committed privileges against the pinned offline oracle."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path
from typing import Any

import psycopg
from psycopg.rows import dict_row

from app.core.metadata_db import MetadataOutcomeUnknown
from app.core.metadata_process import open_process_metadata
from app.integrations.ranger.applied_store import (
    ApplyRefused,
    apply_data_policies,
    apply_grants,
    live_catalog,
    readback,
)
from app.integrations.ranger.apply_gate import check, tables_for_gate
from app.integrations.ranger.migrate import read_snapshot
from app.integrations.ranger.migration import NamespaceMap, translate
from app.modules.access_control.security_context import SecurityContext


def report(path: Path, value: dict[str, Any]) -> None:
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as out:
        try:
            json.dump(value, out, indent=2, sort_keys=True)
            out.write("\n")
            out.flush()
            os.fsync(out.fileno())
            os.replace(out.name, path)
        finally:
            Path(out.name).unlink(missing_ok=True)


ORACLE = Path(__file__).resolve().parents[4] / "engine/fixtures/ranger-oracle.sh"


async def run(args: argparse.Namespace) -> int:
    snapshot, digest = read_snapshot(args.snapshot)
    inventory_bytes = args.tables.read_bytes()
    inventory = json.loads(inventory_bytes)
    if not isinstance(inventory, list) or not inventory:
        raise ApplyRefused("The table inventory must be a nonempty list")
    namespace = NamespaceMap(schema=args.schema)
    types = {
        f"{t['database']}.{t['name']}.{c['name']}": c["lakespace"]
        for t in inventory
        for c in t["columns"]
    }
    plan = translate(
        snapshot["roles"], snapshot["policies"], namespace=namespace, column_types=types
    )
    evidence = {
        "snapshot_sha256": digest,
        "inventory_sha256": hashlib.sha256(inventory_bytes).hexdigest(),
    }
    # The member-role disposition is the cutover's recorded R3 decision.
    held = [item.as_dict() for item in plan.report if item.reason != "member_role"]
    if held:
        report(args.report, {**evidence, "status": "HELD", "reported": held})
        return 3

    actor = SecurityContext(
        args.actor, "ACCOUNTADMIN", session_id=f"ranger-apply-{uuid.uuid4().hex}"
    )
    database = await open_process_metadata("web")
    if database is None:
        raise ApplyRefused("Metadata store unavailable")
    try:
        # The operator's read-only libpq service needs only the live catalog columns.
        async with await psycopg.AsyncConnection.connect(
            service=args.catalog_service,
            sslmode="verify-full",
            row_factory=dict_row,
            autocommit=True,
            options="-c default_transaction_read_only=on",
        ) as engine_catalog:
            before = await live_catalog(engine_catalog)
            tables = tables_for_gate(inventory, before, namespace)
            if args.command == "apply":
                roles = [
                    r["name"].lower()
                    for r in snapshot["roles"]
                    if r["name"].lower() != "accountadmin"
                ]
                async with database.transaction(actor) as conn:
                    await apply_grants(conn, plan, roles, before)
                    await apply_data_policies(conn, plan)
            async with database.transaction(actor, read_only=True) as conn:
                store = await readback(conn)
            after = await live_catalog(engine_catalog)
            if before != after:
                raise ApplyRefused("The live catalog changed during the operation")
            result = await asyncio.to_thread(
                check,
                snapshot,
                plan,
                store,
                after,
                tables,
                args.decisions,
                ORACLE,
            )
            if after != await live_catalog(engine_catalog):
                raise ApplyRefused("The live catalog changed during verification")
            async with database.transaction(actor, read_only=True) as conn:
                if await readback(conn) != store:
                    raise ApplyRefused("The committed policy store changed during verification")
    finally:
        await database.close()
    report(args.report, {**evidence, **result})
    return 0 if result["status"] == "VERIFIED" else 3


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("apply", "verify"))
    parser.add_argument("--snapshot", required=True, type=Path)
    parser.add_argument("--tables", required=True, type=Path)
    parser.add_argument("--report", required=True, type=Path)
    parser.add_argument("--actor", required=True)
    parser.add_argument("--schema", default="public")
    parser.add_argument(
        "--catalog-service", required=True, help="libpq service for the engine catalog"
    )
    parser.add_argument(
        "--decisions", required=True, type=Path, help="built policy_decisions runner"
    )
    args = parser.parse_args(argv)
    if args.report.resolve() in {
        p.resolve()
        for p in (
            args.tables,
            args.snapshot,
            ORACLE,
            args.decisions,
        )
    }:
        parser.error("The report must be a separate file")
    report(args.report, {"status": "UNVERIFIED"})
    try:
        return asyncio.run(run(args))
    except MetadataOutcomeUnknown:
        print("Commit outcome unknown. Run verify before any further apply.", file=sys.stderr)
    except ApplyRefused as error:
        print(str(error), file=sys.stderr)
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError, psycopg.Error):
        print(
            "Policy migration or verification failed. Verify committed state before retrying.",
            file=sys.stderr,
        )
    return 4


if __name__ == "__main__":
    sys.exit(main())
