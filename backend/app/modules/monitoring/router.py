"""Monitoring router — API endpoints for monitoring dashboards.

Endpoints under /api/v1/monitoring:
  GET  /queries/history        → paginated query execution history
  GET  /queries/stats          → aggregate query stats (cards)
  GET  /audit                  → paginated audit trail (all event types)
  GET  /queries/active         → live processlist
  POST /queries/kill           → kill a running query
  GET  /tasks/runs             → paginated task run history
  GET  /tasks                  → list defined tasks
  GET  /cost/history           → paginated query cost history
  GET  /cost/aggregation       → time-bucketed cost aggregation (chart)
  GET  /metrics/fe             → FE metrics summary
  GET  /runtime-health         → gateway readiness, Redis, scheduler and worker liveness
  GET  /loads                  → paginated data load history
  GET  /loads/stats            → load stats summary
  GET  /alerts                 → production alert rules evaluated live
  GET  /readiness              → read-only production readiness audit

Authorization: every endpoint is gated with ``require_active_role``. Reads use
``READ_ROLES``; ``POST /queries/kill`` uses the (identical) ``KILL_ROLES`` set
kept separate so tightening the kill surface later is a one-line change. See the
constants below for why the system-pool reads still need a backend gate.
"""

from datetime import UTC, datetime
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel

from app.core.metadata_scope import actor_for, metadata_transaction
from app.core.role_gates import require_active_role
from app.modules.monitoring import health_samples, operational_rules
from app.modules.monitoring.ai_usage import AIUsageUnavailable, ai_usage_service
from app.modules.monitoring.operational_rules import RuleChange
from app.modules.monitoring.runtime_health import RuntimeHealthResponse
from app.modules.monitoring.service import monitoring_service
from app.modules.monitoring.usage_export import Dimension, Format, Interval, export_usage
from app.modules.users.router import ADMIN_ROLES as ADMIN_ROLES

router = APIRouter()

# Operations may inspect workload activity and stop statements. Security
# audit history retains the administration role set used by the users router.
READ_ROLES = (*ADMIN_ROLES, "OPS_ADMIN")
KILL_ROLES = READ_ROLES
require_read = Depends(require_active_role(*READ_ROLES))
require_kill = Depends(require_active_role(*KILL_ROLES))
require_audit = Depends(require_active_role(*ADMIN_ROLES))


@router.get("/ai/usage")
async def get_ai_usage(
    days: int = Query(7, ge=1, le=30),
    source: str | None = Query(None, pattern="^(assistant|functions)$"),
    model: str | None = Query(None, max_length=128),
    models: Annotated[list[str] | None, Query(max_length=50)] = None,
    user_name: str | None = Query(None, max_length=128),
    offset: int = Query(0, ge=0, le=30000),
    limit: int = Query(25, ge=1, le=100),
    user: dict = require_read,
) -> dict:
    if models and any(len(name) > 128 for name in models):
        raise HTTPException(422, "Model names are limited to 128 characters")
    try:
        return await ai_usage_service.dashboard(
            actor=actor_for(user),
            days=days, source=source, model=model, models=models, user_name=user_name,
            offset=offset, limit=limit,
        )
    except AIUsageUnavailable:
        raise HTTPException(503, "AI usage history is temporarily unavailable") from None


@router.get("/ai/usage/export")
async def export_ai_usage(
    days: int = Query(7, ge=1, le=30),
    interval: Interval = "day",
    file_format: Format = "csv",
    dimensions: Annotated[list[Dimension] | None, Query(max_length=4)] = None,
    user: dict = require_read,
) -> Response:
    from starlette.concurrency import run_in_threadpool

    try:
        data = await ai_usage_service.dashboard(actor=actor_for(user), days=days, limit=30_000)
    except AIUsageUnavailable:
        raise HTTPException(503, "AI usage history is temporarily unavailable") from None
    if any(row["status"] != "available" for row in data["coverage"] if row["period"] == "current"):
        raise HTTPException(409, "Usage records are incomplete. Try a shorter period.")
    content, media_type = await run_in_threadpool(
        export_usage, data["activities"], interval, dimensions or [], file_format,
    )
    return Response(content, media_type=media_type, headers={
        "Content-Disposition": f'attachment; filename="token-use.{file_format}"',
        "Cache-Control": "private, no-store",
    })


# ── Response Models ──────────────────────────────────────────────────


class PaginatedResponse(BaseModel):
    items: list[dict]
    total: int


class AuditPageResponse(PaginatedResponse):
    people: list[dict] = []


class QueryStatsResponse(BaseModel):
    total: int
    avg_duration_ms: float
    error_count: int
    success_count: int
    error_rate: float


class KillQueryRequest(BaseModel):
    # A StarRocks connection ID, or a LakeSpace query ID under LAKESPACE_ENGINE=nova.
    connection_id: int | str


class MetricsResponse(BaseModel):
    metrics: dict


class LoadStatsResponse(BaseModel):
    total: int
    finished: int
    cancelled: int
    loading: int
    other: int


# ── Query History ────────────────────────────────────────────────────


@router.get("/queries/history", response_model=PaginatedResponse)
async def get_query_history(
    limit: int = Query(50, ge=1, le=500),
    offset: int = Query(0, ge=0),
    user_name: str | None = None,
    status: str | None = None,
    database_name: str | None = None,
    min_duration_ms: int | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
    search: str | None = None,
    table: str | None = Query(None, max_length=257, pattern=r"^[A-Za-z0-9_]+\.[A-Za-z0-9_]+$"),
    user: dict = require_read,
):
    """Paginated query execution history (event_type='query').

    ``table`` (``database.table``) keeps the statements that name that table.
    """
    result = await monitoring_service.get_query_history(
        actor=actor_for(user),
        limit=limit,
        offset=offset,
        user_name=user_name,
        status=status,
        database_name=database_name,
        min_duration_ms=min_duration_ms,
        date_from=date_from,
        date_to=date_to,
        search=search,
        relation=(table.partition(".")[0], table.partition(".")[2]) if table else None,
    )
    return PaginatedResponse(**result)


@router.get("/queries/stats", response_model=QueryStatsResponse)
async def get_query_stats(
    date_from: str | None = None,
    date_to: str | None = None,
    user: dict = require_read,
):
    """Aggregate query stats: total, avg duration, error rate."""
    result = await monitoring_service.get_query_history_stats(
        actor=actor_for(user),
        date_from=date_from,
        date_to=date_to,
    )
    return QueryStatsResponse(**result)


# ── Audit Trail ──────────────────────────────────────────────────────


@router.get("/audit", response_model=AuditPageResponse)
async def get_audit_trail(
    limit: int = Query(50, ge=1, le=500),
    offset: int = Query(0, ge=0),
    event_type: str | None = None,
    user_name: str | None = None,
    status: str | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
    result: str | None = None,
    users: Annotated[list[str] | None, Query()] = None,
    change_kind: str | None = None,
    change_search: str | None = None,
    rule_changes_only: bool = False,
    user: dict = require_audit,
):
    """Paginated audit trail — all event types from AUDIT_LOG."""
    response = await monitoring_service.get_audit_trail(
        actor=actor_for(user),
        result=result, users=tuple(users or ()),
        change_kind=change_kind, change_search=change_search,
        rule_changes_only=rule_changes_only,
        limit=limit,
        offset=offset,
        event_type=event_type,
        user_name=user_name,
        status=status,
        date_from=date_from,
        date_to=date_to,
    )
    return AuditPageResponse(**response)


# ── Active Queries ───────────────────────────────────────────────────


@router.get("/queries/active")
async def get_active_queries(
    user: dict = require_read,
):
    """Running queries: SHOW PROCESSLIST, or the caller's SHOW QUERIES on LakeSpace."""
    return await monitoring_service.get_active_queries(actor=actor_for(user))


@router.post("/queries/kill")
async def kill_query(
    req: KillQueryRequest,
    user: dict = require_kill,
):
    """Kill a running query by connection ID."""
    success = await monitoring_service.kill_query(req.connection_id, actor=actor_for(user))
    if not success:
        raise HTTPException(status_code=400, detail="Failed to kill query")
    return {"success": True}


# ── Tasks ────────────────────────────────────────────────────────────


@router.get("/tasks/runs", response_model=PaginatedResponse)
async def get_task_runs(
    limit: int = Query(50, ge=1, le=500),
    offset: int = Query(0, ge=0),
    task_name: str | None = None,
    state: str | None = None,
    user: dict = require_read,
):
    """Paginated task run history: ``information_schema.task_runs`` on StarRocks,
    ``SHOW TASK RUNS`` in the caller's own session on LakeSpace."""
    result = await monitoring_service.get_task_runs(
        actor=actor_for(user),
        limit=limit,
        offset=offset,
        task_name=task_name,
        state=state,
    )
    return PaginatedResponse(**result)


@router.get("/tasks")
async def get_tasks(
    user: dict = require_read,
):
    """List defined tasks: ``information_schema.tasks`` on StarRocks, ``SHOW
    TASKS`` in the caller's own session on LakeSpace."""
    return await monitoring_service.get_tasks(actor=actor_for(user))


# ── Query Cost ───────────────────────────────────────────────────────


@router.get("/cost/history", response_model=PaginatedResponse)
async def get_cost_history(
    limit: int = Query(50, ge=1, le=500),
    offset: int = Query(0, ge=0),
    user_name: str | None = None,
    database_name: str | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
    user: dict = require_read,
):
    """Paginated query cost history (duration, rows affected)."""
    result = await monitoring_service.get_query_cost_history(
        actor=actor_for(user),
        limit=limit,
        offset=offset,
        user_name=user_name,
        database_name=database_name,
        date_from=date_from,
        date_to=date_to,
    )
    return PaginatedResponse(**result)


@router.get("/cost/aggregation")
async def get_cost_aggregation(
    group_by: str = "hour",
    date_from: str | None = None,
    date_to: str | None = None,
    user: dict = require_read,
):
    """Time-bucketed cost aggregation for chart data."""
    return await monitoring_service.get_cost_aggregation(
        actor=actor_for(user),
        group_by=group_by,
        date_from=date_from,
        date_to=date_to,
    )


@router.get("/metrics/fe", response_model=MetricsResponse)
async def get_fe_metrics(
    user: dict = require_read,
):
    """Key FE metrics, or the gateway's metrics for ACCOUNTADMIN on LakeSpace."""
    result = await monitoring_service.get_fe_metrics_summary(actor=actor_for(user))
    return MetricsResponse(metrics=result)


@router.get("/runtime-health", response_model=RuntimeHealthResponse)
async def get_runtime_health(
    user: dict = require_read,
) -> RuntimeHealthResponse:
    """Live health of the gateway, Redis and LakeSpace's orchestration processes."""
    return await monitoring_service.get_runtime_health(actor=actor_for(user))


# ── Data Loads ───────────────────────────────────────────────────────


@router.get("/loads", response_model=PaginatedResponse)
async def get_data_loads(
    limit: int = Query(50, ge=1, le=500),
    offset: int = Query(0, ge=0),
    state: str | None = None,
    db_name: str | None = None,
    load_type: str | None = None,
    user: dict = require_read,
):
    """Paginated load history: ``information_schema.loads`` on StarRocks, ``SHOW
    LOADS`` in the caller's own session on LakeSpace (with rejected rows, the
    first rejected row's place and the load log)."""
    result = await monitoring_service.get_data_loads(
        actor=actor_for(user),
        limit=limit,
        offset=offset,
        state=state,
        db_name=db_name,
        load_type=load_type,
    )
    return PaginatedResponse(**result)


class LoadIdentity(BaseModel):
    label: str
    database: str
    table: str


@router.get("/loads/recovery")
async def load_recovery_options(label: str, database: str, table: str, user: dict = require_read):
    from .load_recovery import managed_file

    return {"can_retry": await managed_file(label, database, table, user) is not None}


@router.post("/loads/retry", status_code=204)
async def retry_managed_load(body: LoadIdentity, user: dict = require_read):
    from .load_recovery import retry

    await retry(body.label, body.database, body.table, user)
    return Response(status_code=204)


@router.get("/loads/stats", response_model=LoadStatsResponse)
async def get_load_stats(
    user: dict = require_read,
):
    """Aggregate load stats: total, finished, cancelled, loading."""
    result = await monitoring_service.get_load_stats(actor=actor_for(user))
    return LoadStatsResponse(**result)


# ── Alerts ───────────────────────────────────────────────────────────


require_rule_manager = Depends(require_active_role(*operational_rules.MANAGERS))


@router.get("/alerts/rules")
async def read_operational_rules(deleted: bool = False, user: dict = require_rule_manager):
    return await operational_rules.list_rules(actor_for(user), deleted=deleted)


@router.post("/alerts/rules/preview")
async def preview_operational_rule(
    definition: operational_rules.OperationalRule, user: dict = require_rule_manager,
):
    async with metadata_transaction(actor_for(user), read_only=True) as scope:
        rows = await health_samples.observations(scope.connection)
    return health_samples.history(definition.model_dump(), rows, now=datetime.now(UTC))


@router.put("/alerts/rules/{rule_id}")
async def save_operational_rule(
    rule_id: UUID, change: RuleChange, user: dict = require_rule_manager,
):
    return await operational_rules.change_rule(
        actor_for(user), rule_id, change.revision, "create" if change.revision == 0 else "change",
        change.definition,
    )


@router.delete("/alerts/rules/{rule_id}")
async def delete_operational_rule(
    rule_id: UUID, revision: Annotated[int, Query(ge=1)], user: dict = require_rule_manager,
):
    return await operational_rules.change_rule(actor_for(user), rule_id, revision, "delete")


@router.post("/alerts/rules/{rule_id}/restore")
async def restore_operational_rule(
    rule_id: UUID, revision: Annotated[int, Query(ge=1)], user: dict = require_rule_manager,
):
    return await operational_rules.change_rule(actor_for(user), rule_id, revision, "restore")


@router.get("/alerts")
async def get_alerts(
    user: dict = require_read,
):
    """Evaluate production alert rules against live engine state.

    Each rule reports ``firing`` / ``ok`` / ``unknown`` plus a severity, so the
    UI can distinguish "healthy" from "the engine did not expose this metric".
    """
    return await monitoring_service.get_alerts(actor=actor_for(user))


# ── Production readiness audit ───────────────────────────────────────


@router.get("/readiness")
async def get_readiness(
    user: dict = require_read,
):
    """Read-only production readiness audit.

    Returns per-category findings with one of ``PASS`` / ``NEEDS_CHANGE`` /
    ``BLOCKED`` / ``REVIEW`` plus an overall verdict. Nothing is mutated: the
    audit only reads engine state, and external gates it cannot prove are
    reported as ``REVIEW`` rather than passed silently.
    """
    return await monitoring_service.get_readiness(actor=actor_for(user))
