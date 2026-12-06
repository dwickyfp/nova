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
  GET  /runtime-health         → Redis, scheduler, and worker liveness
  GET  /loads                  → paginated data load history
  GET  /loads/stats            → load stats summary
  GET  /alerts                 → production alert rules evaluated live
  GET  /readiness              → read-only production readiness audit

Authorization: every endpoint is gated with ``require_active_role``. Reads use
``READ_ROLES``; ``POST /queries/kill`` uses the (identical) ``KILL_ROLES`` set
kept separate so tightening the kill surface later is a one-line change. See the
constants below for why the system-pool reads still need a backend gate.
"""

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from app.core.metadata_scope import actor_for
from app.core.role_gates import require_active_role
from app.modules.monitoring.ai_usage import AIUsageUnavailable, ai_usage_service
from app.modules.monitoring.runtime_health import RuntimeHealthResponse
from app.modules.monitoring.service import monitoring_service
from app.modules.users.router import ADMIN_ROLES as ADMIN_ROLES

router = APIRouter()

# Engine monitoring reads run through the system pool (``db.execute_system``),
# so StarRocks' own grant filter never sees the caller and every row is readable
# regardless of privilege. The backend is therefore the access boundary on this
# surface. Audit history additionally runs in the caller's metadata transaction,
# where row-level security shows every event only to an administration role.
#
# Roles permitted to read monitoring data. Reused, not re-declared, from
# ``modules/users/router.py`` (same list ``/users`` and task orchestration use):
# ``ACCOUNTADMIN`` plus the StarRocks user/security administration roles. Because
# the reads cross every user's audit trail, cost history and processlist, a
# non-admin holding only query grants must not reach them.
READ_ROLES = ADMIN_ROLES

# Roles permitted to kill a running query. Narrower than ``READ_ROLES`` on
# purpose: ``kill_query`` runs ``KILL QUERY`` on the root pool, so it terminates
# *another* user's query and is a cross-tenant denial-of-service primitive. Only
# the cluster/security administrators may hold it — the same role set as the
# rest of the admin surface.
KILL_ROLES = ADMIN_ROLES

# Built once so routes use module-level dependencies instead of calling
# ``Depends(...)`` in argument defaults (ruff B008).
require_read = Depends(require_active_role(*READ_ROLES))
require_kill = Depends(require_active_role(*KILL_ROLES))


@router.get("/ai/usage")
async def get_ai_usage(
    days: int = Query(7, ge=1, le=30),
    source: str | None = Query(None, pattern="^(assistant|functions)$"),
    model: str | None = Query(None, max_length=128),
    user_name: str | None = Query(None, max_length=128),
    offset: int = Query(0, ge=0, le=30000),
    limit: int = Query(25, ge=1, le=100),
    user: dict = require_read,
) -> dict:
    try:
        return await ai_usage_service.dashboard(
            actor=actor_for(user),
            days=days, source=source, model=model, user_name=user_name,
            offset=offset, limit=limit,
        )
    except AIUsageUnavailable:
        raise HTTPException(503, "AI usage history is temporarily unavailable") from None


# ── Response Models ──────────────────────────────────────────────────


class PaginatedResponse(BaseModel):
    items: list[dict]
    total: int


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
    user: dict = require_read,
):
    """Paginated query execution history (event_type='query')."""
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


@router.get("/audit", response_model=PaginatedResponse)
async def get_audit_trail(
    limit: int = Query(50, ge=1, le=500),
    offset: int = Query(0, ge=0),
    event_type: str | None = None,
    user_name: str | None = None,
    status: str | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
    user: dict = require_read,
):
    """Paginated audit trail — all event types from AUDIT_LOG."""
    result = await monitoring_service.get_audit_trail(
        actor=actor_for(user),
        limit=limit,
        offset=offset,
        event_type=event_type,
        user_name=user_name,
        status=status,
        date_from=date_from,
        date_to=date_to,
    )
    return PaginatedResponse(**result)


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
    """Live health of Redis and LakeSpace's standalone orchestration processes."""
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


@router.get("/loads/stats", response_model=LoadStatsResponse)
async def get_load_stats(
    user: dict = require_read,
):
    """Aggregate load stats: total, finished, cancelled, loading."""
    result = await monitoring_service.get_load_stats(actor=actor_for(user))
    return LoadStatsResponse(**result)


# ── Alerts ───────────────────────────────────────────────────────────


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
