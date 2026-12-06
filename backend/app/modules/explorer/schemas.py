"""Pydantic schemas for the Database Explorer API."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field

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


class CatalogsResponse(BaseModel):
    """Response for GET /explorer/catalogs."""

    catalogs: list[CatalogInfo]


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
