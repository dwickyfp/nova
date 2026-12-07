"""Explorer repository — read-only StarRocks metadata queries.

Which catalogs, databases, and relations a user sees is decided by the engine
on the caller's own connection under their active role (:class:`CallerMetadata`),
so the gateway filters the tree. The system pool (:class:`ExplorerRepository`) only
adds descriptive detail — table model, partitions, refresh state — and the
service calls it only for objects the caller's session already listed.

Identifiers that arrive from the API (catalog, database, table, view, mv,
function, pipe) are validated against the shared allow-list before they are
interpolated into a statement. The catalog/database names in particular reach
the root pool through ``SHOW ... FROM``, so an unvalidated path segment would
be a root-context breakout (NOVA-89). Value predicates already use ``%s``
placeholders; this covers the identifiers that cannot be parameterized.
"""

import contextlib
import json
import logging
from collections.abc import AsyncIterator
from typing import Any

from app.common.identifiers import check_identifier
from app.core.exceptions import InsufficientRoleError, StarRocksError
from app.core.security import session_password
from app.modules.access_control.security_context import SecurityContext, SecurityContextError
from app.sql_frontend.engine import current_engine

log = logging.getLogger(__name__)


def _admin():
    """Engine administration for this module (catalog_metadata)."""
    from app.sql_frontend.engine import current_engine

    return current_engine().admin("catalog_metadata")


SYSTEM_DBS = frozenset({"_statistics_", "information_schema", "sys"})
INTERNAL_CATALOG = "default_catalog"


#: Engine messages that mean "not for you": an empty answer is the answer.
_REFUSAL_MARKERS = ("access denied", "privilege", "permission", "not authorized")


class CallerMetadata:
    """Engine metadata as one caller sees it under their active role.

    Every statement runs on the caller's connection, so the gateway decides what
    is listed. A statement the engine refuses, or a catalog it cannot reach,
    yields an empty answer: nothing is shown that the caller could not list.
    A refusal is a real answer; an unreachable source is not, so
    :attr:`unreachable` tells the visibility cache not to keep it.
    """

    def __init__(self, cursor: Any) -> None:
        self._cursor = cursor
        #: A listing failed for a reason other than a refusal (a source that
        #: timed out or is down): its empty answer must not be cached.
        self.unreachable = False

    async def _rows(self, sql: str) -> list[tuple]:
        try:
            await self._cursor.execute(sql)
            return list(await self._cursor.fetchall())
        except Exception as exc:  # noqa: BLE001 - a refusal hides the object
            if any(marker in str(exc).lower() for marker in _REFUSAL_MARKERS):
                log.debug("Caller metadata statement refused: %s", exc)
            else:
                self.unreachable = True
                log.info("Caller metadata statement failed: %s", exc)
            return []

    async def catalogs(self) -> list[dict]:
        return [
            {
                "name": row[0],
                "type": row[1] if len(row) > 1 else "Internal",
                "comment": row[2] if len(row) > 2 else None,
            }
            for row in await self._rows("SHOW CATALOGS")
        ]

    async def databases(self, catalog: str) -> list[str]:
        catalog = check_identifier(catalog, field="catalog")
        return [
            row[0]
            for row in await self._rows(f"SHOW DATABASES FROM `{catalog}`")
            if row[0] not in SYSTEM_DBS
        ]

    async def relations(self, catalog: str, database: str) -> dict[str, str]:
        """Map each visible relation to its type: ``BASE TABLE`` or ``VIEW``.

        StarRocks reports materialized views as ``VIEW`` here.
        """
        catalog = check_identifier(catalog, field="catalog")
        database = check_identifier(database, field="database")
        rows = await self._rows(f"SHOW FULL TABLES FROM `{catalog}`.`{database}`")
        # LakeSpace Streams' change journals are LakeSpace-managed, not user objects.
        return {
            row[0]: (row[1] if len(row) > 1 else "BASE TABLE")
            for row in rows
            if not str(row[0]).startswith("__nova_stream_")
        }

    async def snapshots(
        self, catalog: str, database: str, table: str, limit: int = 200
    ) -> list[tuple] | None:
        """The table's Iceberg snapshot log, newest first, as the caller reads it.

        ``None`` when the engine has no snapshot table for this relation (a
        native table, or an engine without Iceberg metadata tables) or refuses
        it; the caller then sees "no load history" rather than an error.
        """
        catalog = check_identifier(catalog, field="catalog")
        database = check_identifier(database, field="database")
        table = check_identifier(table, field="table")
        try:
            await self._cursor.execute(
                f"SELECT committed_at, operation, summary FROM "
                f"`{catalog}`.`{database}`.`{table}$snapshots` "
                f"ORDER BY committed_at DESC LIMIT {int(limit)}"
            )
            return list(await self._cursor.fetchall())
        except Exception as exc:  # noqa: BLE001 - no snapshot table: no history
            log.info("Caller snapshot log unavailable: %s", exc)
            return None

    async def function_names(self, database: str) -> set[str]:
        database = check_identifier(database, field="database")
        rows = await self._rows(f"SHOW FULL FUNCTIONS FROM `{database}`")
        return {row[0].split("(")[0] for row in rows if row and row[0]}


class GatewayCallerMetadata:
    """Catalog metadata as one caller sees it on the gateway engine.

    One Flight SQL ``GetTables`` listing on the caller's own gateway session
    answers every question: the gateway lists only the tables the session's
    role may read, with the columns a ``SELECT *`` returns under its policy.
    Gateway databases are the tree's catalogs and their schemas its databases,
    as three-part SQL names read them (``database.schema.table``). The gateway
    has no functions here. A listing that fails is unreachable, never a
    partial answer.
    """

    def __init__(self, session: Any) -> None:
        self._session = session
        self._listing: list[Any] | None = None
        self.unreachable = False

    async def tables(self) -> list[Any]:
        if self._listing is None:
            try:
                self._listing = await self._session._tables(None, None, None)
            except StarRocksError as exc:
                self.unreachable = True
                log.info("Gateway catalog listing failed: %s", exc)
                self._listing = []
        return self._listing

    async def catalogs(self) -> list[dict]:
        names = sorted({t.database for t in await self.tables() if t.database})
        return [{"name": name, "type": "Internal", "comment": None} for name in names]

    async def databases(self, catalog: str) -> list[str]:
        return sorted({t.schema for t in await self.tables() if t.database == catalog})

    async def relations(self, catalog: str, database: str) -> dict[str, str]:
        return {
            t.name: "VIEW" if t.table_type == "VIEW" else "BASE TABLE"
            for t in await self.tables()
            if t.database == catalog and t.schema == database
        }

    async def function_names(self, database: str) -> set[str]:
        return set()

    async def table(self, catalog: str, database: str, name: str) -> Any | None:
        """The listed table, with its policy-visible Arrow schema, or ``None``."""
        for t in await self.tables():
            if (t.database, t.schema, t.name) == (catalog, database, name):
                return t
        return None


def on_gateway() -> bool:
    """Whether catalog metadata comes from the caller's gateway session."""
    return current_engine().name == "nova"


@contextlib.asynccontextmanager
async def caller_metadata(user: dict) -> AsyncIterator[Any]:
    """Open the caller's engine session under their active role."""
    active_role = user.get("active_role")
    if not active_role:
        raise InsufficientRoleError("An active role is required")
    if on_gateway():
        # The gateway signs the caller in by identity: principal, active role,
        # security context version and session. Nothing falls back.
        try:
            identity = SecurityContext.from_session(user)
        except SecurityContextError:
            raise InsufficientRoleError("An active role is required") from None
        async with current_engine().connect_as_caller(
            user["username"], "", identity=identity
        ) as session:
            yield GatewayCallerMetadata(session)
        return
    password = session_password(user["encrypted_password"])
    async with (
        current_engine().connect_as_caller(user["username"], password) as session,
        session.cursor() as cur,
    ):
        await cur.execute(f"SET ROLE {check_identifier(active_role, field='role')}")
        yield CallerMetadata(cur)


class ExplorerRepository:
    """Descriptive StarRocks metadata via the system pool.

    Callers must restrict every result to objects :class:`CallerMetadata`
    listed for the user; these queries do not filter by user.
    """

    # ── Database objects ───────────────────────────────────────

    async def list_tables(self, database: str) -> list[dict]:
        """Internal-catalog tables via information_schema.TABLES_CONFIG."""
        sql = (
            "SELECT TABLE_NAME, TABLE_MODEL, PRIMARY_KEY, "
            "DISTRIBUTE_KEY, DISTRIBUTE_TYPE, DISTRIBUTE_BUCKET, "
            "SORT_KEY, PROPERTIES "
            "FROM information_schema.tables_config "
            "WHERE TABLE_SCHEMA = %s"
        )
        result = await _admin().execute(sql, [database])

        # Also get row counts and sizes from information_schema.tables
        stats_sql = (
            "SELECT TABLE_NAME, ENGINE, TABLE_ROWS, DATA_LENGTH, CREATE_TIME, UPDATE_TIME "
            "FROM information_schema.tables "
            "WHERE TABLE_SCHEMA = %s AND TABLE_TYPE = 'BASE TABLE'"
        )
        stats_result = await _admin().execute(stats_sql, [database])
        stats_map: dict[str, dict] = {}
        for row in stats_result["rows"]:
            stats_map[row[0]] = {
                "engine": row[1],
                "row_count": row[2],
                "data_size": row[3],
                "create_time": row[4],
                "update_time": row[5] if len(row) > 5 else None,
            }

        tables = []
        for row in result["rows"]:
            name = row[0]
            props_raw = row[7]
            props = {}
            if props_raw:
                with contextlib.suppress(json.JSONDecodeError, TypeError):
                    props = json.loads(props_raw) if isinstance(props_raw, str) else props_raw

            stat = stats_map.get(name, {})
            tables.append({
                "name": name,
                "table_model": row[1],
                "engine": stat.get("engine"),
                "row_count": stat.get("row_count"),
                "data_size": stat.get("data_size"),
                "create_time": stat.get("create_time"),
                "update_time": stat.get("update_time"),
                "primary_key": row[2],
                "partition_key": None,  # not in tables_config
                "distribute_key": row[3],
                "distribute_type": row[4],
                "distribute_bucket": row[5],
                "sort_key": row[6],
                "properties": props,
            })
        return tables

    async def list_views(self, database: str) -> list[dict]:
        """Views via information_schema.VIEWS."""
        sql = (
            "SELECT TABLE_NAME, DEFINER, IS_UPDATABLE "
            "FROM information_schema.views "
            "WHERE TABLE_SCHEMA = %s"
        )
        result = await _admin().execute(sql, [database])
        return [
            {
                "name": row[0],
                "definer": row[1],
                "is_updatable": row[2],
            }
            for row in result["rows"]
        ]

    async def list_materialized_views(self, database: str) -> list[dict]:
        """MVs via information_schema.materialized_views."""
        sql = (
            "SELECT TABLE_NAME, REFRESH_TYPE, IS_ACTIVE, "
            "LAST_REFRESH_STATE, TABLE_ROWS, QUERY_REWRITE_STATUS "
            "FROM information_schema.materialized_views "
            "WHERE TABLE_SCHEMA = %s"
        )
        result = await _admin().execute(sql, [database])
        return [
            {
                "name": row[0],
                "refresh_type": row[1],
                "is_active": bool(row[2]) if row[2] is not None else None,
                "last_refresh_state": row[3],
                "table_rows": row[4],
                "query_rewrite_status": row[5],
            }
            for row in result["rows"]
        ]

    async def list_functions(self, database: str) -> list[dict]:
        """UDFs via SHOW FULL FUNCTIONS."""
        database = check_identifier(database, field="database")
        try:
            result = await _admin().execute(
                f"SHOW FULL FUNCTIONS FROM `{database}`"
            )
            return [
                {
                    "name": row[0].split("(")[0] if row[0] else "",
                    "signature": row[0],
                    "routine_type": row[2] or "FUNCTION",
                    "definer": None,
                    "created": None,
                    "return_type": row[1],
                    "properties": row[4] if len(row) > 4 else None,
                }
                for row in result["rows"]
            ]
        except Exception:
            return []

    async def list_pipes(self, database: str, *, user: dict) -> list[dict]:
        """LakeSpace pipes of the caller's active role in ``database`` (LakeSpace metadata)."""
        from app.modules.pipes.views import explorer_pipes

        return await explorer_pipes(user, database)

    async def list_tasks(self, database: str) -> list[dict]:
        """LakeSpace ``CREATE TASK`` definitions from CONFIG_TASKS for a database.

        Credential-invisible: only names/schedule metadata are selected, never
        the task body (which can name a stage whose credentials LakeSpace injects at
        execution time).
        """
        from app.core.metadata_actor import current_actor
        from app.modules.task_orchestration.repository import TaskOrchestrationRepository

        tasks = await TaskOrchestrationRepository(current_actor()).list_tasks()
        columns = (
            "name", "schedule_kind", "schedule_expr", "timezone", "overlap_policy",
            "lifecycle_state",
        )
        return [
            {column: task.get(column) for column in columns}
            for task in tasks if task["database_name"] == database
        ]

    # ── Detail views ───────────────────────────────────────────

    async def get_table_detail(self, database: str, table: str) -> dict | None:
        """Full table detail: columns, partitions, properties, DDL."""
        database = check_identifier(database, field="database")
        table = check_identifier(table, field="table name")
        # Columns from information_schema
        cols_sql = (
            "SELECT COLUMN_NAME, ORDINAL_POSITION, DATA_TYPE, COLUMN_TYPE, "
            "IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, EXTRA, COLUMN_COMMENT, "
            "NUMERIC_PRECISION, NUMERIC_SCALE, CHARACTER_MAXIMUM_LENGTH "
            "FROM information_schema.columns "
            "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s "
            "ORDER BY ORDINAL_POSITION"
        )
        cols_result = await _admin().execute(cols_sql, [database, table])
        if not cols_result["rows"]:
            return None

        columns = [
            {
                "name": r[0],
                "ordinal_position": r[1],
                "data_type": r[2],
                "column_type": r[3],
                "is_nullable": r[4],
                "column_key": r[5],
                "column_default": r[6],
                "extra": r[7],
                "column_comment": r[8],
                "numeric_precision": r[9],
                "numeric_scale": r[10],
                "character_maximum_length": r[11],
            }
            for r in cols_result["rows"]
        ]

        # Properties from tables_config
        props_sql = (
            "SELECT TABLE_MODEL, PRIMARY_KEY, PARTITION_KEY, "
            "DISTRIBUTE_KEY, DISTRIBUTE_TYPE, DISTRIBUTE_BUCKET, "
            "SORT_KEY, PROPERTIES "
            "FROM information_schema.tables_config "
            "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s"
        )
        props_result = await _admin().execute(props_sql, [database, table])
        properties: dict = {}
        if props_result["rows"]:
            r = props_result["rows"][0]
            props_raw = r[7]
            props_dict: dict = {}
            if props_raw:
                with contextlib.suppress(json.JSONDecodeError, TypeError):
                    props_dict = (
                        json.loads(props_raw)
                        if isinstance(props_raw, str)
                        else (props_raw or {})
                    )
            properties = {
                "table_model": r[0],
                "primary_key": r[1],
                "partition_key": r[2],
                "distribute_key": r[3],
                "distribute_type": r[4],
                "distribute_bucket": r[5],
                "sort_key": r[6],
                "properties": props_dict,
            }

        # DDL
        create_ddl = None
        try:
            ddl_result = await _admin().execute(
                f"SHOW CREATE TABLE `{database}`.`{table}`"
            )
            create_ddl = ddl_result["rows"][0][1] if ddl_result["rows"] else None
        except Exception:
            pass

        # Partitions via partitions_meta (StarRocks-specific)
        partitions: list[dict] = []
        try:
            part_sql = (
                "SELECT PARTITION_NAME, PARTITION_ID, PARTITION_KEY, "
                "PARTITION_VALUE, ROW_COUNT, DATA_SIZE, STORAGE_SIZE, "
                "BUCKETS, REPLICATION_NUM, VISIBLE_VERSION, DATA_VERSION "
                "FROM information_schema.partitions_meta "
                "WHERE DB_NAME = %s AND TABLE_NAME = %s "
                "ORDER BY PARTITION_ID"
            )
            part_result = await _admin().execute(part_sql, [database, table])
            partitions = [
                {
                    "name": r[0],
                    "partition_id": r[1],
                    "partition_key": r[2],
                    "partition_value": r[3],
                    "row_count": r[4],
                    "data_size": r[5],
                    "storage_size": r[6],
                    "buckets": r[7],
                    "replication_num": r[8],
                    "visible_version": r[9],
                    "data_version": r[10],
                }
                for r in part_result["rows"]
            ]
        except Exception as e:
            log.warning("Failed to fetch partitions for %s.%s: %s", database, table, e)

        # Stats
        row_count = None
        data_size = None
        update_time = None
        try:
            stats_sql = (
                "SELECT TABLE_ROWS, DATA_LENGTH, UPDATE_TIME "
                "FROM information_schema.tables "
                "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s"
            )
            stats_result = await _admin().execute(stats_sql, [database, table])
            if stats_result["rows"]:
                row_count = stats_result["rows"][0][0]
                data_size = stats_result["rows"][0][1]
                if len(stats_result["rows"][0]) > 2:
                    update_time = stats_result["rows"][0][2]
        except Exception:
            pass

        return {
            "name": table,
            "database": database,
            "columns": columns,
            "properties": properties,
            "partitions": partitions,
            "row_count": row_count,
            "data_size": data_size,
            "update_time": update_time,
            "create_ddl": create_ddl,
        }

    async def routine_load_status(self, database: str, name: str) -> dict:
        """The engine's view of one routine load: state, counters and partition lag.

        Only called for a job whose target table the caller's session listed.
        An unreachable engine answers with no figures rather than an error.
        """
        from app.modules.routine_load.service import quote_name

        database = check_identifier(database, field="database")
        try:
            result = await _admin().execute(
                f"SHOW ALL ROUTINE LOAD FOR {quote_name(database, name)}"
            )
        except Exception:  # noqa: BLE001
            log.info("Routine load %s.%s: engine status unavailable", database, name)
            return {}
        columns = result.get("columns") or []
        jobs = [dict(zip(columns, row, strict=False)) for row in result.get("rows") or []]
        if not jobs:
            return {}
        job = max(jobs, key=lambda item: int(str(item.get("Id") or 0)))
        statistic = _json(job.get("Statistic"))
        progress = _json(job.get("Progress"))
        latest = _json(job.get("LatestSourcePosition"))
        lag = _json(job.get("Lag"))
        partitions = []
        for partition in sorted(set(progress) | set(latest) | set(lag), key=_partition_key):
            value = _int(lag.get(partition))
            head, done = _int(latest.get(partition)), _int(progress.get(partition))
            if value is None and head is not None and done is not None:
                value = max(0, head - done)
            partitions.append({"partition": str(partition), "lag": value})
        urls = str(job.get("ErrorLogUrls") or "").split(",")
        return {
            "engine_state": job.get("State"),
            "loaded_rows": _int(statistic.get("loadedRows")),
            "error_rows": _int(statistic.get("errorRows")),
            "received_bytes": _int(statistic.get("receivedBytes")),
            "rows_per_second": _int(statistic.get("loadRowsRate")),
            "partitions": partitions,
            "error_urls": [url.strip() for url in urls if url.strip()],
            "reason_of_state_changed": job.get("ReasonOfStateChanged") or None,
        }

    async def get_view_detail(self, database: str, view: str) -> dict | None:
        """View detail from information_schema.views + SHOW CREATE VIEW."""
        database = check_identifier(database, field="database")
        view = check_identifier(view, field="view name")
        sql = (
            "SELECT TABLE_NAME, VIEW_DEFINITION, DEFINER, "
            "SECURITY_TYPE, IS_UPDATABLE "
            "FROM information_schema.views "
            "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s"
        )
        result = await _admin().execute(sql, [database, view])
        if not result["rows"]:
            return None
        r = result["rows"][0]
        detail = {
            "name": r[0],
            "database": database,
            "definition": r[1],
            "definer": r[2],
            "security_type": r[3],
            "is_updatable": r[4],
        }

        # DDL
        try:
            ddl_result = await _admin().execute(
                f"SHOW CREATE VIEW `{database}`.`{view}`"
            )
            detail["create_ddl"] = ddl_result["rows"][0][1] if ddl_result["rows"] else None
        except Exception:
            detail["create_ddl"] = None

        return detail

    async def get_mv_detail(self, database: str, mv: str) -> dict | None:
        """MV detail from information_schema.materialized_views."""
        database = check_identifier(database, field="database")
        mv = check_identifier(mv, field="materialized view name")
        sql = (
            "SELECT TABLE_NAME, MATERIALIZED_VIEW_DEFINITION, REFRESH_TYPE, "
            "IS_ACTIVE, INACTIVE_REASON, TASK_NAME, "
            "LAST_REFRESH_STATE, LAST_REFRESH_ERROR_MESSAGE, "
            "LAST_REFRESH_START_TIME, LAST_REFRESH_FINISHED_TIME, "
            "LAST_REFRESH_DURATION, TABLE_ROWS, QUERY_REWRITE_STATUS, "
            "CREATOR "
            "FROM information_schema.materialized_views "
            "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s"
        )
        result = await _admin().execute(sql, [database, mv])
        if not result["rows"]:
            return None
        r = result["rows"][0]
        return {
            "name": r[0],
            "database": database,
            "definition": r[1],
            "refresh_type": r[2],
            "is_active": bool(r[3]) if r[3] is not None else None,
            "inactive_reason": r[4],
            "task_name": r[5],
            "last_refresh_state": r[6],
            "last_refresh_error": r[7],
            "last_refresh_start_time": r[8],
            "last_refresh_finished_time": r[9],
            "last_refresh_duration": float(r[10]) if r[10] is not None else None,
            "table_rows": r[11],
            "query_rewrite_status": r[12],
            "creator": r[13],
        }

    async def get_function_detail(self, database: str, fn: str) -> dict | None:
        """Function detail via SHOW FULL FUNCTIONS."""
        database = check_identifier(database, field="database")
        try:
            result = await _admin().execute(
                f"SHOW FULL FUNCTIONS FROM `{database}`"
            )
            for row in result["rows"]:
                sig = row[0] if row[0] else ""
                name = sig.split("(")[0] if sig else ""
                if name == fn:
                    return {
                        "name": name,
                        "database": database,
                        "signature": sig,
                        "return_type": row[1],
                        "function_type": row[2],
                        "properties": row[4] if len(row) > 4 else None,
                        "create_ddl": (
                            f"CREATE FUNCTION {database}.{sig}\n"
                            f"RETURNS {row[1]}\n"
                            f"AS {row[4] if len(row) > 4 else ''}"
                        ),
                    }
        except Exception:
            pass
        return None

    async def get_pipe_detail(self, database: str, pipe: str, *, user: dict) -> dict | None:
        """One LakeSpace pipe of the caller's active role, with its definition."""
        from app.modules.pipes.views import explorer_pipes

        return next(
            (item for item in await explorer_pipes(user, database) if item["name"] == pipe), None
        )


explorer_repo = ExplorerRepository()


def _json(value: Any) -> dict:
    if isinstance(value, dict):
        return value
    if not value:
        return {}
    try:
        parsed = json.loads(str(value))
    except (TypeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _int(value: Any) -> int | None:
    try:
        return int(str(value))
    except (TypeError, ValueError):
        return None


def _partition_key(value: Any) -> tuple[int, str]:
    number = _int(value)
    return (number if number is not None else 1 << 30, str(value))
