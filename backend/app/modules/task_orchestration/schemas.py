"""Pydantic schemas for Phase 9 task orchestration metadata.

Credential-invisible (AGENTS.md): no model here carries a password, token, or
secret. Where an external credential is referenced, only its *name* is stored.
"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, Field

ScheduleKind = Literal["manual", "interval", "cron", "stream"]
OverlapPolicy = Literal["skip", "queue", "allow"]
#: ``after`` is a normal dependency edge (child waits for parent); ``finalize``
#: is a FINALIZE edge (runs after its target completes, not as a dependency).
EdgeKind = Literal["after", "finalize"]
TriggerType = Literal["manual", "schedule", "stream", "reconcile"]
GraphRunState = Literal["pending", "running", "success", "failed", "cancelled"]
TaskRunState = Literal[
    "pending",
    "running",
    "success",
    "failed",
    "skipped",
    "abandoned",
]


class TaskCreate(BaseModel):
    """Request body for creating a task definition."""

    name: str = Field(..., min_length=1, max_length=256)
    database_name: str | None = Field(default=None, max_length=128)
    definition: str | None = None
    schedule_kind: ScheduleKind = "manual"
    schedule_expr: str | None = Field(default=None, max_length=256)
    timezone: str = Field(..., min_length=1, max_length=64)
    when_expr: str | None = None
    overlap_policy: OverlapPolicy = "skip"
    owner_role: str | None = Field(default=None, max_length=128)


class TaskUpdate(BaseModel):
    """Request body for updating a task definition."""

    name: str | None = Field(default=None, min_length=1, max_length=256)
    database_name: str | None = Field(default=None, max_length=128)
    definition: str | None = None
    schedule_kind: ScheduleKind | None = None
    schedule_expr: str | None = Field(default=None, max_length=256)
    timezone: str | None = Field(default=None, min_length=1, max_length=64)
    when_expr: str | None = None
    overlap_policy: OverlapPolicy | None = None
    owner_role: str | None = Field(default=None, max_length=128)


class Task(TaskCreate):
    """A task definition row from CONFIG_TASKS."""

    id: str
    handler: str = "sql"
    handler_config: dict | str | None = Field(default=None, exclude=True)
    created_by: str | None = None
    version: int = 1
    created_at: datetime | None = None
    updated_at: datetime | None = None


class EdgeCreate(BaseModel):
    """Request body for creating a graph edge."""

    parent_task: str = Field(..., min_length=1, max_length=256)
    child_task: str = Field(..., min_length=1, max_length=256)
    edge_kind: EdgeKind = "after"


class Edge(EdgeCreate):
    """An edge row from CONFIG_TASK_EDGES."""

    id: str
    graph_id: str
    created_at: datetime | None = None


class GraphRunCreate(BaseModel):
    """Request body for creating a graph run."""

    graph_id: str = Field(..., min_length=1, max_length=514)
    trigger_type: TriggerType = "manual"
    state: GraphRunState = "pending"
    #: Copied from the graph's root task at enqueue so the worker can enforce
    #: QUEUE versus ALLOW without re-reading the task definition.
    overlap_policy: OverlapPolicy = "skip"


class GraphRun(GraphRunCreate):
    """A graph-run row from CONFIG_TASK_GRAPH_RUNS.

    ``wal_marks`` is metadata only — partition names, IDs, and timestamps.
    """

    id: str
    execution_user: str | None = None
    execution_role: str | None = None
    execution_session_id: str | None = None
    wal_marks: dict[str, int] | None = None
    started_at: datetime | None = None
    finished_at: datetime | None = None


class TaskRunCreate(BaseModel):
    """Request body for creating a node run."""

    graph_run_id: str | None = Field(default=None, max_length=64)
    task_id: str | None = Field(default=None, max_length=64)
    attempt: int = Field(default=1, ge=1)
    state: TaskRunState = "pending"
    delegated: bool = True
    starrocks_query_id: str | None = Field(default=None, max_length=128)
    error_message: str | None = None


class TaskRun(TaskRunCreate):
    """A node-run row from CONFIG_TASK_RUNS."""

    id: str
    started_at: datetime | None = None
    finished_at: datetime | None = None


# ── Read-only orchestration API (PR 4a) ────────────────────────────────────────
#
# Response models for `/api/v1/task-orchestration`. The node SQL endpoint returns
# the original definition with credential redaction, never execution-time SQL.
#
# `error_message` is present because the UI needs to show why a node failed; it
# is redacted by the router through the same helper the worker uses, so an engine
# error that echoed a rewritten `@stage` statement cannot leak credentials.


class GraphRunSummary(BaseModel):
    """The last run of a graph, as shown in the graph list."""

    id: str
    state: GraphRunState
    trigger_type: TriggerType
    overlap_policy: OverlapPolicy
    started_at: datetime | None = None
    finished_at: datetime | None = None


class RunCounts(BaseModel):
    """Run tallies for one graph, folded from ``CONFIG_TASK_GRAPH_RUNS``.

    ``failed`` counts only ``failed``; ``cancelled`` is neither a success nor a
    failure, so ``total`` is not necessarily ``success + failed``. That
    asymmetry is deliberate: the UI must be able to show a run that was
    cancelled without pretending it failed.
    """

    total: int = 0
    success: int = 0
    failed: int = 0
    #: Average wall time of successful runs; null before the first success.
    avg_duration_ms: int | None = None
    #: Runs started in the last 24 hours and in the 24 hours before.
    runs_day: int = 0
    runs_prev_day: int = 0
    failed_day: int = 0
    failed_prev_day: int = 0
    #: Successful and finished (success or failed) runs in the last 30 days
    #: and in the 30 days before.
    success_30d: int = 0
    finished_30d: int = 0
    success_prev_30d: int = 0
    finished_prev_30d: int = 0


class TaskSummary(BaseModel):
    """One row of `GET /task-orchestration/tasks` (schema-scoped list)."""

    id: str
    name: str
    database_name: str | None = None
    schema_name: str | None = None
    schedule_kind: ScheduleKind
    schedule_expr: str | None = None
    timezone: str | None = None
    overlap_policy: OverlapPolicy = "skip"
    created_by: str | None = None
    #: The graph this task belongs to (its root's qualified name).
    graph_id: str | None = None
    created_at: datetime | None = None
    run_counts: RunCounts = Field(default_factory=RunCounts)


class GraphDropResponse(BaseModel):
    """`POST /graphs/{graph_id}/drop`: the tasks dropped, in order."""

    graph_id: str
    dropped: list[str]


class TaskListResponse(BaseModel):
    tasks: list[TaskSummary]
    count: int


class GraphSummary(BaseModel):
    """One row of `GET /graphs`."""

    graph_id: str
    owner_role: str | None = None
    can_run: bool = False
    #: The schedule anchor: a root task with no incoming edge, when there is one.
    root_task: str | None = None
    #: The graph's scope, recovered from any member task.
    database_name: str | None = None
    schema_name: str | None = None
    node_count: int = 0
    schedule_kind: ScheduleKind | None = None
    schedule_expr: str | None = None
    timezone: str | None = None
    overlap_policy: OverlapPolicy = "skip"
    last_run: GraphRunSummary | None = None
    run_counts: RunCounts = Field(default_factory=RunCounts)
    #: When the graph's anchor task was created. Null only for a legacy row whose
    #: created_at predates the column.
    created_at: datetime | None = None
    #: The root's lifecycle: ``SUSPENDED`` graphs run only on EXECUTE TASK / Run.
    lifecycle_state: Literal["STARTED", "SUSPENDED"] = "STARTED"
    #: The next scheduled start of a started cron or interval graph, in UTC.
    next_run_at: datetime | None = None


class LifecycleRequest(BaseModel):
    state: Literal["STARTED", "SUSPENDED"]


class GraphListResponse(BaseModel):
    graphs: list[GraphSummary]
    count: int


class GraphNode(BaseModel):
    """A node of a graph definition, with its last observed run state."""

    name: str
    task_id: str
    database_name: str | None = None
    schema_name: str | None = None
    schedule_kind: ScheduleKind
    schedule_expr: str | None = None
    timezone: str | None = None
    overlap_policy: OverlapPolicy = "skip"
    when_expr: str | None = None
    created_by: str | None = None
    #: `finalize` marks a finalizer: it runs after the dependency graph, not as a
    #: dependency. The UI must be able to distinguish it.
    is_finalizer: bool = False
    last_state: TaskRunState | None = None
    #: ``sql`` or ``python``; a ``sql`` node may hold one statement or a script.
    language: Literal["sql", "python"] = "sql"
    #: A script node's statement count (1 for a single-statement node).
    statement_count: int = 1
    #: A Python node's ``name[==version]`` packages and interpreter version.
    packages: list[str] = Field(default_factory=list)
    runtime_version: str | None = None


class GraphEdge(BaseModel):
    """A directed edge, with the kind the UI needs to render it correctly."""

    parent_task: str
    child_task: str
    edge_kind: EdgeKind = "after"


class GraphDetailResponse(BaseModel):
    graph_id: str
    nodes: list[GraphNode]
    edges: list[GraphEdge]
    node_count: int


class TaskSQLResponse(BaseModel):
    task_id: str
    name: str
    #: The stored body: SQL, a SQL script, or Python source (see ``language``).
    sql: str | None = None
    language: Literal["sql", "python"] = "sql"
    packages: list[str] = Field(default_factory=list)
    runtime_version: str | None = None


class GraphRunResponse(BaseModel):
    """A graph-run row, without `wal_marks` (internal watermark bookkeeping)."""

    id: str
    graph_id: str
    trigger_type: TriggerType
    state: GraphRunState
    overlap_policy: OverlapPolicy
    execution_user: str | None = None
    execution_role: str | None = None
    started_at: datetime | None = None
    heartbeat_at: datetime | None = None
    finished_at: datetime | None = None


class GraphRunListResponse(BaseModel):
    runs: list[GraphRunResponse]
    count: int


class NodeRunResponse(BaseModel):
    """One node-run row, with `error_message` already redacted."""

    id: str
    task_id: str | None = None
    attempt: int = 1
    state: TaskRunState
    delegated: bool = True
    starrocks_query_id: str | None = None
    error_message: str | None = None
    #: What a script or Python node reported (printed output, statement summary).
    output: str | None = None
    started_at: datetime | None = None
    heartbeat_at: datetime | None = None
    finished_at: datetime | None = None


class GraphRunDetailResponse(BaseModel):
    run: GraphRunResponse
    node_runs: list[NodeRunResponse]


class TableUse(BaseModel):
    """A table a graph's SQL reads or writes, as ``database.table``."""

    name: str
    catalog: str = "default_catalog"


class TaskNotification(BaseModel):
    """A target told about a failed run: a ``#channel`` or an email address.

    LakeSpace keeps the target and its failure events and shows them in the
    app; it does not send them anywhere.
    """

    target: str
    channel: Literal["slack", "email"]
    on_event: Literal["failure"] = "failure"
    created_by: str | None = None
    created_at: datetime | None = None


class TaskFailureEvent(BaseModel):
    """A failed run recorded for one target."""

    graph_run_id: str
    target: str
    channel: Literal["slack", "email"]
    failed_at: datetime


class NotificationsRequest(BaseModel):
    """The whole set of failure targets of a graph (an empty list removes them)."""

    targets: list[Annotated[str, Field(min_length=2, max_length=254)]] = Field(
        default_factory=list, max_length=10
    )


class NotificationsResponse(BaseModel):
    graph_id: str
    notifications: list[TaskNotification] = Field(default_factory=list)
    failures: list[TaskFailureEvent] = Field(default_factory=list)


class GraphInsightsResponse(BaseModel):
    """What the Database Explorer shows about one graph next to its run history."""

    graph_id: str
    next_run_at: datetime | None = None
    reads: list[TableUse] = Field(default_factory=list)
    writes: list[TableUse] = Field(default_factory=list)
    #: Failure targets and the failure events kept for them (last 30 days).
    notifications: list[TaskNotification] = Field(default_factory=list)
    failures: list[TaskFailureEvent] = Field(default_factory=list)


class StreamConsumer(BaseModel):
    """A visible graph whose root waits for a stream's data."""

    graph_id: str
    task: str
    schedule_kind: ScheduleKind | None = None
    schedule_expr: str | None = None
    timezone: str | None = None
    on_data: bool = True
    runs_today: int = 0
    last_run: GraphRunSummary | None = None


class StreamConsumerListResponse(BaseModel):
    consumers: list[StreamConsumer]

class CreateTaskDefinition(BaseModel):
    sql: str = Field(min_length=1, max_length=120_000)
    role: str = Field(min_length=1, max_length=128)
    security_context_version: int = Field(ge=1)


class StartOwnershipTransfer(BaseModel):
    target_role: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z_][A-Za-z0-9_$]*$")
