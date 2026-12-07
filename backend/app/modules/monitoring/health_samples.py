"""Minute observations used by operational alert previews and the role notification feed."""

import asyncio
import logging
from contextlib import suppress
from datetime import UTC, datetime, timedelta

from app.core.metadata_scope import metadata_transaction
from app.modules.access_control.security_context import SecurityContext
from app.modules.monitoring.repository import monitoring_repo

SAMPLER = SecurityContext("operational-health-sampler", "OPS_ADMIN", principal_type="SERVICE")
COLUMNS = {
    "be.disk_used_pct": "disk_used_pct",
    "query.latency_p95_ms": "query_latency_ms",
    "query.error_ratio": "query_error_ratio",
    "job.compaction_failures": "compaction_failures",
}


async def sample() -> None:
    metrics = await monitoring_repo.collect_alert_metrics()
    async with metadata_transaction(SAMPLER) as scope:
        await scope.connection.execute(
            "INSERT INTO lakespace_meta.operational_health_samples"
            "(disk_used_pct,query_latency_ms,query_error_ratio,compaction_failures) "
            "VALUES (%s,%s,%s,%s) ON CONFLICT(minute) DO NOTHING",
            (
                metrics.be_disk_used_pct_max,
                metrics.query_latency_p95_ms,
                metrics.query_err_rate,
                metrics.be_compaction_failures,
            ),
        )
        await scope.connection.execute(
            "DELETE FROM lakespace_meta.operational_health_samples "
            "WHERE minute<clock_timestamp()-interval '8 days'"
        )


async def run(stop: asyncio.Event) -> None:
    while not stop.is_set():
        try:
            await sample()
        except Exception as exc:
            logging.getLogger(__name__).warning(
                "Health sample unavailable (%s)", type(exc).__name__
            )
        with suppress(TimeoutError):
            await asyncio.wait_for(stop.wait(), 60 - datetime.now(UTC).second)


async def observations(connection):
    cursor = await connection.execute(
        "SELECT minute,disk_used_pct,query_latency_ms,query_error_ratio,compaction_failures "
        "FROM lakespace_meta.operational_health_samples WHERE minute>=now()-interval '7 days' "
        "ORDER BY minute"
    )
    return list(await cursor.fetchall())


def history(definition: dict, rows: list, *, now: datetime) -> dict:
    column = COLUMNS[definition["signal"]]
    duration = timedelta(minutes=definition.get("duration_minutes", 0))
    threshold = definition["threshold"]
    start = previous = last_warning = None
    count = longest = 0
    latest = None
    for row in rows:
        minute, value = row["minute"], row[column]
        crossed = value is not None and (
            value > threshold if definition["direction"] == "above" else value < threshold
        )
        if not crossed or previous is None or minute - previous != timedelta(minutes=1):
            start = None
            last_warning = None
        if crossed:
            start = start or minute
            if minute - start >= duration:
                if last_warning is None:
                    count += 1
                    last_warning = start + duration
                longest = max(longest, int((minute - start).total_seconds() // 60))
        latest = value
        previous = minute
    fresh = previous is not None and now - previous < timedelta(minutes=2)
    return {
        "samples": len(rows),
        "warnings": count,
        "longest_minutes": longest,
        "value": latest if fresh else None,
        "firing_since": last_warning if fresh else None,
    }
