"""Drain the 0039 projection under the catalog refresher's metadata authority."""

from __future__ import annotations

import argparse
import asyncio
from datetime import datetime
from uuid import UUID

from app.core.metadata_process import close_process_metadata, open_process_metadata
from app.modules.catalog.lineage import MAX_ROWS, _edges
from app.modules.catalog.metadata_repository import CATALOG_REFRESHER, catalog_transaction
from app.sql_frontend.analysis.lineage import statement_lineage
from app.sql_frontend.engine import current_engine


async def drain(freeze: datetime) -> int:
    if freeze.tzinfo is None or current_engine().records_catalog_lineage:
        raise ValueError("Drain the frozen source before switching to the gateway")
    count = 0
    last_time: datetime | None = None
    last_id: UUID | None = None
    async with catalog_transaction(CATALOG_REFRESHER) as repo:
        await repo.connection.execute("SELECT nova_meta.catalog_lineage_drain_start()")
        while True:
            cursor = await repo.connection.execute(
                "SELECT * FROM nova_meta.catalog_lineage_drain_rows(%s,%s,%s,%s)",
                (freeze, last_time, last_id, MAX_ROWS),
            )
            rows = await cursor.fetchall()
            if not rows:
                break
            edges = []
            for row in rows:
                lineage = statement_lineage(row["sql_text"], database=row["database_name"])
                if lineage:
                    edges.extend(_edges(lineage, row["query_id"], row["event_time"]))
            await repo.upsert_lineage(edges)
            count += len(rows)
            last_time, last_id = rows[-1]["event_time"], rows[-1]["record_id"]
        await repo.connection.execute(
            "SELECT nova_meta.catalog_lineage_finish_drain(%s,%s,%s,%s)",
            (freeze, count, last_time, last_id),
        )
    return count


async def main(freeze: datetime) -> None:
    database = await open_process_metadata("maintenance")
    try:
        print(await drain(freeze))
    finally:
        await close_process_metadata(database, "maintenance")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--freeze-time", type=datetime.fromisoformat, required=True)
    asyncio.run(main(parser.parse_args().freeze_time))
