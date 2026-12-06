"""Operator inventory, R15 counts and the W5 step 9 decision for Dataviz."""

from __future__ import annotations

import argparse
import asyncio
import json
from datetime import datetime
from typing import Any
from uuid import UUID

import psycopg

from app.core.config import MetadataMigratorSettings
from app.core.metadata_cutover import _admit, _connect
from app.core.metadata_db import MetadataPoolConfig

_INVENTORY = """
SELECT i.*, EXISTS (
    SELECT 1 FROM nova_meta.viz_rebind_receipts a
    WHERE a.window_id=%s AND a.dataset_id=i.dataset_id AND a.revision=i.revision
      AND a.metadata_revision=r.metadata_revision AND a.actor_name=r.owner_name
    GROUP BY a.proposal_digest,a.field_count HAVING count(*)=a.field_count
) AS approved
FROM nova_meta.viz_rebind_inventory i JOIN nova_meta.viz_resources r
ON r.resource_id=i.dataset_id
ORDER BY i.dataset_id,i.revision,i.resource_id,i.publication_id
"""
_ARCHIVAL = """
SELECT p.publication_id,p.resource_id,r.owner_name
FROM nova_meta.viz_publications p JOIN nova_meta.viz_resources r USING(resource_id)
WHERE r.deleted_at IS NOT NULL ORDER BY p.publication_id
"""


async def run(
    config: MetadataPoolConfig,
    command: str,
    window: UUID,
    purpose: str | None = None,
    deadline: datetime | None = None,
) -> dict[str, Any]:
    async with await _connect(config) as connection, connection.transaction():
        await _admit(connection)
        # The decision reads one inventory and receipt snapshot. Final routing stays frozen.
        await connection.execute("LOCK TABLE nova_meta.viz_rebind_windows IN EXCLUSIVE MODE")
        if command == "open":
            if (
                purpose not in {"rehearsal", "cutover"}
                or deadline is None
                or deadline.tzinfo is None
            ):
                raise ValueError("Opening a window requires its purpose and an absolute deadline")
            await connection.execute(
                "INSERT INTO nova_meta.viz_rebind_windows(window_id,purpose,deadline) "
                "VALUES(%s,%s,%s)",
                (window, purpose, deadline),
            )
        cursor = await connection.execute(
            "SELECT purpose,deadline,outcome,deadline<=clock_timestamp() AS expired "
            "FROM nova_meta.viz_rebind_windows WHERE window_id=%s FOR UPDATE",
            (window,),
        )
        state = await cursor.fetchone()
        if state is None:
            raise ValueError("Unknown review window")
        # Wait for in-flight approvals and prevent a metadata revision change while deciding.
        await connection.execute(
            "LOCK TABLE nova_meta.viz_rebind_receipts, nova_meta.viz_resources,"
            "nova_meta.viz_publications IN SHARE MODE"
        )
        rows = await (await connection.execute(_INVENTORY, (window,))).fetchall()
        archival = await (await connection.execute(_ARCHIVAL)).fetchall()
        pending = {(r["dataset_id"], r["revision"]) for r in rows if not r["approved"]}
        if command == "gate" and state["purpose"] != "rehearsal":
            raise ValueError("Use step9 on the final catalog")
        if command == "step9" and state["purpose"] != "cutover":
            raise ValueError("A rehearsal cannot authorize the production switch")
        if command in {"gate", "step9"} and state["outcome"] is None:
            state["outcome"] = "rollback" if pending else "approved"
            if command == "step9" and not pending:
                await connection.execute(
                    "INSERT INTO nova_meta.viz_archival_publications "
                    "(publication_id,resource_id,revision,window_id) "
                    "SELECT p.publication_id,p.resource_id,p.revision,%s "
                    "FROM nova_meta.viz_publications p JOIN nova_meta.viz_resources r "
                    "USING(resource_id) WHERE r.deleted_at IS NOT NULL ON CONFLICT DO NOTHING",
                    (window,),
                )
            await connection.execute(
                "UPDATE nova_meta.viz_rebind_windows SET outcome=%s WHERE window_id=%s",
                (state["outcome"], window),
            )
        return {
            "window_id": window,
            **state,
            "pending_dataset_revisions": len(pending),
            "inventory": rows,
            "archival": archival,
        }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("open", "report", "gate", "step9"))
    parser.add_argument("--window", type=UUID, required=True)
    parser.add_argument("--purpose", choices=("rehearsal", "cutover"))
    parser.add_argument("--deadline", type=datetime.fromisoformat)
    args = parser.parse_args()
    try:
        settings = MetadataMigratorSettings()  # type: ignore[call-arg]
        config = MetadataPoolConfig(
            settings.dsn.get_secret_value(),
            statement_timeout_ms=settings.statement_timeout_ms,
            lock_timeout_ms=settings.lock_timeout_ms,
        )
        result = asyncio.run(run(config, args.command, args.window, args.purpose, args.deadline))
    except (ValueError, psycopg.Error, RuntimeError):
        print(json.dumps({"status": "REFUSED", "window_id": str(args.window)}))
        return 1
    print(json.dumps(result, default=str))
    return int(
        args.command in {"gate", "step9"}
        and (result["outcome"] != "approved" or result["pending_dataset_revisions"] != 0)
    )


if __name__ == "__main__":
    raise SystemExit(main())
