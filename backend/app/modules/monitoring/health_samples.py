"""Minute observations used by operational alert previews and the role notification feed.

Each minute the sampler records whether the gateway was ready and, when it
was, its statement error ratio and p95 latency, read as the monitoring
service (``gateway.sampled_metrics``).
"""

import asyncio
import logging
from contextlib import suppress
from datetime import UTC, datetime, timedelta

from app.core.metadata_scope import metadata_transaction
from app.modules.access_control.security_context import SecurityContext
from app.modules.monitoring import gateway

SAMPLER = SecurityContext("operational-health-sampler", "OPS_ADMIN", principal_type="SERVICE")
COLUMNS = {
    "query.latency_p95_ms": "query_latency_ms",
    "query.error_ratio": "query_error_ratio",
}


async def sample() -> None:
    metrics = await gateway.sampled_metrics()
    async with metadata_transaction(SAMPLER) as scope:
        await scope.connection.execute(
            "INSERT INTO lakespace_meta.operational_health_samples"
            "(gateway_ready,query_latency_ms,query_error_ratio) "
            "VALUES (%s,%s,%s) ON CONFLICT(minute) DO NOTHING",
            (
                metrics.gateway_serving,
                metrics.query_latency_p95_ms,
                metrics.query_err_rate,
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
        "SELECT minute,gateway_ready,query_latency_ms,query_error_ratio "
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
