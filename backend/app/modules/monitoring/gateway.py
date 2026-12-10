"""Monitoring on the LakeSpace gateway.

Running statements come from ``SHOW QUERIES`` and stopping one is ``CANCEL
QUERY``, both in the caller's own gateway session: the gateway decides whose
statements a caller sees or stops (their own; everyone's under the active role
``ACCOUNTADMIN``). Gateway metrics come from its ``Metrics`` Flight action,
which a caller reads only under ``ACCOUNTADMIN``. The operational health
sampler reads them as the monitoring service, whose session may read the
metrics and nothing else. No statement text leaves the gateway, and LakeSpace
never substitutes an administrative identity for a caller here.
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
    from app.modules.monitoring.alerts import AlertMetrics
    from app.modules.monitoring.readiness import GatewayAuditInput

logger = logging.getLogger(__name__)

#: A query ID as the gateway writes it (a UUID); anything else is refused
#: before it reaches SQL text.
_QUERY_ID = re.compile(
    r"^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$"
)

#: One Prometheus sample line: name, optional labels, value.
_SAMPLE = re.compile(r"^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+(\S+)")
_LABEL = re.compile(r'(\w+)="((?:[^"\\]|\\.)*)"')


def on_lakespace() -> bool:
    """Whether this process runs governed SQL on the LakeSpace gateway."""

    return True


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

    Latency is the gateway's time until a statement's result is ready, in
    milliseconds.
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


async def alert_metrics(actor: SecurityContext) -> AlertMetrics:
    """The alert snapshot on the gateway, observed as the caller.

    Reachability is the gateway's ``Ready`` action. The error rate and p95
    latency come from its metrics, which only ``ACCOUNTADMIN`` may read; for
    anyone else, or when the gateway is not serving, they stay unknown.
    """
    from app.modules.monitoring.alerts import AlertMetrics
    from app.sql_frontend.engine import current_engine
    from app.sql_frontend.engine.lakespace import LakeSpaceEngine

    engine = current_engine()
    serving = isinstance(engine, LakeSpaceEngine) and await engine.serving()
    metrics = AlertMetrics(gateway_serving=serving, engine_reachable=serving)
    if not serving:
        return metrics
    return _observed(metrics, await metrics_summary(actor))


async def sampled_metrics() -> AlertMetrics:
    """The gateway's readiness, error ratio and p95 latency, for the sampler.

    Read as the monitoring service, whose session may read the gateway's
    metrics and nothing else; no caller's identity is involved. When the
    gateway is not serving, the error ratio and latency stay unknown.
    """
    from app.core.config import settings
    from app.modules.monitoring.alerts import AlertMetrics
    from app.sql_frontend.engine import current_engine
    from app.sql_frontend.engine.assertion import MONITORING
    from app.sql_frontend.engine.lakespace import LakeSpaceEngine

    engine = current_engine()
    if not isinstance(engine, LakeSpaceEngine) or not await engine.serving():
        return AlertMetrics(gateway_serving=False, engine_reachable=False)
    metrics = AlertMetrics(gateway_serving=True, engine_reachable=True)
    async with engine.connect_as_service_principal(
        settings.LAKESPACE_MONITORING_PRINCIPAL, "", purpose=MONITORING,
        role=settings.LAKESPACE_MONITORING_ROLE,
    ) as session:
        text = await session.gateway_metrics()
    return _observed(metrics, summarize(text))


def _observed(metrics: AlertMetrics, summary: dict) -> AlertMetrics:
    """``metrics`` with the error ratio and p95 latency of a metrics summary."""
    total = summary.get("query_total")
    if total:
        metrics.query_err_rate = summary.get("query_err", 0) / total
    metrics.query_latency_p95_ms = summary.get("query_latency_95th_ms")
    return metrics


async def readiness_input(actor: SecurityContext) -> GatewayAuditInput:
    """What the readiness audit observes of the gateway, read as the caller."""
    from app.modules.monitoring.readiness import GatewayAuditInput
    from app.sql_frontend.engine import current_engine
    from app.sql_frontend.engine.lakespace import LakeSpaceEngine

    engine = current_engine()
    serving = isinstance(engine, LakeSpaceEngine) and await engine.serving()
    if not serving:
        return GatewayAuditInput(serving=False)
    return GatewayAuditInput(serving=True, metrics_readable=bool(await metrics_summary(actor)))


# ── task runs ──────────────────────────────────────────────────────────

#: A task's plain name, the only text a task-name filter puts in ``LIKE``.
_TASK_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_$]{0,254}$")


def _text(value: Any) -> str:
    if isinstance(value, datetime):
        return value.isoformat()
    return "" if value is None else str(value)


def _qualified(record: dict) -> str:
    parts = (record.get("database_name"), record.get("schema_name"), record.get("name"))
    return ".".join(str(p) for p in parts if p)


def _task_filter(task_name: str | None) -> tuple[str, str | None] | None:
    """``LIKE`` text and the name to keep exactly; None when nothing can match.

    A filter names a task plainly or as ``database.schema.task``. Only a plain
    identifier reaches SQL, so the filter never adds a pattern or a quote.
    """
    if not task_name:
        return "", None
    name = task_name.strip().rsplit(".", 1)[-1]
    if not _TASK_NAME.match(name):
        return None
    return f" LIKE '{name}'", task_name.strip().lower()


async def task_runs(
    actor: SecurityContext,
    *,
    limit: int,
    offset: int,
    task_name: str | None = None,
    state: str | None = None,
) -> dict:
    """Recorded runs of the tasks and pipes the caller may see, newest first.

    ``SHOW TASK RUNS`` in the caller's session: the gateway lists only the runs
    of tasks and pipes the active role may monitor or operate. A page is cut
    from at most the gateway's SHOW limit of the newest runs.
    """
    parsed = _task_filter(task_name)
    if parsed is None:
        return {"items": [], "total": 0}
    like, exact = parsed
    async with _session(actor) as session:
        result = await session.execute(
            f"SHOW TASK RUNS{like} IN ACCOUNT", role=actor.active_role
        )
    items: list[dict] = []
    for row in result.rows:
        record = dict(zip(result.columns, row, strict=False))
        qualified = _qualified(record)
        if exact is not None and exact not in (qualified.lower(), str(record.get("name")).lower()):
            continue
        run_state = str(record.get("state") or "").upper()
        if state and run_state != state.upper():
            continue
        error = ": ".join(
            str(part) for part in (record.get("error_code"), record.get("reason")) if part
        )
        items.append({
            "task_name": qualified,
            "create_time": _text(record.get("scheduled_at")),
            "finish_time": _text(record.get("finished_at")),
            "state": run_state,
            "error_message": error or None,
            "properties": {
                "run_id": record.get("run_id"),
                "kind": record.get("kind"),
                "trigger": record.get("trigger"),
                "run_as_user": record.get("run_as_user"),
                "run_as_role": record.get("run_as_role"),
                "requested_by": record.get("requested_by"),
                "started_at": _text(record.get("started_at")) or None,
                "attempt": record.get("attempt"),
                "failed_statement": record.get("failed_statement"),
            },
        })
    return {"items": items[offset : offset + limit], "total": len(items)}


async def tasks(actor: SecurityContext) -> list[dict]:
    """The tasks the caller may see, from ``SHOW TASKS`` in their session."""
    async with _session(actor) as session:
        result = await session.execute("SHOW TASKS IN ACCOUNT", role=actor.active_role)
    items: list[dict] = []
    for row in result.rows:
        record = dict(zip(result.columns, row, strict=False))
        items.append({
            "task_name": _qualified(record),
            "create_time": _text(record.get("created_at")),
            "schedule": record.get("schedule"),
            "database": record.get("database_name"),
            "definition": record.get("definition"),
            "properties": {
                "state": record.get("state"),
                "run_as_role": record.get("run_as_role"),
                "next_run_at": _text(record.get("next_run_at")) or None,
                "last_run_state": record.get("last_run_state"),
                "last_run_at": _text(record.get("last_run_at")) or None,
            },
        })
    return items


# ── loads ──────────────────────────────────────────────────────────────

#: A database name a filter may put in SQL text.
_DATABASE = re.compile(r"^[A-Za-z_][A-Za-z0-9_$]{0,254}$")

#: LakeSpace load states, as the page shows them.
_LOAD_STATES = {"loaded": "LOADED", "partially_loaded": "PARTIALLY_LOADED",
                "load_failed": "LOAD_FAILED"}


def _load_log(text: Any) -> list[dict]:
    try:
        entries = json.loads(text) if isinstance(text, str) else []
    except ValueError:
        return []
    return [entry for entry in entries if isinstance(entry, dict)]


def _load_item(record: dict) -> dict:
    """One ``SHOW LOADS`` row in the shape the Loads page shows.

    Never a value the load read: the gateway keeps only counts, file paths,
    error codes and where the first rejected row is.
    """
    state = _LOAD_STATES.get(str(record.get("state")), str(record.get("state") or "").upper())
    loaded = int(record.get("rows_loaded") or 0)
    rejected = int(record.get("rows_rejected") or 0)
    finished = _text(record.get("finished_at"))
    first = None
    if record.get("first_rejected_file"):
        first = {
            "file": record.get("first_rejected_file"),
            "row": record.get("first_rejected_row"),
            "column": record.get("first_rejected_column"),
            "reason": record.get("first_rejected_reason"),
        }
    return {
        "label": str(record.get("load_id") or ""),
        "db_name": record.get("database_name") or "",
        "table_name": record.get("table_name") or "",
        "load_type": "PIPE" if record.get("task_run_id") else "COPY",
        "state": state,
        "progress": 1,
        "create_time": _text(record.get("started_at")),
        "load_start_time": _text(record.get("started_at")),
        "load_commit_time": finished if state != "LOAD_FAILED" else None,
        "load_finish_time": finished,
        "error_msg": record.get("error_code"),
        "sink_rows": loaded,
        "scan_rows": loaded + rejected,
        "rows_rejected": rejected,
        "first_rejected": first,
        "load_log": _load_log(record.get("load_log")),
        "pipe_name": record.get("pipe_name"),
        "stage_name": record.get("stage_name"),
        "user_name": record.get("user_name"),
        "role_name": record.get("role_name"),
    }


async def _show_loads(actor: SecurityContext, db_name: str | None) -> list[dict] | None:
    if db_name and not _DATABASE.match(db_name):
        return None
    scope = f'IN DATABASE "{db_name}"' if db_name else "IN ACCOUNT"
    async with _session(actor) as session:
        result = await session.execute(f"SHOW LOADS {scope}", role=actor.active_role)
    return [_load_item(dict(zip(result.columns, row, strict=False))) for row in result.rows]


#: The console's Finished and Failed filters, in LakeSpace load states.
_CONSOLE_STATES = {
    "FINISHED": {"LOADED", "PARTIALLY_LOADED"},
    "CANCELLED": {"LOAD_FAILED"},
}


async def loads(
    actor: SecurityContext,
    *,
    limit: int,
    offset: int,
    state: str | None = None,
    db_name: str | None = None,
    load_type: str | None = None,
) -> dict:
    """The loads the caller may see, newest first, from ``SHOW LOADS``.

    The gateway decides which: the caller's own loads, every load under
    ``ACCOUNTADMIN``, and a pipe's loads for a role that may monitor the
    pipe. A page is cut from at most the gateway's SHOW limit.
    """
    items = await _show_loads(actor, db_name)
    if items is None:
        return {"items": [], "total": 0}
    if state:
        wanted = _CONSOLE_STATES.get(state.upper(), {state.upper()})
        items = [i for i in items if i["state"] in wanted]
    if load_type:
        items = [i for i in items if i["load_type"] == load_type.upper()]
    return {"items": items[offset : offset + limit], "total": len(items)}


async def load_stats(actor: SecurityContext) -> dict:
    """Load counts over what the caller may see, in the console's buckets:
    a failed load counts as ``cancelled``, as on StarRocks."""
    items = await _show_loads(actor, None) or []
    states = [i["state"] for i in items]
    return {
        "total": len(states),
        "finished": sum(s in ("LOADED", "PARTIALLY_LOADED") for s in states),
        "cancelled": sum(s == "LOAD_FAILED" for s in states),
        "loading": 0,
        "other": 0,
    }


# ── CPU time ───────────────────────────────────────────────────────────


async def cpu_times(actor: SecurityContext) -> dict[str, int]:
    """CPU milliseconds of the statements the caller sees, by query ID.

    One ``SHOW QUERIES`` in the caller's session: their own statements, or
    everyone's under ``ACCOUNTADMIN``, up to the gateway's SHOW limit. A
    statement without a count is left out; a refusal or an unreachable
    gateway leaves every CPU time unknown instead of failing the page.
    """
    try:
        async with _session(actor) as session:
            result = await session.execute("SHOW QUERIES", role=actor.active_role)
    except StarRocksError as exc:
        logger.warning("Failed to read query CPU times: %s", type(exc).__name__)
        return {}
    times: dict[str, int] = {}
    for row in result.rows:
        record = dict(zip(result.columns, row, strict=False))
        cpu, query_id = record.get("cpu_time_ms"), record.get("query_id")
        if isinstance(cpu, int) and query_id:
            times[str(query_id).lower()] = cpu
    return times
