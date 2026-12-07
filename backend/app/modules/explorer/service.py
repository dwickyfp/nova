"""Explorer service — business logic for database explorer."""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime

from app.core.metadata_scope import actor_for
from app.modules.catalog import visibility
from app.modules.catalog.repository import catalog_repo
from app.modules.catalog.sources import describe_catalog_source
from app.modules.intelligence.entities import entity_registry
from app.modules.intelligence.feature_store import feature_store
from app.modules.intelligence.semantic_views import semantic_view_service
from app.modules.stages.service import stage_service
from app.modules.task_orchestration.schedule import ScheduleError, next_fire

from .function_usage import function_language
from .repository import INTERNAL_CATALOG, caller_metadata, explorer_repo, on_gateway
from .schemas import (
    CatalogInfo,
    CatalogsResponse,
    ColumnInfo,
    DatabaseObjectsResponse,
    DatabaseUsageResponse,
    EntitySummary,
    FeatureViewSummary,
    FunctionDetailResponse,
    FunctionInsightsResponse,
    FunctionSummary,
    FunctionsUsageResponse,
    MaterializedViewDetailResponse,
    MaterializedViewSummary,
    PartitionInfo,
    PipeDetailResponse,
    PipeSummary,
    RoutineLoadDetailResponse,
    RoutineLoadSummary,
    SemanticViewSummary,
    StageSummary,
    StreamSummary,
    TableAccessResponse,
    TableDetailResponse,
    TableHistoryResponse,
    TableProperties,
    TableSnapshot,
    TableSummary,
    TableUsageResponse,
    TaskSummary,
    ViewDetailResponse,
    ViewSummary,
)

log = logging.getLogger(__name__)


def _next_task_run(task: dict, now: datetime | None = None) -> datetime | None:
    """The task's next scheduled fire, or None when suspended, manual or invalid."""
    if (task.get("lifecycle_state") or "STARTED") != "STARTED":
        return None
    kind, expr = task.get("schedule_kind"), task.get("schedule_expr")
    if not kind or not expr:
        return None
    try:
        return next_fire(kind, expr, task.get("timezone") or "UTC", now or datetime.now(UTC))
    except ScheduleError:
        return None


def _admin():
    """Engine administration for this module (catalog_metadata)."""
    from app.sql_frontend.engine import current_engine

    return current_engine().admin("catalog_metadata")


class ExplorerService:
    """Orchestrate repository calls and build response models.

    Visibility comes from the caller's engine session (briefly cached per
    security context); the LakeSpace Catalog store and the system pool only describe
    objects that session listed.
    """

    async def get_catalogs(self, user: dict) -> CatalogsResponse:
        stored = await _stored_catalogs()
        catalogs = []
        for cat in await visibility.visible_catalogs(user, caller_metadata):
            row = stored.get(cat["name"]) or {}
            source = describe_catalog_source(row.get("catalog_type") or cat["type"])
            catalogs.append(
                CatalogInfo(
                    source_type=source.source_type,
                    source_label=source.label,
                    object_groups=list(source.object_groups),
                    name=cat["name"],
                    type=cat["type"],
                    comment=cat["comment"],
                    databases=[
                        db for db in cat["databases"] if db not in source.system_schemas
                    ],
                    managed=bool(row.get("managed")),
                    source=row.get("source"),
                    sync_status=row.get("status"),
                    last_sync_at=row.get("last_sync_at"),
                    sign_in_method=source.sign_in_method if _connection_of(row) else None,
                )
            )
        return CatalogsResponse(catalogs=catalogs)

    async def get_database_objects(
        self, database: str, catalog: str | None = None, *, user: dict
    ) -> DatabaseObjectsResponse | None:
        """Objects in one database, or ``None`` when the caller cannot see it."""
        scoped_catalog = catalog or INTERNAL_CATALOG
        internal = scoped_catalog == INTERNAL_CATALOG
        if database not in await visibility.visible_databases(
            user, scoped_catalog, caller_metadata
        ):
            return None
        relations = await visibility.visible_relations(
            user, scoped_catalog, database, caller_metadata
        )
        function_names: set[str] = set()
        if internal:
            async with caller_metadata(user) as caller:
                function_names = await caller.function_names(database)
        base_tables = {name for name, kind in relations.items() if kind == "BASE TABLE"}
        views = {name for name, kind in relations.items() if kind == "VIEW"}

        if internal:
            tables_raw = [
                t for t in await explorer_repo.list_tables(database) if t["name"] in base_tables
            ]
            views_raw = [v for v in await explorer_repo.list_views(database) if v["name"] in views]
            mvs_raw = [
                m for m in await explorer_repo.list_materialized_views(database)
                if m["name"] in views
            ]
            funcs_raw = [
                f for f in await explorer_repo.list_functions(database)
                if f["name"] in function_names
            ]
            pipes_raw = [
                p for p in await explorer_repo.list_pipes(database, user=user)
                if _relation_name(p.get("target_table")) in base_tables
            ]
            # Only stages in schemas the caller may read; the gateway decides each
            # schema before its registrations' connection or prefix is read.
            stages_raw = await stage_service.list_stages(actor_for(user), database=database)
            tasks_raw = await explorer_repo.list_tasks(database)
            streams_raw = await _visible_streams(user, database)
            routine_raw = await _visible_routine_loads(user, database, base_tables)
        else:
            # A source catalog only provides data: its relations, sorted into
            # the kinds its source reported at the last sync.
            described = await _stored_objects(scoped_catalog, database)
            by_kind: dict[str, list[dict]] = {"table": [], "view": [], "materialized_view": []}
            for name in sorted(relations):
                row = described.get(name, {})
                kind = row.get("object_type") or (
                    "view" if relations[name] == "VIEW" else "table"
                )
                by_kind.get(kind, by_kind["table"]).append(
                    {**row, "name": name, "engine": _source_kind(row)}
                )
            tables_raw = by_kind["table"]
            views_raw = by_kind["view"]
            mvs_raw = by_kind["materialized_view"]
            funcs_raw, pipes_raw, stages_raw, tasks_raw = [], [], [], []
            streams_raw, routine_raw = [], []
        entities, semantic_views, feature_views = [], [], []
        if internal:
            entities = [
                entity for entity in await entity_registry.list(user)
                if entity.catalog == scoped_catalog and entity.database == database
            ]
            entity_ids = {entity.id for entity in entities}
            semantic_views = [
                view for view in await semantic_view_service.list(user)
                if view["catalog_name"] == scoped_catalog and view["database_name"] == database
            ]
            feature_views = [
                view for view in await feature_store.list_views(user)
                if view["entity_id"] in entity_ids
            ]

        return DatabaseObjectsResponse(
            database=database,
            tables=[
                TableSummary(
                    name=t["name"],
                    comment=t.get("comment"),
                    table_model=t.get("table_model"),
                    engine=t.get("engine"),
                    row_count=t.get("row_count"),
                    data_size=t.get("data_size"),
                    create_time=t.get("create_time"),
                    update_time=t.get("update_time"),
                )
                for t in tables_raw
            ],
            views=[
                ViewSummary(
                    name=v["name"],
                    definer=v.get("definer"),
                    is_updatable=v.get("is_updatable"),
                )
                for v in views_raw
            ],
            materialized_views=[
                MaterializedViewSummary(
                    name=m["name"],
                    refresh_type=m.get("refresh_type"),
                    is_active=m.get("is_active"),
                    last_refresh_state=m.get("last_refresh_state"),
                    table_rows=m.get("table_rows"),
                    query_rewrite_status=m.get("query_rewrite_status"),
                )
                for m in mvs_raw
            ],
            functions=[
                FunctionSummary(
                    name=f["name"],
                    routine_type=f.get("routine_type"),
                    definer=f.get("definer"),
                    created=f.get("created"),
                    signature=f.get("signature"),
                    return_type=f.get("return_type"),
                    language=function_language(f.get("properties")),
                )
                for f in funcs_raw
            ],
            pipes=[
                PipeSummary(
                    name=p["name"],
                    state=p.get("state"),
                    target_table=p.get("target_table"),
                    load_status=p.get("load_status"),
                    last_error=p.get("last_error"),
                    created_time=p.get("created_time"),
                )
                for p in pipes_raw
            ],
            stages=[
                StageSummary(
                    name=s["name"],
                    storage_connection=s.get("storage_connection"),
                    base_prefix=s.get("base_prefix"),
                    created_at=s.get("created_at"),
                )
                for s in stages_raw
            ],
            tasks=[
                TaskSummary(
                    name=t["name"],
                    schedule_kind=t.get("schedule_kind"),
                    schedule_expr=t.get("schedule_expr"),
                    timezone=t.get("timezone"),
                    overlap_policy=t.get("overlap_policy"),
                    next_run_at=_next_task_run(t),
                )
                for t in tasks_raw
            ],
            streams=[StreamSummary(**row) for row in streams_raw],
            routine_loads=[RoutineLoadSummary(**row) for row in routine_raw],
            entities=[
                EntitySummary(
                    id=entity.id, name=entity.name, schema_name=entity.schema_name,
                    relation=entity.relation, key_columns=entity.key_columns,
                )
                # A sourceless entity (0099) belongs to no schema yet.
                for entity in entities if entity.relation
            ],
            semantic_views=[
                SemanticViewSummary(
                    id=view["id"], name=view["name"], schema_name=view["schema_name"],
                    status=view["status"], active_version=view["active_version"],
                ) for view in semantic_views
            ],
            feature_views=[
                FeatureViewSummary(
                    name=view["name"], entity_id=view["entity_id"],
                    status=view["status"], active_version=view["active_version"],
                ) for view in feature_views
            ],
            summary={
                "tables": len(tables_raw),
                "views": len(views_raw),
                "materialized_views": len(mvs_raw),
                "functions": len(funcs_raw),
                "pipes": len(pipes_raw),
                "stages": len(stages_raw),
                "tasks": len(tasks_raw),
                "streams": len(streams_raw),
                "routine_loads": len(routine_raw),
                "entities": len(entities),
                "semantic_views": len(semantic_views),
                "feature_views": len(feature_views),
            },
        )

    async def _visible_relations(
        self, user: dict, database: str, catalog: str = INTERNAL_CATALOG
    ) -> dict[str, str]:
        return await visibility.visible_relations(user, catalog, database, caller_metadata)

    async def get_table_detail(
        self, database: str, table: str, *, user: dict, catalog: str | None = None
    ) -> TableDetailResponse | None:
        scoped_catalog = catalog or INTERNAL_CATALOG
        relations = await self._visible_relations(user, database, scoped_catalog)
        if scoped_catalog != INTERNAL_CATALOG:
            # Any relation of a source catalog: its views and materialized
            # views are described and previewed like its tables.
            if table not in relations:
                return None
            if on_gateway():
                return await _gateway_table_detail(user, scoped_catalog, database, table)
            return await _external_table_detail(scoped_catalog, database, table)
        if relations.get(table) != "BASE TABLE":
            return None
        raw = await explorer_repo.get_table_detail(database, table)
        if not raw:
            return None
        props_raw = raw.get("properties", {})
        return TableDetailResponse(
            name=raw["name"],
            database=raw["database"],
            columns=[
                ColumnInfo(
                    name=c["name"],
                    ordinal_position=c["ordinal_position"],
                    data_type=c["data_type"],
                    column_type=c.get("column_type"),
                    is_nullable=c.get("is_nullable"),
                    column_key=c.get("column_key"),
                    column_default=c.get("column_default"),
                    extra=c.get("extra"),
                    column_comment=c.get("column_comment"),
                    numeric_precision=c.get("numeric_precision"),
                    numeric_scale=c.get("numeric_scale"),
                    character_maximum_length=c.get("character_maximum_length"),
                )
                for c in raw["columns"]
            ],
            properties=TableProperties(
                table_model=props_raw.get("table_model"),
                primary_key=props_raw.get("primary_key"),
                partition_key=props_raw.get("partition_key"),
                distribute_key=props_raw.get("distribute_key"),
                distribute_type=props_raw.get("distribute_type"),
                distribute_bucket=props_raw.get("distribute_bucket"),
                sort_key=props_raw.get("sort_key"),
                properties=props_raw.get("properties", {}),
                create_ddl=raw.get("create_ddl"),
            ),
            partitions=[
                PartitionInfo(
                    name=p["name"],
                    partition_id=p.get("partition_id"),
                    partition_key=p.get("partition_key"),
                    partition_value=p.get("partition_value"),
                    row_count=p.get("row_count"),
                    data_size=p.get("data_size"),
                    storage_size=p.get("storage_size"),
                    buckets=p.get("buckets"),
                    replication_num=p.get("replication_num"),
                    visible_version=p.get("visible_version"),
                    data_version=p.get("data_version"),
                )
                for p in raw.get("partitions", [])
            ],
            row_count=raw.get("row_count"),
            data_size=raw.get("data_size"),
            update_time=raw.get("update_time"),
        )

    async def get_view_detail(
        self, database: str, view: str, *, user: dict
    ) -> ViewDetailResponse | None:
        if (await self._visible_relations(user, database)).get(view) != "VIEW":
            return None
        raw = await explorer_repo.get_view_detail(database, view)
        if not raw:
            return None
        return ViewDetailResponse(**raw)

    async def get_mv_detail(
        self, database: str, mv: str, *, user: dict
    ) -> MaterializedViewDetailResponse | None:
        if (await self._visible_relations(user, database)).get(mv) != "VIEW":
            return None
        raw = await explorer_repo.get_mv_detail(database, mv)
        if not raw:
            return None
        return MaterializedViewDetailResponse(**raw)

    async def get_function_detail(
        self, database: str, fn: str, *, user: dict
    ) -> FunctionDetailResponse | None:
        async with caller_metadata(user) as caller:
            if fn not in await caller.function_names(database):
                return None
        raw = await explorer_repo.get_function_detail(database, fn)
        if not raw:
            return None
        return FunctionDetailResponse(**raw)

    async def function_insights(
        self, database: str, fn: str, *, user: dict, days: int = 30
    ) -> FunctionInsightsResponse | None:
        """Frame 04p insights for a function the caller's session lists."""
        async with caller_metadata(user) as caller:
            names = await caller.function_names(database)
        if fn not in names:
            return None
        from .function_usage import function_insights

        return await function_insights(
            user, database, fn, sorted(names - {fn}), days=days
        )

    async def functions_usage(
        self, database: str, *, user: dict, days: int = 30
    ) -> FunctionsUsageResponse:
        """Frame 07: statements that called each function the caller's session lists."""
        async with caller_metadata(user) as caller:
            names = sorted(await caller.function_names(database))
        from .function_usage import functions_usage

        return await functions_usage(user, database, names, days=days)

    async def function_access(
        self, database: str, fn: str, *, user: dict
    ) -> TableAccessResponse | None:
        """Who may call a function the caller's session lists (Data Access rules)."""
        async with caller_metadata(user) as caller:
            if fn not in await caller.function_names(database):
                return None
        from .function_usage import function_access

        return await function_access(user, database, fn)

    async def get_pipe_detail(
        self, database: str, pipe: str, *, user: dict
    ) -> PipeDetailResponse | None:
        raw = await explorer_repo.get_pipe_detail(database, pipe, user=user)
        if not raw:
            return None
        relations = await self._visible_relations(user, database)
        if relations.get(_relation_name(raw.get("target_table"))) != "BASE TABLE":
            return None
        return PipeDetailResponse(**raw)

    async def pipe_insights(
        self, database: str, pipe: str, *, user: dict, days: int = 7, tz: str | None = None
    ) -> dict | None:
        """Frame 04m insights for a pipe the caller's detail view shows."""
        if await self.get_pipe_detail(database, pipe, user=user) is None:
            return None
        from app.modules.pipes.insights import pipe_insights

        return await pipe_insights(user, database, pipe, days=days, tz=tz)

    async def relation_visible(
        self, user: dict, database: str, name: str, catalog: str | None = None
    ) -> bool:
        """Whether the caller's engine session lists this table or view."""
        return name in await self._visible_relations(user, database, catalog or INTERNAL_CATALOG)

    async def table_usage(
        self, database: str, table: str, *, user: dict, catalog: str | None = None, days: int = 30
    ) -> TableUsageResponse | None:
        scoped = catalog or INTERNAL_CATALOG
        if not await self.relation_visible(user, database, table, scoped):
            return None
        from .usage import table_usage

        return await table_usage(user, scoped, database, table, days)

    async def table_access(
        self, database: str, table: str, *, user: dict, catalog: str | None = None
    ) -> TableAccessResponse | None:
        scoped = catalog or INTERNAL_CATALOG
        if not await self.relation_visible(user, database, table, scoped):
            return None
        from .access import table_access

        return await table_access(user, scoped, database, table)

    async def database_usage(
        self, database: str, *, user: dict, catalog: str | None = None, days: int = 30
    ) -> DatabaseUsageResponse | None:
        scoped = catalog or INTERNAL_CATALOG
        if database not in await visibility.visible_databases(user, scoped, caller_metadata):
            return None
        relations = await self._visible_relations(user, database, scoped)
        tables = sorted(name for name, kind in relations.items() if kind == "BASE TABLE")
        from app.modules.catalog.metadata import metadata_repo
        from app.modules.catalog.securables import relation_id

        from .access import policy_badges
        from .usage import database_usage

        ids = {relation_id(scoped, database, name): name for name in tables}
        owners: dict[str, str | None] = {}
        try:
            for key, annotation in (await metadata_repo.annotations_for(list(ids))).items():
                if key in ids:
                    owners[ids[key]] = annotation.get("owner_name")
        except Exception:  # noqa: BLE001 - owners are descriptive; the list still shows
            log.debug("Catalog annotations unavailable", exc_info=True)
        policies = await policy_badges(user, scoped, database, tables)
        return await database_usage(user, scoped, database, tables, days, owners, policies)

    async def get_routine_load_detail(
        self, database: str, name: str, *, user: dict
    ) -> RoutineLoadDetailResponse | None:
        """A LakeSpace routine load into a table the caller can list, with the engine's view."""
        from app.modules.routine_load.repository import routine_load_transaction

        async with routine_load_transaction(actor_for(user), read_only=True) as repo:
            job = await repo.live_job(database, name) or await repo.latest_job(database, name)
        if job is None:
            return None
        relations = await self._visible_relations(user, database)
        if relations.get(job["table_name"]) != "BASE TABLE":
            return None
        engine = await explorer_repo.routine_load_status(database, name)
        return RoutineLoadDetailResponse(
            name=name,
            database=database,
            table_name=job["table_name"],
            connection_name=job["connection_name"],
            topic=job["topic"],
            data_format=job["data_format"],
            owner_role=job["owner_role"],
            state=job["state"],
            pause_reason=job.get("pause_reason"),
            created_at=job.get("created_at"),
            **engine,
        )

    async def routine_load_progress(
        self, database: str, name: str, *, user: dict, tz: str | None = None
    ) -> dict | None:
        """Load progress into a routine load's table from the pipe ledger (frame 04n).

        Same visibility as the detail: the caller's metadata transaction finds
        the job and their engine session lists its table.
        """
        from app.modules.pipes.insights import table_load_progress
        from app.modules.routine_load.repository import routine_load_transaction

        async with routine_load_transaction(actor_for(user), read_only=True) as repo:
            job = await repo.live_job(database, name) or await repo.latest_job(database, name)
        if job is None:
            return None
        relations = await self._visible_relations(user, database)
        if relations.get(job["table_name"]) != "BASE TABLE":
            return None
        return await table_load_progress(user, database, str(job["table_name"]), tz=tz)

    async def table_history(
        self, database: str, table: str, *, user: dict, catalog: str | None = None
    ) -> TableHistoryResponse | None:
        """The table's commits from its Iceberg snapshot log, read as the caller."""
        scoped_catalog = catalog or INTERNAL_CATALOG
        relations = await self._visible_relations(user, database, scoped_catalog)
        if table not in relations:
            return None
        async with caller_metadata(user) as meta:
            rows = await meta.snapshots(scoped_catalog, database, table)
        if rows is None:
            return TableHistoryResponse(available=False)
        return TableHistoryResponse(
            available=True, snapshots=[s for s in map(_snapshot, rows) if s is not None]
        )

    async def get_stage_id(self, database: str, stage_name: str, user: dict) -> str | None:
        """The id of the one stage with this name in ``database``, if exactly one."""
        from app.modules.stages.service import discover_stages

        rows = await discover_stages(actor_for(user), database=database, name=stage_name)
        return str(rows[0]["id"]) if len(rows) == 1 else None


def _summary_count(summary: dict, key: str) -> int | None:
    try:
        return int(summary[key])
    except (KeyError, TypeError, ValueError):
        return None


def _snapshot(row: tuple) -> TableSnapshot | None:
    """A ``$snapshots`` row: committed_at, operation and the summary map.

    The engine returns the summary as a map or as its JSON text; the Iceberg
    keys are ``added-records``, ``deleted-records`` and ``total-records``.
    """
    committed_at, operation, summary = (tuple(row) + (None, None, None))[:3]
    if not isinstance(committed_at, datetime):
        return None
    if isinstance(summary, str):
        try:
            summary = json.loads(summary)
        except ValueError:
            summary = {}
    if not isinstance(summary, dict):
        summary = {}
    return TableSnapshot(
        committed_at=committed_at,
        operation=str(operation) if operation else None,
        added_records=_summary_count(summary, "added-records"),
        deleted_records=_summary_count(summary, "deleted-records"),
        total_records=_summary_count(summary, "total-records"),
    )


async def _visible_streams(user: dict, database: str) -> list[dict]:
    """Streams in ``database`` whose source the caller may read (the Streams rule)."""
    from app.modules.streams.schemas import StreamError
    from app.modules.streams.service import stream_caller, stream_service

    caller = stream_caller(
        str(user.get("username") or ""), user.get("active_role"),
        int(user.get("security_context_version") or 1),
    )
    try:
        rows = await stream_service.list_streams(database, caller)
    except StreamError:
        return []
    except Exception:  # noqa: BLE001 - the tree still lists every other kind
        log.warning("Explorer: streams unavailable for %s", database, exc_info=True)
        return []
    return [
        {
            "name": row["name"], "source": row["source"], "mode": row.get("mode") or "STANDARD",
            "owner_role": row.get("owner_role"), "status": row.get("status") or "READY",
            "created_at": row.get("created_at"),
        }
        for row in rows
    ]


async def _visible_routine_loads(user: dict, database: str, tables: set[str]) -> list[dict]:
    """Live LakeSpace routine loads into a table of ``database`` the caller can list."""
    from app.modules.routine_load.repository import routine_load_transaction

    try:
        async with routine_load_transaction(actor_for(user), read_only=True) as repo:
            jobs = await repo.live_jobs()
    except Exception:  # noqa: BLE001
        log.warning("Explorer: routine loads unavailable for %s", database, exc_info=True)
        return []
    return [
        {
            "name": job["job_name"], "table_name": job["table_name"],
            "connection_name": job["connection_name"], "topic": job["topic"],
            "data_format": job["data_format"], "owner_role": job["owner_role"],
            "state": job["state"],
        }
        for job in jobs
        if job["database_name"] == database and job["table_name"] in tables
    ]


def _connection_of(row: dict) -> str | None:
    """The connection a stored catalog was created from, if any."""
    from app.modules.catalog.connections import CONNECTION_PROPERTY

    properties = row.get("properties") or {}
    return str(properties.get(CONNECTION_PROPERTY) or "") or None


async def _stored_catalogs() -> dict[str, dict]:
    """Catalog store rows by name; empty when the store is unavailable."""
    try:
        return {row["name"]: row for row in await catalog_repo.list_catalogs()}
    except Exception:  # noqa: BLE001 - descriptions are optional, visibility is not
        log.debug("Catalog store unavailable", exc_info=True)
        return {}


async def _stored_objects(catalog: str, database: str) -> dict[str, dict]:
    try:
        rows = await catalog_repo.list_objects(catalog, database)
    except Exception:  # noqa: BLE001
        log.debug("Catalog store unavailable", exc_info=True)
        return {}
    return {row["object_name"]: row for row in rows if row["object_type"] != "database"}


async def _external_table_detail(
    catalog: str, database: str, table: str
) -> TableDetailResponse:
    """An external relation the caller can list, described by the catalog store.

    Columns come from the last sync. A table the store has not seen yet is
    described live on the system pool, after the caller's visibility gate.
    """
    stored = (await _stored_objects(catalog, database)).get(table, {})
    try:
        columns = [
            ColumnInfo(
                name=row["column_name"],
                ordinal_position=row["ordinal"],
                data_type=row.get("data_type") or "",
                is_nullable=_yes_no(row.get("is_nullable")),
                column_comment=row.get("column_comment"),
            )
            for row in await catalog_repo.list_columns(catalog, database, table)
        ]
    except Exception:  # noqa: BLE001
        log.debug("Catalog store unavailable", exc_info=True)
        columns = []
    if not columns:
        columns = await _describe_live(catalog, database, table)
    return TableDetailResponse(
        name=table,
        database=database,
        catalog=catalog,
        columns=columns,
        properties=TableProperties(),
        partitions=[],
        row_count=stored.get("row_count"),
        data_size=stored.get("data_size"),
        object_type=stored.get("object_type") or "table",
        kind=_source_kind(stored),
    )


async def _gateway_table_detail(
    user: dict, catalog: str, database: str, table: str
) -> TableDetailResponse | None:
    """A table on the gateway engine, described by the caller's own listing.

    Its columns are the ones a ``SELECT *`` returns under the caller's role,
    masks included; nothing is read on a service connection.
    """
    from app.sql_frontend.engine.nova import column_type

    async with caller_metadata(user) as caller:
        listed = await caller.table(catalog, database, table)
    if listed is None:
        return None
    return TableDetailResponse(
        name=table,
        database=database,
        catalog=catalog,
        columns=[
            ColumnInfo(
                name=field.name,
                ordinal_position=index,
                data_type=column_type(field),
                is_nullable="YES" if field.nullable else "NO",
            )
            for index, field in enumerate(listed.columns, start=1)
        ],
        properties=TableProperties(),
        partitions=[],
        object_type="view" if listed.table_type == "VIEW" else "table",
    )


async def _describe_live(catalog: str, database: str, table: str) -> list[ColumnInfo]:
    from app.common.identifiers import check_identifier

    catalog = check_identifier(catalog, field="catalog")
    database = check_identifier(database, field="database")
    table = check_identifier(table, field="table name")
    try:
        result = await _admin().execute(f"DESC `{catalog}`.`{database}`.`{table}`")
    except Exception:  # noqa: BLE001 - an unreachable catalog shows no columns
        log.debug("Cannot describe %s.%s.%s", catalog, database, table, exc_info=True)
        return []
    return [
        ColumnInfo(
            name=str(row[0]),
            ordinal_position=index,
            data_type=str(row[1]) if len(row) > 1 and row[1] else "",
            is_nullable=str(row[2]) if len(row) > 2 and row[2] is not None else None,
        )
        for index, row in enumerate(result.get("rows") or [], start=1)
    ]


def _source_kind(row: dict) -> str | None:
    """The source's own kind of a relation; the engine's generic ``JDBC`` is not one."""
    kind = row.get("engine")
    return None if not kind or str(kind).upper() == "JDBC" else str(kind)


def _yes_no(value: object) -> str | None:
    if value is None:
        return None
    return "YES" if value else "NO"


def _relation_name(value: object) -> str:
    """Last part of a possibly qualified relation name (``db.table`` → ``table``)."""
    return str(value or "").rsplit(".", 1)[-1].strip("`")


explorer_service = ExplorerService()
