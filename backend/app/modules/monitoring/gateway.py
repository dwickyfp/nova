"""Monitoring on the LakeSpace gateway (``LAKESPACE_ENGINE=nova``).

Running statements come from ``SHOW QUERIES`` and stopping one is ``CANCEL
QUERY``, both in the caller's own gateway session: the gateway decides whose
statements a caller sees or stops (their own; everyone's under the active role
``ACCOUNTADMIN``). Gateway metrics come from its ``Metrics`` Flight action,
which only ``ACCOUNTADMIN`` may read. No statement text leaves the gateway, and
LakeSpace never substitutes an administrative identity for the caller here.

StarRocks stays the default engine; its ``SHOW PROCESSLIST``, ``KILL QUERY``
and ``fe_metrics`` path in ``repository.py`` is unchanged.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import re
import time
from datetime import datetime
from typing import TYPE_CHECKING, Any

from app.core.exceptions import StarRocksError

if TYPE_CHECKING:
    from app.modules.access_control.security_context import SecurityContext

logger = logging.getLogger(__name__)

#: A query ID as the gateway writes it (a UUID); anything else is refused
#: before it reaches SQL text.
_QUERY_ID = re.compile(
    r"^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$"
)

#: One Prometheus sample line: name, optional labels, value.
_SAMPLE = re.compile(r"^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+(\S+)")
_LABEL = re.compile(r'(\w+)="((?:[^"\\]|\\.)*)"')


def on_nova() -> bool:
    """Whether this process runs governed SQL on the LakeSpace gateway."""
    from app.sql_frontend.engine import current_engine

    return current_engine().name == "nova"


def _session(actor: SecurityContext) -> Any:
    from app.sql_frontend.engine import current_engine

    # LakeSpace signs in by identity assertion; it never takes the login password.
    return current_engine().connect_as_caller(actor.principal, "", identity=actor)


def _epoch_seconds(value: Any) -> float | None:
    if isinstance(value, datetime):
        return value.timestamp()
    return None


async def active_queries(actor: SecurityContext) -> list[dict]:
    """The caller's visible running statements, newest first.

    Shaped as the StarRocks process list rows the page already shows: ``id``
    is the query ID, which is also what ``cancel_query`` takes.
    """
    async with _session(actor) as session:
        result = await session.execute("SHOW QUERIES", role=actor.active_role)
    now = time.time()
    items: list[dict] = []
    for row in result.rows:
        record = dict(zip(result.columns, row, strict=False))
        if record.get("state") != "running":
            continue
        started = _epoch_seconds(record.get("started_at"))
        items.append({
            "id": record.get("query_id"),
            "user": record.get("user_name") or "",
            "host": "",
            "db": None,
            "command": "Query" if record.get("kind") == "read" else "Write",
            "time": max(0, math.floor(now - started)) if started is not None else 0,
            "state": record.get("state") or "",
            # Never the statement text: the gateway does not keep it.
            "info": None,
            "query_id": record.get("query_id"),
            "role": record.get("role_name") or "",
            "pool": record.get("pool") or "",
            # Counts so far (rows scanned of about estimated_rows, bytes read);
            # None for a statement without rows or of another instance.
            "progress": _progress(record),
        })
    return items


def _progress(record: dict) -> dict | None:
    if record.get("rows_scanned") is None:
        return None
    return {
        "rows_scanned": record.get("rows_scanned"),
        "estimated_rows": record.get("estimated_rows"),
        "bytes_read": record.get("bytes_read"),
        "peak_memory_bytes": record.get("peak_memory_bytes"),
    }


#: How long the worksheet waits for a finished statement's record before it
#: answers without statistics.
_STATISTICS_TIMEOUT_S = 2.0


def _iso(value: Any) -> str | None:
    return value.isoformat() if isinstance(value, datetime) else None


def _function_calls(value: Any) -> dict[str, int] | None:
    """``function_calls`` of a ``DESCRIBE QUERY`` row: qualified function name to
    evaluations. Optional engine contract: absent or unreadable is None, so a
    caller can tell "not reported" from "called 0 times"."""
    if value is None:
        return None
    if isinstance(value, (str, bytes)):
        try:
            value = json.loads(value)
        except ValueError:
            return None
    if not isinstance(value, dict):
        return None
    calls: dict[str, int] = {}
    for name, count in value.items():
        if isinstance(count, bool) or not isinstance(count, int) or count < 0:
            return None
        calls[str(name).casefold()] = count
    return calls


def _statistics(record: dict) -> dict:
    """The worksheet's statistics from one ``DESCRIBE QUERY`` row."""
    return {
        "function_calls": _function_calls(record.get("function_calls")),
        "rows_scanned": record.get("rows_scanned"),
        "bytes_read": record.get("bytes_read"),
        "estimated_rows": record.get("estimated_rows"),
        "peak_memory_bytes": record.get("peak_memory_bytes"),
        "pool": record.get("pool") or None,
        "kind": record.get("kind") or None,
        "state": record.get("state") or None,
        "started_at": _iso(record.get("started_at")),
        "finished_at": _iso(record.get("finished_at")),
    }


async def statement_statistics(
    actor: SecurityContext, query_ids: list[str], timeout: float = _STATISTICS_TIMEOUT_S
) -> dict[str, dict]:
    """Each statement's engine record (``DESCRIBE QUERY``), by query ID.

    Read in the caller's own gateway session, so the gateway shows only the
    caller's statements. Fail-soft: an ID the gateway does not show, a refused
    or slow read, or any other failure leaves that statement out, and the
    worksheet answers without statistics.
    """
    wanted = [query_id for query_id in dict.fromkeys(query_ids) if _QUERY_ID.match(query_id)]
    if not wanted:
        return {}
    found: dict[str, dict] = {}

    async def read() -> None:
        async with _session(actor) as session:
            for query_id in wanted:
                try:
                    result = await session.execute(
                        f"DESCRIBE QUERY '{query_id}'", role=actor.active_role
                    )
                except StarRocksError as exc:
                    logger.info("No statistics for query %s: %s", query_id, type(exc).__name__)
                    continue
                if result.rows:
                    found[query_id] = _statistics(
                        dict(zip(result.columns, result.rows[0], strict=False))
                    )

    try:
        await asyncio.wait_for(read(), timeout=timeout)
    except Exception as exc:  # noqa: BLE001 - statistics never fail the statement
        logger.info("Statement statistics unavailable: %s", type(exc).__name__)
    return found


async def cancel_query(actor: SecurityContext, query_id: str) -> bool:
    """Stop one statement the caller may stop; False when the gateway refuses."""
    if not _QUERY_ID.match(query_id):
        return False
    try:
        async with _session(actor) as session:
            await session.execute(f"CANCEL QUERY '{query_id}'", role=actor.active_role)
    except StarRocksError as exc:
        logger.warning("Failed to cancel query %s: %s", query_id, type(exc).__name__)
        return False
    return True


def _samples(text: str) -> list[tuple[str, dict[str, str], float]]:
    samples: list[tuple[str, dict[str, str], float]] = []
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        found = _SAMPLE.match(line)
        if not found:
            continue
        try:
            value = float(found.group(3))
        except ValueError:
            continue
        labels = dict(_LABEL.findall(found.group(2) or ""))
        samples.append((found.group(1), labels, value))
    return samples


def _quantile_ms(buckets: dict[float, float], quantile: float) -> float | None:
    """The upper bound, in ms, of the bucket holding ``quantile`` of statements."""
    if not buckets:
        return None
    total = buckets.get(math.inf, max(buckets.values()))
    if total <= 0:
        return None
    for bound in sorted(buckets):
        if buckets[bound] >= quantile * total:
            return None if bound == math.inf else round(bound * 1000, 3)
    return None


def _number(value: float) -> int | float:
    return int(value) if value.is_integer() else value


def summarize(text: str) -> dict:
    """The monitoring summary from the gateway's exposition.

    Keys match the StarRocks frontend summary the page shows; latency is the
    gateway's time until a statement's result is ready, in milliseconds.
    """
    total = ok = errors = cancelled = 0.0
    latency_sum = latency_count = 0.0
    buckets: dict[float, float] = {}
    summary: dict[str, Any] = {}
    for name, labels, value in _samples(text):
        if name == "lakespace_gateway_statements_total":
            total += value
            if labels.get("outcome") == "ok":
                ok += value
            else:
                errors += value
        elif name == "lakespace_gateway_statements_cancelled_total":
            cancelled += value
        elif name == "lakespace_gateway_statement_seconds_sum":
            latency_sum += value
        elif name == "lakespace_gateway_statement_seconds_count":
            latency_count += value
        elif name == "lakespace_gateway_statement_seconds_bucket":
            le = labels.get("le", "")
            try:
                upper = math.inf if le == "+Inf" else float(le)
            except ValueError:
                continue
            buckets[upper] = buckets.get(upper, 0.0) + value
        elif name == "lakespace_gateway_sessions_active":
            summary["connection_total"] = _number(value)
        elif name == "lakespace_gateway_result_cache_hits_total":
            summary["result_cache_hits"] = _number(value)
        elif name in ("lakespace_gateway_pool_running", "lakespace_gateway_pool_queued"):
            gauge = "queries_running" if name.endswith("running") else "queries_queued"
            summary[gauge] = _number(summary.get(gauge, 0) + value)
    summary.update({
        "query_total": _number(total),
        "query_success": _number(ok),
        "query_err": _number(errors),
        "query_cancelled": _number(cancelled),
    })
    if latency_count:
        summary["query_latency_ms"] = round(latency_sum / latency_count * 1000, 3)
    for quantile, name in ((0.95, "query_latency_95th_ms"), (0.99, "query_latency_99th_ms")):
        latency = _quantile_ms(buckets, quantile)
        if latency is not None:
            summary[name] = latency
    return summary


async def metrics_summary(actor: SecurityContext) -> dict:
    """The gateway's metrics summary; empty when the caller may not read them."""
    try:
        async with _session(actor) as session:
            text = await session.gateway_metrics()
    except StarRocksError as exc:
        logger.warning("Failed to read gateway metrics: %s", type(exc).__name__)
        return {}
    return summarize(text)
