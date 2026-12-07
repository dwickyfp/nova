"""Explorer service — business logic for database explorer."""

from __future__ import annotations

import json
import logging
import re
from datetime import datetime
from typing import Any

from app.modules.catalog import visibility
from app.modules.catalog.repository import catalog_repo
from app.modules.catalog.sources import describe_catalog_source
from app.modules.intelligence.entities import entity_registry
from app.modules.intelligence.feature_store import feature_store
from app.modules.intelligence.semantic_views import semantic_view_service

from .function_usage import function_language
from .repository import caller_metadata, schema_scope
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
    MaterializedViewSummary,
    PipeDetailResponse,
    PipeSummary,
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

#: The table a pipe's ``COPY INTO`` loads.
_COPY_TARGET = re.compile(r"^\s*COPY\s+INTO\s+((?:\"(?:[^\"]|\"\")*\"|[^\s(\"]+)+)", re.IGNORECASE)


def _when(value: Any) -> datetime | None:
    return value if isinstance(value, datetime) else None


def _text(value: Any) -> str | None:
    return None if value is None or value == "" else str(value)


def _pipe_target(definition: Any) -> str | None:
    """The table a pipe's ``COPY INTO`` loads, as written."""
    match = _COPY_TARGET.match(str(definition or ""))
    return match.group(1) if match else None


def _function_language(row: dict[str, Any]) -> str:
    """SQL, Python, Java or AI for a ``SHOW USER FUNCTIONS`` row."""
    language = str(row.get("language") or "SQL").strip()
    if language.upper() == "SQL":
        return function_language(str(row.get("body") or ""))
    return language.title()


class ExplorerService:
    """Build the tree and its detail panes from the caller's gateway session.

    Visibility and description come from the caller's own LakeSpace session
    under their active role (briefly cached per security context). A source
    catalog only provides data: its relations, described by the LakeSpace
    Catalog store.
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

    async def catalog_of(self, user: dict, catalog: str | None, database: str) -> str | None:
        """The tree catalog of ``database``: ``catalog`` when given, else the one
        visible catalog holding a database of that name, else ``None``."""
        if catalog:
            return catalog
        holding = [
            cat["name"]
            for cat in await visibility.visible_catalogs(user, caller_metadata)
            if database in cat["databases"]
        ]
        return holding[0] if len(holding) == 1 else None

    async def get_database_objects(
        self, database: str, catalog: str | None = None, *, user: dict
    ) -> DatabaseObjectsResponse | None:
        """Objects in one database, or ``None`` when the caller cannot see it."""
        scoped_catalog = await self.catalog_of(user, catalog, database)
        if scoped_catalog is None or database not in await visibility.visible_databases(
            user, scoped_catalog, caller_metadata
        ):
            return None
        relations = await visibility.visible_relations(
            user, scoped_catalog, database, caller_metadata
        )
        internal = await _is_internal(scoped_catalog)
        base_tables = sorted(name for name, kind in relations.items() if kind == "BASE TABLE")
        views = sorted(name for name, kind in relations.items() if kind == "VIEW")

        tables_raw: list[dict] = []
        views_raw: list[dict] = []
        mvs_raw: list[dict] = []
        funcs_raw: list[dict] = []
        pipes_raw: list[dict] = []
        stages_raw: list[dict] = []
        tasks_raw: list[dict] = []
        streams_raw: list[dict] = []
        if internal:
            # Everything here is what the caller's own gateway session lists
            # under their active role; a SHOW it refuses lists nothing.
            scope = schema_scope(scoped_catalog, database)
            async with caller_metadata(user) as caller:
                tables_shown = await caller.described("TABLES", scoped_catalog, database)
                views_shown = await caller.described("VIEWS", scoped_catalog, database)
                funcs_raw = await caller.functions(scoped_catalog, database)
                pipes_raw = await caller.show(f"SHOW PIPES {scope}")
                stages_raw = await caller.show(f"SHOW STAGES {scope}")
                tasks_raw = await caller.tasks(scoped_catalog, database)
            tables_raw = [
                {
                    "name": name,
                    "comment": _text(tables_shown.get(name, {}).get("comment")),
                    "create_time": _when(tables_shown.get(name, {}).get("created_at")),
                }
                for name in base_tables
            ]
            views_raw = [
                {"name": name, "definer": _text(views_shown.get(name, {}).get("owner_role"))}
                for name in views
            ]
            streams_raw = await _visible_streams(user, database)
        else:
            # A source catalog only provides data: its relations, sorted into
            # the kinds its source reported.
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
        entities: list[Any] = []
        semantic_views: list[dict] = []
        feature_views: list[dict] = []
        if internal:
            entities, semantic_views, feature_views = await _intelligence_objects(
                user, scoped_catalog, database
            )

        return DatabaseObjectsResponse(
            database=database,
            tables=[
                TableSummary(
                    name=t["name"],
                    comment=t.get("comment"),
                    engine=t.get("engine"),
                    row_count=t.get("row_count"),
                    data_size=t.get("data_size"),
                    create_time=t.get("create_time"),
                    update_time=t.get("update_time"),
                )
                for t in tables_raw
            ],
            views=[
                ViewSummary(name=v["name"], definer=v.get("definer")) for v in views_raw
            ],
            materialized_views=[MaterializedViewSummary(name=m["name"]) for m in mvs_raw],
            functions=[
                FunctionSummary(
                    name=str(f["name"]),
                    routine_type="FUNCTION",
                    definer=_text(f.get("owner_role")),
                    created=_when(f.get("created_at")),
                    signature=_text(f.get("arguments")),
                    return_type=_text(f.get("return_type")),
                    language=_function_language(f),
                )
                for f in funcs_raw
            ],
            pipes=[
                PipeSummary(
                    name=str(p["name"]),
                    state=_text(p.get("state")),
                    target_table=_pipe_target(p.get("definition")),
                    load_status=_text(p.get("last_run_state")),
                    created_time=_when(p.get("created_at")),
                )
                for p in pipes_raw
            ],
            stages=[
                StageSummary(
                    name=str(s["name"]),
                    # Empty for a stage whose files LakeSpace keeps.
                    storage_connection=_text(s.get("connection")),
                    base_prefix=_text(s.get("path")),
                    created_at=_when(s.get("created_at")),
                )
                for s in stages_raw
            ],
            tasks=[
                TaskSummary(
                    name=str(t["name"]),
                    schedule_expr=_text(t.get("schedule")),
                    overlap_policy=_text(t.get("overlap")),
                    next_run_at=_when(t.get("next_run_at")),
                )
                for t in tasks_raw
            ],
            streams=[StreamSummary(**row) for row in streams_raw],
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
                "entities": len(entities),
                "semantic_views": len(semantic_views),
                "feature_views": len(feature_views),
            },
        )

    async def _visible_relations(
        self, user: dict, database: str, catalog: str
    ) -> dict[str, str]:
        return await visibility.visible_relations(user, catalog, database, caller_metadata)

    async def get_table_detail(
        self, database: str, table: str, *, user: dict, catalog: str | None = None
    ) -> TableDetailResponse | None:
        """A table or view, as the caller's own listing describes it.

        Any relation of a source catalog: its views and materialized views are
        described and previewed like its tables.
        """
        scoped_catalog = await self.catalog_of(user, catalog, database)
        if scoped_catalog is None:
            return None
        if table not in await self._visible_relations(user, database, scoped_catalog):
            return None
        return await _gateway_table_detail(user, scoped_catalog, database, table)

    async def get_view_detail(
        self, database: str, view: str, *, user: dict, catalog: str | None = None
    ) -> ViewDetailResponse | None:
        scoped_catalog = await self.catalog_of(user, catalog, database)
        if scoped_catalog is None:
            return None
        if (await self._visible_relations(user, database, scoped_catalog)).get(view) != "VIEW":
            return None
        detail = await _gateway_table_detail(user, scoped_catalog, database, view)
        if detail is None:
            return None
        async with caller_metadata(user) as caller:
            shown = (await caller.described("VIEWS", scoped_catalog, database)).get(view, {})
        return ViewDetailResponse(
            name=view,
            database=database,
            catalog=scoped_catalog,
            columns=detail.columns,
            comment=_text(shown.get("comment")),
            created_at=_when(shown.get("created_at")),
            definer=_text(shown.get("owner_role")),
        )

    async def _function_row(
        self, user: dict, catalog: str, database: str, fn: str
    ) -> tuple[dict[str, Any] | None, set[str]]:
        """The function's ``SHOW USER FUNCTIONS`` row and every name listed beside it."""
        async with caller_metadata(user) as caller:
            rows = await caller.functions(catalog, database)
        names = {str(row["name"]) for row in rows}
        return next((row for row in rows if str(row["name"]) == fn), None), names

    async def get_function_detail(
        self, database: str, fn: str, *, user: dict, catalog: str | None = None
    ) -> FunctionDetailResponse | None:
        scoped_catalog = await self.catalog_of(user, catalog, database)
        if scoped_catalog is None:
            return None
        row, _ = await self._function_row(user, scoped_catalog, database, fn)
        if row is None:
            return None
        return FunctionDetailResponse(
            name=fn,
            database=database,
            signature=_text(row.get("arguments")),
            return_type=_text(row.get("return_type")),
            function_type=_function_language(row),
            routine_type="FUNCTION",
            definition=_text(row.get("body")),
            definer=_text(row.get("owner_role")),
            created=_when(row.get("created_at")),
            comment=_text(row.get("comment")),
        )

    async def function_insights(
        self, database: str, fn: str, *, user: dict, catalog: str | None = None, days: int = 30
    ) -> FunctionInsightsResponse | None:
        """Frame 04p insights for a function the caller's session lists."""
        scoped_catalog = await self.catalog_of(user, catalog, database)
        if scoped_catalog is None:
            return None
        row, names = await self._function_row(user, scoped_catalog, database, fn)
        if row is None:
            return None
        from .function_usage import function_insights

        return await function_insights(
            user, scoped_catalog, database, fn, sorted(names - {fn}), days=days
        )

    async def functions_usage(
        self, database: str, *, user: dict, catalog: str | None = None, days: int = 30
    ) -> FunctionsUsageResponse:
        """Frame 07: statements that called each function the caller's session lists."""
        scoped_catalog = await self.catalog_of(user, catalog, database)
        names: list[str] = []
        if scoped_catalog is not None:
            async with caller_metadata(user) as caller:
                names = sorted(await caller.function_names(scoped_catalog, database))
        from .function_usage import functions_usage

        return await functions_usage(user, database, names, days=days)

    async def function_access(
        self, database: str, fn: str, *, user: dict, catalog: str | None = None
    ) -> TableAccessResponse | None:
        """Who may call a function the caller's session lists (Data Access rules)."""
        scoped_catalog = await self.catalog_of(user, catalog, database)
        if scoped_catalog is None:
            return None
        row, _ = await self._function_row(user, scoped_catalog, database, fn)
        if row is None:
            return None
        from .function_usage import function_access

        return await function_access(user, database, fn)

    async def get_pipe_detail(
        self, database: str, pipe: str, *, user: dict, catalog: str | None = None
    ) -> PipeDetailResponse | None:
        """A pipe the caller's ``SHOW PIPES`` lists, with its definition."""
        scoped_catalog = await self.catalog_of(user, catalog, database)
        if scoped_catalog is None:
            return None
        async with caller_metadata(user) as caller:
            rows = await caller.show(f"SHOW PIPES {schema_scope(scoped_catalog, database)}")
        row = next((r for r in rows if str(r.get("name")) == pipe), None)
        if row is None:
            return None
        properties = {
            key.upper(): str(row[key])
            for key in ("owner_role", "run_as_role", "comment", "last_run_at", "next_run_at")
            if row.get(key) is not None
        }
        return PipeDetailResponse(
            name=pipe,
            database=database,
            state=_text(row.get("state")),
            target_table=_pipe_target(row.get("definition")),
            properties=properties,
            load_status=_text(row.get("last_run_state")),
            created_time=_when(row.get("created_at")),
            create_ddl=_text(row.get("definition")),
        )

    async def pipe_insights(
        self,
        database: str,
        pipe: str,
        *,
        user: dict,
        catalog: str | None = None,
        days: int = 7,
        tz: str | None = None,
    ) -> dict | None:
        """Frame 04m insights for a pipe the caller's detail view shows."""
        if await self.get_pipe_detail(database, pipe, user=user, catalog=catalog) is None:
            return None
        from app.modules.pipes.insights import pipe_insights

        return await pipe_insights(user, database, pipe, days=days, tz=tz)

    async def relation_visible(
        self, user: dict, database: str, name: str, catalog: str | None = None
    ) -> bool:
        """Whether the caller's engine session lists this table or view."""
        scoped = await self.catalog_of(user, catalog, database)
        return scoped is not None and name in await self._visible_relations(
            user, database, scoped
        )

    async def table_usage(
        self, database: str, table: str, *, user: dict, catalog: str | None = None, days: int = 30
    ) -> TableUsageResponse | None:
        scoped = await self.catalog_of(user, catalog, database)
        if scoped is None or not await self.relation_visible(user, database, table, scoped):
            return None
        from .usage import table_usage

        return await table_usage(user, scoped, database, table, days)

    async def table_access(
        self, database: str, table: str, *, user: dict, catalog: str | None = None
    ) -> TableAccessResponse | None:
        scoped = await self.catalog_of(user, catalog, database)
        if scoped is None or not await self.relation_visible(user, database, table, scoped):
            return None
        from .access import table_access

        return await table_access(user, scoped, database, table)

    async def database_usage(
        self, database: str, *, user: dict, catalog: str | None = None, days: int = 30
    ) -> DatabaseUsageResponse | None:
        scoped = await self.catalog_of(user, catalog, database)
        if scoped is None or database not in await visibility.visible_databases(
            user, scoped, caller_metadata
        ):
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

    async def table_history(
        self, database: str, table: str, *, user: dict, catalog: str | None = None
    ) -> TableHistoryResponse | None:
        """The table's commits from its Iceberg snapshot log, read as the caller."""
        scoped_catalog = await self.catalog_of(user, catalog, database)
        if scoped_catalog is None:
            return None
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
        from app.core.metadata_scope import actor_for
        from app.modules.stages.service import discover_stages

        rows = await discover_stages(actor_for(user), database=database, name=stage_name)
        return str(rows[0]["id"]) if len(rows) == 1 else None


async def _intelligence_objects(
    user: dict, catalog: str, database: str
) -> tuple[list[Any], list[dict], list[dict]]:
    """Entities, Semantic Views and feature views of one schema the caller may see.

    Each list is the owner's own, read as the caller; when the metadata store
    cannot answer, the tree shows the schema's other objects without them.
    """
    try:
        entities = [
            entity for entity in await entity_registry.list(user)
            if entity.catalog == catalog and entity.database == database
        ]
        entity_ids = {entity.id for entity in entities}
        semantic_views = [
            view for view in await semantic_view_service.list(user)
            if view["catalog_name"] == catalog and view["database_name"] == database
        ]
        feature_views = [
            view for view in await feature_store.list_views(user)
            if view["entity_id"] in entity_ids
        ]
    except Exception:  # noqa: BLE001 - the tree still lists every other kind
        log.warning("Explorer: intelligence objects unavailable for %s", database, exc_info=True)
        return [], [], []
    return entities, semantic_views, feature_views


async def _is_internal(catalog: str) -> bool:
    """Whether a tree catalog is a LakeSpace database rather than a source's.

    A catalog the store records with a source type (PostgreSQL, Snowflake,
    StarRocks, ...) only provides data; every other gateway database is
    LakeSpace's own.
    """
    row = (await _stored_catalogs()).get(catalog) or {}
    source = describe_catalog_source(row.get("catalog_type") or "internal")
    return source.source_type == "internal"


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


async def _gateway_table_detail(
    user: dict, catalog: str, database: str, table: str
) -> TableDetailResponse | None:
    """A table on the gateway engine, described by the caller's own listing.

    Its columns are the ones a ``SELECT *`` returns under the caller's role,
    masks included; nothing is read on a service connection.
    """
    from app.sql_frontend.engine.lakespace import column_type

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
        object_type="view" if listed.table_type == "VIEW" else "table",
    )


def _source_kind(row: dict) -> str | None:
    """The source's own kind of a relation; the engine's generic ``JDBC`` is not one."""
    kind = row.get("engine")
    return None if not kind or str(kind).upper() == "JDBC" else str(kind)


explorer_service = ExplorerService()
