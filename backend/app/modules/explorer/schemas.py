"""Pydantic schemas for the Database Explorer API."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

# ---------------------------------------------------------------------------
# Catalog
# ---------------------------------------------------------------------------

class CatalogInfo(BaseModel):
    """A single catalog (top-level namespace)."""

    name: str
    type: str = Field(default="Internal")
    comment: str | None = None
    databases: list[str] = Field(default_factory=list)
    # From the LakeSpace Catalog store: who recorded it and its last metadata sync.
    managed: bool = False
    source: str | None = None
    sync_status: str | None = None
    last_sync_at: datetime | None = None
    # What system the catalog reads and which explorer groups it shows.
    source_type: str = "internal"
    source_label: str = "LakeSpace"
    object_groups: list[str] = Field(default_factory=list)
    #: How the catalog's connection signs in ("password", "access token"):
    #: the method name only, for a catalog recorded with a connection.
    sign_in_method: str | None = None


class CatalogsResponse(BaseModel):
    """Response for GET /explorer/catalogs."""

    catalogs: list[CatalogInfo]


class CreateCatalogRequest(BaseModel):
    """Request body for POST /explorer/catalogs: a LakeSpace (internal) catalog.

    Only a name: the deployment's own catalog service and lake storage serve
    it, so nothing about an address, storage or credential is accepted.
    The router checks ``name`` against the engine's database names.
    """

    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1)


class CreateDatabaseRequest(BaseModel):
    """Request body for POST /explorer/catalogs/{catalog}/databases.

    ``name`` is validated by the DDL allow-list, not here; ``min_length=1`` only
    keeps an empty name from reaching the handler at all (FastAPI answers 422 for
    it). StarRocks' ``CREATE DATABASE`` takes no ``COMMENT`` clause, so an extra
    ``comment`` field in the body is ignored rather than interpolated.
    """

    name: str = Field(min_length=1)


# ---------------------------------------------------------------------------
# Database summary
# ---------------------------------------------------------------------------

class TableSummary(BaseModel):
    """Lightweight table info for tree view."""

    name: str
    comment: str | None = None
    table_model: str | None = None  # PRIMARY_KEYS, DUPLICATE_KEYS, etc.
    engine: str | None = None
    row_count: int | None = None
    data_size: int | None = None
    create_time: datetime | None = None
    #: When data last changed (the engine's ``UPDATE_TIME``).
    update_time: datetime | None = None


class ViewSummary(BaseModel):
    name: str
    definer: str | None = None
    is_updatable: str | None = None


class MaterializedViewSummary(BaseModel):
    name: str
    refresh_type: str | None = None
    is_active: bool | None = None
    last_refresh_state: str | None = None
    table_rows: int | None = None
    query_rewrite_status: str | None = None


class FunctionSummary(BaseModel):
    name: str
    routine_type: str | None = None
    definer: str | None = None
    created: datetime | None = None
    signature: str | None = None
    return_type: str | None = None
    #: SQL, Python, Java or AI (a body calling an AI function), from its properties.
    language: str | None = None


class PipeSummary(BaseModel):
    name: str
    state: str | None = None
    target_table: str | None = None
    load_status: str | None = None
    last_error: str | None = None
    created_time: datetime | None = None


class StageSummary(BaseModel):
    name: str
    storage_connection: str | None = None
    base_prefix: str | None = None
    created_at: datetime | None = None


class TaskSummary(BaseModel):
    """A LakeSpace ``CREATE TASK`` definition, credential-invisible (no body)."""

    id: str | None = None
    name: str
    schedule_kind: str | None = None
    schedule_expr: str | None = None
    timezone: str | None = None
    overlap_policy: str | None = None
    #: The next scheduled fire (UTC); None when suspended, manual or unknowable.
    next_run_at: datetime | None = None


class StreamSummary(BaseModel):
    """A LakeSpace stream over a table in this database the caller may read."""

    name: str
    source: str
    mode: str
    owner_role: str | None = None
    status: str
    created_at: datetime | None = None


class RoutineLoadSummary(BaseModel):
    """A LakeSpace-managed routine load into a table of this database the caller can see."""

    name: str
    table_name: str
    connection_name: str
    topic: str
    data_format: str
    owner_role: str
    state: str


class EntitySummary(BaseModel):
    id: str
    name: str
    schema_name: str
    relation: str
    key_columns: list[str]


class SemanticViewSummary(BaseModel):
    id: str
    name: str
    schema_name: str
    status: str
    active_version: int | None = None


class FeatureViewSummary(BaseModel):
    name: str
    entity_id: str
    status: str
    active_version: int | None = None


class DatabaseObjectsResponse(BaseModel):
    """All objects inside a database for the explorer tree."""

    database: str
    tables: list[TableSummary]
    views: list[ViewSummary]
    materialized_views: list[MaterializedViewSummary]
    functions: list[FunctionSummary]
    pipes: list[PipeSummary]
    stages: list[StageSummary]
    tasks: list[TaskSummary] = Field(default_factory=list)
    streams: list[StreamSummary] = Field(default_factory=list)
    routine_loads: list[RoutineLoadSummary] = Field(default_factory=list)
    entities: list[EntitySummary] = Field(default_factory=list)
    semantic_views: list[SemanticViewSummary] = Field(default_factory=list)
    feature_views: list[FeatureViewSummary] = Field(default_factory=list)
    summary: dict[str, int] = Field(default_factory=dict)


# ---------------------------------------------------------------------------
# Detail views
# ---------------------------------------------------------------------------

class ColumnInfo(BaseModel):
    name: str
    ordinal_position: int
    data_type: str
    column_type: str | None = None
    is_nullable: str | None = None
    column_key: str | None = None
    column_default: str | None = None
    extra: str | None = None
    column_comment: str | None = None
    numeric_precision: int | None = None
    numeric_scale: int | None = None
    character_maximum_length: int | None = None


class PartitionInfo(BaseModel):
    name: str
    partition_id: int | None = None
    partition_key: str | None = None
    partition_value: str | None = None
    row_count: int | None = None
    data_size: int | None = None
    storage_size: int | None = None
    buckets: int | None = None
    replication_num: int | None = None
    visible_version: int | None = None
    data_version: int | None = None


class TableProperties(BaseModel):
    table_model: str | None = None
    primary_key: str | None = None
    partition_key: str | None = None
    distribute_key: str | None = None
    distribute_type: str | None = None
    distribute_bucket: str | int | None = None
    sort_key: str | None = None
    properties: dict[str, Any] = Field(default_factory=dict)
    create_ddl: str | None = None


class TableDetailResponse(BaseModel):
    name: str
    database: str
    catalog: str = "default_catalog"
    columns: list[ColumnInfo]
    properties: TableProperties
    partitions: list[PartitionInfo]
    row_count: int | None = None
    data_size: int | None = None
    update_time: datetime | None = None
    # ``table``, ``view`` or ``materialized_view``, and the source's own name
    # for the kind (``Dynamic table``, ``Foreign table``, ...).
    object_type: str = "table"
    kind: str | None = None


class ViewDetailResponse(BaseModel):
    name: str
    database: str
    definition: str | None = None
    definer: str | None = None
    security_type: str | None = None
    is_updatable: str | None = None
    create_ddl: str | None = None


class MaterializedViewDetailResponse(BaseModel):
    name: str
    database: str
    definition: str | None = None
    refresh_type: str | None = None
    is_active: bool | None = None
    inactive_reason: str | None = None
    task_name: str | None = None
    last_refresh_state: str | None = None
    last_refresh_error: str | None = None
    last_refresh_start_time: datetime | None = None
    last_refresh_finished_time: datetime | None = None
    last_refresh_duration: float | None = None
    table_rows: int | None = None
    query_rewrite_status: str | None = None
    creator: str | None = None


class FunctionDetailResponse(BaseModel):
    name: str
    database: str
    signature: str | None = None
    return_type: str | None = None
    function_type: str | None = None
    properties: str | None = None
    create_ddl: str | None = None
    # Legacy fields (kept for backward compat)
    routine_type: str | None = None
    definition: str | None = None
    definer: str | None = None
    created: datetime | None = None
    last_altered: datetime | None = None
    is_deterministic: str | None = None
    sql_data_access: str | None = None
    comment: str | None = None


class PipeDetailResponse(BaseModel):
    name: str
    database: str
    pipe_id: str | None = None
    state: str | None = None
    target_table: str | None = None
    properties: dict[str, Any] = Field(default_factory=dict)
    load_status: str | None = None
    last_error: str | None = None
    created_time: datetime | None = None
    create_ddl: str | None = None


# ---------------------------------------------------------------------------
# Usage, access and loads (frames 04, 04d, 04n, 04r)
# ---------------------------------------------------------------------------

class RankedItem(BaseModel):
    label: str
    count: int
    #: Mostly service traffic (see ``usage.is_service_user``); drawn in teal.
    service: bool = False
    #: "Asked through" only: astro, chat, dashboard or sql (picks the icon).
    channel: str | None = None


class DailyValue(BaseModel):
    day: str
    value: int


class ChangeItem(BaseModel):
    text: str
    user_name: str | None = None
    event_time: datetime


class TableUsageResponse(BaseModel):
    """Statements naming one relation, from the audit history the caller may read.

    ``scope`` is ``all`` for an administration role and ``own`` otherwise: the
    audit store shows everyone else only their own statements.
    """

    days: int
    scope: str
    total_queries: int
    readers: int
    top_queries: list[RankedItem]
    top_roles: list[RankedItem]
    top_people: list[RankedItem]
    writes_per_day: list[DailyValue]
    #: Median and slowest statement time in ms, from statements that record one (frame 04j).
    median_ms: int | None = None
    slowest_ms: int | None = None
    changes: list[ChangeItem]


class TableUsageRow(BaseModel):
    name: str
    queries: int
    readers: int
    owner: str | None = None
    #: ``Masked``, ``Row filter`` or both, from rules that apply to the caller.
    policies: list[str] = Field(default_factory=list)


class DatabaseUsageResponse(BaseModel):
    days: int
    scope: str
    tables: list[TableUsageRow]
    #: Objects created, changed or dropped in the database, newest first (frame 04h).
    changes: list[ChangeItem] = Field(default_factory=list)


class AccessGrant(BaseModel):
    role: str
    privileges: list[str]
    #: ``Direct grant``, ``Via <ROLE>`` or ``Database rule`` / ``Catalog rule``.
    how: str
    members: int | None = None
    granted_by: str | None = None


class AccessRule(BaseModel):
    name: str
    kind: str  # mask | row_filter
    #: Masked columns, or the row filter's description or expression.
    target: str
    #: Roles the rule applies to.
    roles: list[str] = Field(default_factory=list)
    except_roles: list[str] = Field(default_factory=list)
    edited: datetime | None = None


class TableAccessResponse(BaseModel):
    """Who can use a relation, from Data Access rules (the policy store).

    ``scope`` is ``all`` for a security-administration role and ``own``
    otherwise: anyone else sees only what applies to their active role.
    """

    scope: str
    grants: list[AccessGrant]
    rules: list[AccessRule]


class FunctionQueryCount(BaseModel):
    name: str
    queries: int
    #: Evaluations over the period from the engine's query records; None when
    #: the engine does not report them.
    calls: int | None = None


class FunctionsUsageResponse(BaseModel):
    """Frame 07: statements that called each listed function over ``days``."""

    days: int
    scope: str
    functions: list[FunctionQueryCount]


class UsedInItem(BaseModel):
    """Something the caller can see that calls a function: Metric, View or Task."""

    kind: str
    label: str


class FunctionInsightsResponse(BaseModel):
    """Frame 04p: statements that called a function and what uses it."""

    days: int
    #: ``all`` for an administration role, else ``own`` (the caller's statements).
    scope: str
    #: Evaluations of the function; None because the engine does not count them.
    calls: int | None = None
    queries: int
    errors: int
    per_day: list[DailyValue]
    #: 1–4 quartile among the database's functions by statements; 0 unused.
    popularity: int
    used_in: list[UsedInItem]


class SemanticField(BaseModel):
    name: str
    description: str = ""
    expression: str = ""


class SemanticViewInsightsResponse(BaseModel):
    """Frame 04q: a Semantic View the caller may describe, read from the Explorer."""

    days: int
    #: Usage counts are the caller's own semantic queries.
    scope: str
    status: str
    owner: str | None = None
    version: int | None = None
    table_count: int
    metrics: list[SemanticField]
    dimensions: list[SemanticField]
    #: The active version's definition as YAML.
    yaml: str
    most_used_metrics: list[RankedItem]
    #: 1–4 among the database's Semantic Views by the caller's questions; 0 unused.
    popularity: int = 0
    #: Astro, agents, dashboards or SQL the caller's questions came through.
    asked_through: list[RankedItem]


class PartitionLag(BaseModel):
    partition: str
    lag: int | None = None


class RoutineLoadDetailResponse(BaseModel):
    name: str
    database: str
    table_name: str
    connection_name: str
    topic: str
    data_format: str
    owner_role: str
    state: str
    engine_state: str | None = None
    pause_reason: str | None = None
    loaded_rows: int | None = None
    error_rows: int | None = None
    received_bytes: int | None = None
    #: The engine's current load rate (``Statistic.loadRowsRate``), rows per second.
    rows_per_second: int | None = None
    partitions: list[PartitionLag] = Field(default_factory=list)
    error_urls: list[str] = Field(default_factory=list)
    reason_of_state_changed: str | None = None
    create_ddl: str | None = None
    created_at: datetime | None = None


class TableSnapshot(BaseModel):
    """One commit to a table, from its Iceberg snapshot summary."""

    committed_at: datetime
    operation: str | None = None
    added_records: int | None = None
    deleted_records: int | None = None
    total_records: int | None = None


class TableHistoryResponse(BaseModel):
    """Load history (frame 04 "Load history", Storage "+2.1%").

    ``available`` is false when the relation has no snapshot log the caller can
    read (a native table, or an engine without Iceberg metadata tables).
    """

    available: bool
    snapshots: list[TableSnapshot] = []
