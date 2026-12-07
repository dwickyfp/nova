from __future__ import annotations

import inspect
import json
import logging
import re
import time
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import replace
from typing import Any

import asyncmy  # type: ignore[import-untyped]

from app.common.ml_intercept import (
    MLForecastCall,
    MLPredictCall,
    detect_ml_forecast,
    rewrite_ml_predict_projection,
)
from app.common.sql_guard import CredentialsRedactionError
from app.core.exceptions import ForbiddenSQLError, StarRocksError
from app.core.security import session_can_connect
from app.modules.query.dialect.force_password_change import parse_force_password_change
from app.modules.query.dialect.ml_model import parse_create_ml_model
from app.modules.query.dialect.parser import CommandType, ParsedSQL
from app.modules.query.repository import QueryResult
from app.modules.query.sql_pipeline import prepare_stage_sql, redact_for_output
from app.modules.task_orchestration.ddl import TaskDDLError, parse_create_task
from app.modules.task_orchestration.lowering import TaskLoweringError, persist_lowered_task
from app.sql_frontend.context import ExecutionContext
from app.sql_frontend.engine import current_engine
from app.sql_frontend.errors import CapabilityUnsupportedError, SemanticError
from app.sql_frontend.execution.executor import ActionHandler, SQLExecutor
from app.sql_frontend.execution.stages import StageRuntime
from app.sql_frontend.parser import ParsedStatement
from app.sql_frontend.planning.execution import (
    CatalogPayload,
    DropTaskPayload,
    EngineSqlPlan,
    ExecuteTaskPayload,
    ForecastPayload,
    LakeSpaceActionPlan,
    MaterializePayload,
    ModelPayload,
    PasswordPolicyPayload,
    PredictionPayload,
    SecurityPayload,
    TaskPayload,
    TaskStatementPayload,
)
from app.sql_frontend.runtime_sql import lower_private_sql
from app.sql_frontend.stages import planned_stages
from app.storage.secrets import SecretResolutionError

logger = logging.getLogger(__name__)

#: The note under a successful CREATE TASK. Saving a task runs nothing.
TASK_SAVED_NOTE = (
    "Task saved. It has not run yet: run it with EXECUTE TASK, or it runs when its "
    "schedule or trigger starts it."
)


def _redact_error_message(message: str) -> str:
    try:
        return redact_for_output(message)
    except CredentialsRedactionError:
        return "[redacted: unredactable error message]"


def _table_rows(table) -> list[list[Any]]:
    """Convert an Arrow result table into response rows, a batch at a time."""
    rows: list[list[Any]] = []
    for batch in table.to_batches(max_chunksize=4096):
        values = [column.to_pylist() for column in batch.columns]
        rows.extend([list(row) for row in zip(*values, strict=True)])
    return rows


def _stage_location_map(parsed, configs_by_ref) -> list[tuple[str, str]]:
    """Physical stage roots (``s3://bucket/prefix``) and their ``@stage`` names.

    Longest roots first, so a stage nested under another's prefix maps to its
    own name. Endpoints map to a placeholder: they are deployment detail.
    """
    mapping: dict[str, str] = {}
    for ref in parsed.stage_refs:
        config = configs_by_ref.get(ref.start)
        if config is None:
            continue
        for scheme in ("s3", "s3a"):
            root = f"{scheme}://{config.bucket}/{config.base_prefix.strip('/')}".rstrip("/")
            mapping[root] = "@" + ref.stage_name
        if config.endpoint:
            from app.core.config import to_docker_endpoint

            for endpoint in {config.endpoint, to_docker_endpoint(config.endpoint)}:
                mapping[endpoint.rstrip("/")] = "<storage endpoint>"
    return sorted(mapping.items(), key=lambda item: -len(item[0]))


def _logical_location(text: str, location_map: list[tuple[str, str]]) -> str:
    for physical, logical in location_map:
        text = text.replace(physical, logical)
    return text


def _logical_row(row: list, location_map: list[tuple[str, str]]) -> list:
    return [
        _logical_location(value, location_map) if isinstance(value, str) else value
        for value in row
    ]


#: An ANSI terminal escape sequence (colour/style). The engine colours its
#: query-profile text for a terminal; a result grid shows the codes as noise.
_ANSI_ESCAPE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


def _prints_terminal_profile(statement: Any) -> bool:
    """Whether the engine returns this statement's result as coloured profile text.

    ``EXPLAIN ANALYZE`` (and the other ``EXPLAIN``/``DESC`` forms, harmlessly)
    and ``ANALYZE PROFILE``, from the central parser's tree.
    """
    from app.sql_frontend.antlr_utils import walk_nodes

    tree = getattr(getattr(statement, "parsed", None), "statement_context", None)
    if tree is None:
        return False
    names = {type(node).__name__ for node in walk_nodes(tree)}
    return bool(names & {"ExplainDescContext", "AnalyzeProfileStatementContext"})


#: Statements whose rows name job or repository storage paths (``SHOW EXPORT``,
#: ``SHOW LOAD``, backup repositories and jobs).
_SHOWS_STORAGE_PATHS = frozenset(
    {
        "ShowExportStatementContext",
        "ShowLoadStatementContext",
        "ShowLoadWarningsStatementContext",
        "ShowRepositoriesStatementContext",
        "ShowBackupStatementContext",
        "ShowRestoreStatementContext",
        "ShowSnapshotStatementContext",
    }
)


def _shows_exports(statement: Any, database: str | None = None) -> bool:
    """Rows that name storage paths: shown as ``@stage`` paths the caller may read.

    The ``SHOW`` statements above, and queries of ``information_schema.loads``
    and ``load_tracking_logs`` (load jobs and their rejected rows, whose text
    can name file paths).
    """
    parsed = getattr(statement, "parsed", None)
    tree = getattr(parsed, "statement_context", None)
    if type(tree).__name__ in _SHOWS_STORAGE_PATHS:
        return True
    if (
        parsed is None
        or type(tree).__name__ != "QueryStatementContext"
        or "load" not in parsed.normalized_sql.lower()
    ):
        return False
    from app.sql_frontend.antlr_utils import walk_nodes

    for node in walk_nodes(tree):
        if type(node).__name__ == "QualifiedNameContext":
            parts = node.getText().replace("`", "").lower().split(".")
            if parts[-1] not in {"loads", "load_tracking_logs"}:
                continue
            if parts[-2:-1] == ["information_schema"] or (
                len(parts) == 1 and (database or "").lower() == "information_schema"
            ):
                return True
    return False


def _shows_routine_loads(statement: Any, database: str | None = None) -> bool:
    """Rows that describe routine-load jobs, whose text names brokers.

    ``SHOW [CREATE] ROUTINE LOAD [TASK]`` and queries of
    ``information_schema.routine_load_jobs``.
    """
    from app.sql_frontend.routine_load import SHOW_CONTEXTS

    parsed = getattr(statement, "parsed", None)
    tree = getattr(parsed, "statement_context", None)
    if type(tree).__name__ in SHOW_CONTEXTS:
        return True
    if (
        parsed is None
        or type(tree).__name__ != "QueryStatementContext"
        or "routine_load" not in parsed.normalized_sql.lower()
    ):
        return False
    from app.sql_frontend.antlr_utils import walk_nodes

    for node in walk_nodes(tree):
        if type(node).__name__ == "QualifiedNameContext":
            parts = node.getText().replace("`", "").lower().split(".")
            if parts[-1] != "routine_load_jobs":
                continue
            if parts[-2:-1] == ["information_schema"] or (
                len(parts) == 1 and (database or "").lower() == "information_schema"
            ):
                return True
    return False


class _RoutineLoadSink:
    """Shows routine-load rows with connection names instead of brokers."""

    def __init__(self, sink, brokers: list[tuple[str, str]]) -> None:
        self._sink = sink
        self._brokers = brokers

    async def begin(self, columns: list[str], column_types: tuple[str, ...]) -> None:
        await self._sink.begin(columns, column_types)

    async def rows(self, rows: list[list]) -> None:
        await self._sink.rows([_routine_load_row(row, self._brokers) for row in rows])


def _routine_load_row(row: list, brokers: list[tuple[str, str]]) -> list:
    from app.sql_frontend.routine_load import logical_routine_load_text

    return [
        logical_routine_load_text(value, brokers) if isinstance(value, str) else value
        for value in row
    ]


def _without_terminal_codes(row: list) -> list:
    return [_ANSI_ESCAPE.sub("", value) if isinstance(value, str) else value for value in row]


def _listing_row(
    row: list, location_map: list[tuple[str, str]], columns: list[str] | None
) -> list:
    """One ``LIST @stage`` row as the client sees it.

    Physical paths become ``@stage`` paths. Object storage keeps no time for a
    folder, so the engine reports the Unix epoch (or the listing time); a folder
    shows no modification time instead.
    """
    row = _logical_row(row, location_map)
    names = [str(name).upper() for name in columns or ()]
    if "IS_DIR" in names and "MODIFICATION_TIME" in names:
        is_dir, modified = names.index("IS_DIR"), names.index("MODIFICATION_TIME")
        if max(is_dir, modified) < len(row) and str(row[is_dir]).lower() in {"1", "true"}:
            row[modified] = None
    return row


class _LogicalLocationSink:
    """Rewrites physical stage paths in ``LIST @stage`` rows as they stream."""

    def __init__(self, sink, location_map: list[tuple[str, str]]) -> None:
        self._sink = sink
        self._map = location_map
        self._columns: list[str] | None = None

    async def begin(self, columns: list[str], column_types: tuple[str, ...]) -> None:
        self._columns = list(columns)
        await self._sink.begin(columns, column_types)

    async def rows(self, rows: list[list]) -> None:
        await self._sink.rows([_listing_row(row, self._map, self._columns) for row in rows])


class _StoragePathSink:
    """Shows job and repository storage paths as ``@stage`` paths as rows stream."""

    def __init__(self, sink, export_map: list[tuple[str, str]]) -> None:
        self._sink = sink
        self._map = export_map

    async def begin(self, columns: list[str], column_types: tuple[str, ...]) -> None:
        await self._sink.begin(columns, column_types)

    async def rows(self, rows: list[list]) -> None:
        from app.sql_frontend.unload import logical_export_text

        await self._sink.rows([
            [logical_export_text(v, self._map) if isinstance(v, str) else v for v in row]
            for row in rows
        ])


class FeatureAdapters:
    def __init__(
        self,
        host: Any,
        *,
        audit: Callable[..., Awaitable[Any]],
        decrypt: Callable[[str], str],
        task_repository: Any,
        set_flag: Callable[..., Awaitable[Any]],
        check_stage_access: Callable[..., Awaitable[Any]],
        get_storage_connection: Callable[..., Any],
        resolve_storage_credentials: Callable[..., tuple[str, str]],
    ) -> None:
        self._host = host
        self._repo = host._repo
        self._audit_sink = audit
        self._decrypt = decrypt
        self._task_repository = task_repository
        self._set_flag = set_flag
        self._check_stage_access = check_stage_access
        self._storage_connection = get_storage_connection
        self._resolve_credentials = resolve_storage_credentials

    async def _audit(self, **kwargs: Any) -> Any:
        for key in ("sql_text", "rewritten_sql", "error_message"):
            if kwargs.get(key):
                kwargs[key] = _redact_error_message(str(kwargs[key]))
        return await self._audit_sink(**kwargs)

    def executor(self) -> SQLExecutor:
        from app.sql_frontend.planning.execution import StreamPayload

        executor = SQLExecutor(
            self.execute_engine,
            transactions=current_engine().transaction_runner(
                self._transaction_connection, self._transaction_audit
            ),
        )
        handlers: dict[type, Callable[..., Awaitable[QueryResult]]] = {
            TaskPayload: self._execute_create_task,
            ExecuteTaskPayload: self._execute_execute_task,
            ModelPayload: self._execute_create_ml_model,
            PredictionPayload: self._execute_ml_predict,
            ForecastPayload: self._execute_ml_forecast,
            PasswordPolicyPayload: self._execute_force_password_change,
        }
        for action, method in handlers.items():
            executor.register(action, self._handler(method))
        executor.register(MaterializePayload, self.materialize)
        executor.register(SecurityPayload, self.security)
        executor.register(StreamPayload, self.stream_statement)
        executor.register(CatalogPayload, self.catalog)
        executor.register(DropTaskPayload, self.drop_task)
        executor.register(TaskStatementPayload, self.task_statement)
        from app.sql_frontend.pipes import PipePayload

        executor.register(PipePayload, self.pipe_statement)
        return executor

    async def pipe_statement(self, plan: LakeSpaceActionPlan, context: ExecutionContext):
        """CREATE/ALTER/DROP PIPE, SHOW PIPES and DESC PIPE through the pipes service."""
        from app.modules.pipes.gateway import on_gateway
        from app.modules.pipes.sql import handle

        if on_gateway():
            raise CapabilityUnsupportedError(
                "On LakeSpace a pipe is the gateway's (CREATE PIPE ... AS COPY INTO); "
                "this worksheet statement is the StarRocks pipe form. Manage pipes "
                "from Pipes"
            )

        return await handle(self, plan, context)

    async def catalog(self, plan: LakeSpaceActionPlan, context: ExecutionContext) -> QueryResult:
        """Run a LakeSpace Catalog DDL statement through the catalog services.

        The services authorize (security-admin role), audit, and resolve any
        connection credential only after that check; this adapter only maps the
        typed payload and shapes the result.
        """
        from app.modules.access_control.security_context import require_security_context
        from app.modules.catalog.connections import CatalogConnectionError, connection_service

        if not isinstance(plan.payload, CatalogPayload):
            raise SemanticError("Catalog action requires a typed catalog payload")
        payload = plan.payload
        parsed = context.statements[payload.source_key].parsed
        start = time.monotonic()
        user = {
            "username": context.username,
            "encrypted_password": context.encrypted_password,
            "connection": context.connection,
            "session_id": context.session_id,
            "active_role": context.role,
            "security_context_version": context.security_context_version,
            "security": require_security_context(
                principal=context.username,
                active_role=context.role,
                database=context.database,
                session_id=context.session_id,
                security_context_version=context.security_context_version,
            ),
        }
        columns: list[str] = ["Result"]
        rows: list[list[Any]] = []
        try:
            operation = payload.operation
            if operation == "create_connection":
                await connection_service.create(
                    name=payload.name,
                    connector_type=payload.connector_type or "",
                    endpoint=payload.endpoint or "",
                    secret_ref=payload.secret_ref,
                    comment=payload.comment,
                    user=user,
                    if_not_exists=payload.if_not_exists,
                )
                rows = [[f"Connection {payload.name} created"]]
            elif operation == "drop_connection":
                dropped = await connection_service.drop(
                    payload.name, user, if_exists=payload.if_exists
                )
                rows = [[f"Connection {payload.name} " + ("dropped" if dropped else "not found")]]
            elif operation in {"show_connections", "describe_connection"}:
                if operation == "show_connections":
                    found = await connection_service.list_connections(user)
                else:
                    one = await connection_service.describe(payload.name, user)
                    if one is None:
                        raise CatalogConnectionError(
                            f"Connection '{payload.name}' does not exist"
                        )
                    found = [one]
                columns = [
                    "Name", "Type", "Credentials", "Catalogs", "Owner", "Comment", "Created",
                ]
                rows = [
                    [
                        item.name,
                        item.connector_type,
                        item.credential_source if item.has_credentials else "missing",
                        ", ".join(item.catalogs),
                        item.owner,
                        item.comment,
                        str(item.created_at) if item.created_at else None,
                    ]
                    for item in found
                ]
            elif operation == "create_foreign_catalog":
                await connection_service.create_foreign_catalog(
                    name=payload.name,
                    connection=payload.connection or "",
                    comment=payload.comment,
                    properties=dict(payload.properties),
                    user=user,
                    if_not_exists=payload.if_not_exists,
                )
                rows = [[f"Catalog {payload.name} created"]]
            elif operation == "refresh_catalog":
                runs = await connection_service.refresh_catalog(
                    payload.name, user, schema=payload.schema, relation=payload.relation
                )
                columns = ["Catalog", "Status", "Databases", "Relations", "Error"]
                rows = [
                    [
                        run.catalog_name,
                        run.status,
                        run.counts.get("databases"),
                        run.counts.get("relations"),
                        run.error,
                    ]
                    for run in runs
                ]
            else:
                raise SemanticError("Unsupported catalog operation")
        except Exception as exc:
            from app.modules.catalog.errors import CatalogError

            # The services audited the refusal or failure with its context.
            message = _redact_error_message(str(exc))
            return QueryResult(
                error=message,
                # A connection or catalog request LakeSpace refused (unknown name,
                # invalid endpoint, not permitted) versus a failure while running.
                error_code="catalog_error" if isinstance(exc, CatalogError) else "execution_error",
                elapsed_ms=round((time.monotonic() - start) * 1000, 2),
                original_sql=parsed.original_sql,
                executed_sql=parsed.normalized_sql,
            )
        return QueryResult(
            columns=columns,
            rows=rows,
            row_count=len(rows),
            elapsed_ms=round((time.monotonic() - start) * 1000, 2),
            original_sql=parsed.original_sql,
            executed_sql=parsed.normalized_sql,
        )

    async def stream_statement(self, plan: LakeSpaceActionPlan, context: ExecutionContext):
        """CREATE / DROP / DESCRIBE / SHOW STREAM(S) through the Streams service."""
        from app.modules.streams.schemas import StreamError, StreamMode
        from app.modules.streams.service import StreamCaller, stream_service
        from app.modules.streams.sql import stream_sql
        from app.sql_frontend.planning.execution import StreamPayload

        payload = plan.payload
        if not isinstance(payload, StreamPayload):
            raise SemanticError("Stream statement must have a stream payload")
        source = context.statements[payload.source_key].parsed

        async def engine(sql: str) -> str | None:
            # A privilege proof on the caller's own session; never through LakeSpace SQL.
            return (await stream_sql.as_caller(self, context, sql, 1)).error

        caller = StreamCaller(context.username, context.role,
                              int(context.security_context_version or 1), engine)
        start = time.monotonic()
        try:
            columns: list[str]
            rows: list[list[Any]]
            name = payload.name
            if payload.operation != "list" and name is None:
                raise StreamError("STREAM_NOT_FOUND", "A stream name is required")
            if payload.operation == "create":
                if name is None or payload.source is None:
                    raise StreamError("STREAM_NOT_FOUND", "A stream and its source are required")
                mode = StreamMode.APPEND_ONLY if payload.append_only else StreamMode.STANDARD
                record = await stream_service.create(
                    name, payload.source, mode, caller,
                    if_not_exists=payload.if_not_exists,
                    or_replace=payload.or_replace,
                    show_initial_rows=payload.show_initial_rows,
                )
                stream_sql.forget()
                columns = ["stream", "source", "mode", "owner_role"]
                rows = [[f"{record.name.database}.{record.name.name}",
                         f"{record.source.database}.{record.source.name}", str(mode),
                         record.owner_role]]
            elif payload.operation == "drop" and name is not None:
                dropped = await stream_service.drop(name, caller,
                                                    if_exists=payload.if_exists)
                stream_sql.forget()
                columns, rows = ["stream", "dropped"], [[
                    f"{name.database}.{name.name}", dropped is not None,
                ]]
            elif payload.operation == "list":
                items = await stream_service.list_streams(payload.database, caller)
                columns = [
                    "name", "database", "source", "mode", "status", "owner_role", "created_at",
                ]
                rows = [[item[key] for key in columns] for item in items]
            elif payload.operation == "backlog" and name is not None:
                info = await stream_service.backlog(name, caller)
                columns, rows = list(info), [list(info.values())]
            elif name is not None:
                info = await stream_service.status(name, caller)
                columns, rows = list(info), [list(info.values())]
        except StreamError as exc:
            await self._audit(
                event_type="query", user_name=context.username, action="stream",
                object_type="stream", object_name=str(payload.name or payload.database),
                status="ERROR", sql_text=source.original_sql, error_message=str(exc),
                active_role=context.role, session_id=context.session_id,
                database_name=context.database, schema_name=context.schema,
            )
            return QueryResult(error=str(exc), error_code=exc.code,
                               original_sql=source.original_sql, executed_sql=source.original_sql)
        if payload.operation in {"create", "drop"}:
            await self._audit(
                event_type="query", user_name=context.username, action="stream",
                object_type="stream", object_name=str(payload.name), status="SUCCESS",
                sql_text=source.original_sql, active_role=context.role,
                session_id=context.session_id, database_name=context.database,
                schema_name=context.schema,
            )
        return QueryResult(
            columns=columns, rows=rows, row_count=len(rows),
            elapsed_ms=round((time.monotonic() - start) * 1000, 2),
            original_sql=source.original_sql, executed_sql=source.original_sql,
        )

    @asynccontextmanager
    async def _transaction_connection(self, context):
        if not session_can_connect(context.encrypted_password):
            raise SemanticError("Dedicated authenticated transaction connection is unavailable")
        async with current_engine().connect_as_caller(
            context.username, self._decrypt(context.encrypted_password)
        ) as session:
            yield session

    async def _transaction_audit(self, context, outcome, completed, failed):
        await self._audit(
            event_type="query",
            user_name=context.username,
            action="transaction_" + outcome,
            object_type="sql",
            object_name=context.database or "workspace",
            status="SUCCESS" if outcome == "committed" else "ERROR",
            error_message=json.dumps(
                {"outcome": outcome, "completed_steps": completed, "failed_step": failed}
            ),
            active_role=context.role,
            session_id=context.session_id,
            file_id=context.file_id,
            database_name=context.database,
            schema_name=context.schema,
        )

    def stage_schema_provider(self, context):
        async def schema(reference):
            from app.sql_frontend.binding.models import BoundOutputColumn, BoundRelation
            from app.sql_frontend.binding.types import parse_sql_type
            from app.sql_frontend.errors import BindingError

            if not context.capabilities or not context.capabilities.describe_files:
                raise BindingError("The columns of these stage files cannot be read")
            source = "SELECT * FROM " + reference.full_match
            from dataclasses import replace as replace_ref

            ref = replace_ref(reference, start=len("SELECT * FROM "), end=len(source))
            parsed = ParsedSQL(
                command_type=CommandType.STAGE_QUERY,
                original_sql=source,
                stage_refs=[ref],
                base_sql=source,
                errors=[],
            )
            parsed, configs = await self._host._resolve_stage_refs(
                parsed,
                database=context.database,
                schema=context.schema,
                username=context.username,
                role=context.role,
                connection=context.connection,
                password="" if context.connection else self._decrypt(context.encrypted_password),
            )
            params, columns = await self._host._detect_csv_params(
                parsed, {parsed.stage_refs[0].stage_name: configs[ref.start]}
            )
            prepared = await prepare_stage_sql(
                source,
                parsed=parsed,
                stage_configs_by_ref=configs,
                csv_params_by_ref={ref.start: params},
                csv_columns=columns,
            )
            # Credentials exist only in this execution helper, never the binder.
            sql = "DESC " + prepared.engine_sql[len("SELECT * FROM ") :]
            try:
                result = await self._repo.execute_as_user(
                    sql=sql,
                    username=context.username,
                    password=""
                    if context.connection
                    else self._decrypt(context.encrypted_password),
                    database=context.database,
                    role=context.role,
                    connected=context.connection,
                )
                if result.error:
                    raise BindingError("Stage metadata is unavailable")
                return BoundRelation(
                    tuple(
                        BoundOutputColumn(
                            columns[index] if columns and index < len(columns) else str(row[0]),
                            parse_sql_type(str(row[1])),
                            str(row[2]).upper() == "YES" if len(row) > 2 else None,
                        )
                        for index, row in enumerate(result.rows)
                    )
                )
            except Exception:
                raise BindingError("Stage metadata is unavailable or not accessible") from None
            finally:
                await self._host._audit_secret_resolutions(username=context.username)

        return schema

    def _handler(self, method: Callable[..., Awaitable[QueryResult]]) -> ActionHandler:
        parameters = inspect.signature(method).parameters

        async def handle(plan: LakeSpaceActionPlan, context: ExecutionContext) -> QueryResult:
            if hasattr(plan.payload, "definition") and plan.payload.definition is None:
                raise SemanticError("Action payload requires a validated definition")
            statement = context.statements[plan.payload.source_key]
            parsed = statement.parsed
            kwargs = vars_context(context)
            kwargs.update(
                sql=parsed.original_sql,
                normalized_sql=parsed.normalized_sql,
                validated_frontend=getattr(plan.payload, "definition", plan.payload),
                match=None,
                call=getattr(plan.payload, "definition", None),
            )
            return await method(
                **{key: value for key, value in kwargs.items() if key in parameters}
            )

        return handle

    async def execute_engine(self, plan: EngineSqlPlan, context: ExecutionContext) -> QueryResult:
        """Run a native statement, after LakeSpace Streams had its say.

        A statement that reads a Stream, calls ``SYSTEM$STREAM_HAS_DATA``, or
        writes a table that has Streams is handled by ``app.modules.streams.sql``
        (which calls back into ``execute_engine_sql`` with the rewritten SQL).
        Everything else runs exactly as before.
        """
        from app.modules.streams.sql import stream_sql

        supplied = context.parameters.specs if context.parameters is not None else ()
        if plan.parameter_specs != supplied:
            raise SemanticError("Execution parameters do not match the query plan")
        handled = await stream_sql.intercept(self, plan, context)
        if handled is not None:
            return handled
        from app.modules.pipes.gateway import on_gateway
        from app.modules.pipes.sql import intercept as pipe_views

        # information_schema.pipes / pipe_files are the app's StarRocks pipes, not
        # the engine's. On LakeSpace the gateway's pipes are the only pipes.
        if not on_gateway():
            handled = await pipe_views(self, plan, context)
            if handled is not None:
                return handled
        return await self.execute_engine_sql(plan, context)

    async def execute_engine_sql(
        self,
        plan: EngineSqlPlan,
        context: ExecutionContext,
        *,
        sql_override: str | None = None,
    ) -> QueryResult:
        """Execute ``plan`` on the engine as the caller.

        ``sql_override`` is a statement LakeSpace rewrote (a Stream relation inlined
        as typed rows). It is executed as given; the audit records the
        caller's statement, not the inlined rows.
        """
        statement = context.statements[plan.source_key]
        source = statement.parsed
        sql = source.original_sql
        normalized_sql = (
            source.normalized_sql
            if not plan.private_bindings
            and plan.engine_sql == redact_for_output(source.normalized_sql)
            else plan.engine_sql
        )
        parsed = planned_stages(plan)
        if parsed.stage_refs and not plan.stage_aware:
            raise ValueError("Stage references require a stage lowering rule")
        if not context.allow_stage_export and any(
            binding.access == "write" for binding in plan.stage_bindings
        ):
            # The guard refuses these first; this keeps a read-only caller
            # from writing files even if a statement reached the planner.
            raise ForbiddenSQLError("Writing to a stage is not allowed here.")
        from app.sql_frontend.backup_restore import require_backup_admin

        # Repositories keep a stage credential in the engine: administrators
        # only, checked before any stage is resolved.
        require_backup_admin(statement, context.role)
        if sql_override is not None:
            if context.parameters is not None:
                raise SemanticError("Bound queries do not support stream relation expansion")
            if parsed.stage_refs:
                raise ValueError("A statement cannot read a stream and a stage together")
            return await self._run_on_engine(
                plan, context, sql=sql, executed_sql=sql_override,
                audit_sql=redact_for_output(normalized_sql), warnings=[], location_map=[],
                parsed=parsed,
            )
        username, encrypted_password = context.username, context.encrypted_password
        database, schema, role = context.database, context.schema, context.role
        connection = context.connection
        session_id, file_id = context.session_id, context.file_id
        executed_sql = normalized_sql
        warnings = []
        location_map: list[tuple[str, str]] = []

        # 3. Translate @stage → FILES() and inject credentials, through the
        # shared pipeline so this path and ml_engine's cannot drift apart.
        if parsed.stage_refs:
            try:
                # Load stage configs from NOVA_SYSTEM. This is where a
                # connection's secret reference is resolved, so it belongs
                # inside the same try as preparation: a broken reference must be
                # reported as a query error, not escape as a 500.
                parsed, stage_configs_by_ref = await self._host._resolve_stage_refs(
                    parsed,
                    database=database,
                    schema=schema,
                    username=username,
                    password="" if connection is not None else self._decrypt(encrypted_password),
                    role=role,
                    connection=connection,
                )

                # 3b. CSV auto-detect: read file header to detect delimiter &
                # columns. I/O, so it happens here and its result is passed into
                # the pure preparation step.
                csv_params_by_ref = {}
                csv_columns_by_ref = {}
                for index, ref in enumerate(parsed.stage_refs):
                    if ref.access == "write" or ref.unload is not None or (
                        parsed.command_type == CommandType.STAGE_EXPORT and index == 0
                    ):
                        continue
                    if parsed.command_type == CommandType.STAGE_BROWSE:
                        continue
                    params, columns = await self._host._detect_csv_params(
                        replace(parsed, stage_refs=[ref]),
                        {ref.stage_name: stage_configs_by_ref[ref.start]},
                    )
                    if params:
                        csv_params_by_ref[ref.start] = params
                    if columns:
                        csv_columns_by_ref[ref.start] = columns

                prepared = await prepare_stage_sql(
                    normalized_sql,
                    parsed=parsed,
                    stage_configs_by_ref=stage_configs_by_ref,
                    csv_params_by_ref=csv_params_by_ref,
                    csv_columns_by_ref=csv_columns_by_ref,
                )
                location_map = _stage_location_map(parsed, stage_configs_by_ref)
            except (ValueError, SecretResolutionError) as e:
                # The statement never reached the engine: no result object is
                # built by the repository, so this is the only place the failure
                # can be recorded. ``error`` (not ``warnings``) is what the
                # router reads for ``success``.
                #
                # "The only place the failure can be recorded" is why the audit
                # row is written here too: the engine is never called, so the
                # catch-all around the repository below cannot see this. A
                # rejected ``@stage`` reference is a refused attempt like any
                # other and belongs in the log for the same reason.
                #
                # ``SecretResolutionError`` is caught here rather than allowed
                # to reach the catch-all so the failure is *audited* and
                # reported as a query error, not a 500. Its message is already
                # value-free (provider + reference only), and any credential
                # that did resolve is redacted below before it leaves.
                await self._host._audit_secret_resolutions(username=username)
                await self._host._audit_engine_result(
                    status="ERROR",
                    sql=sql,
                    username=username,
                    role=role,
                    database=database,
                    schema=schema,
                    session_id=session_id,
                    file_id=file_id,
                    error_message=str(e),
                )
                return QueryResult(
                    original_sql=sql,
                    # The statement as written: the template holds private slots.
                    executed_sql=redact_for_output(source.normalized_sql),
                    warnings=[f"❌ {e}"],
                    error=str(e),
                    error_code=getattr(e, "code", None),
                )

            executed_sql = prepared.engine_sql
            warnings = prepared.warnings
            await self._host._audit_secret_resolutions(username=username)
        else:
            prepared = await prepare_stage_sql(normalized_sql, parsed=parsed)
            executed_sql = prepared.engine_sql
            warnings = prepared.warnings

        executed_sql = lower_private_sql(plan, executed_sql, source.normalized_sql)
        return await self._run_on_engine(
            plan, context, sql=sql, executed_sql=executed_sql,
            audit_sql=redact_for_output(executed_sql), warnings=warnings,
            location_map=location_map, parsed=parsed,
        )

    async def _run_on_engine(
        self,
        plan: EngineSqlPlan,
        context: ExecutionContext,
        *,
        sql: str,
        executed_sql: str,
        audit_sql: str,
        warnings: list,
        location_map: list[tuple[str, str]],
        parsed: Any,
    ) -> QueryResult:
        username, encrypted_password = context.username, context.encrypted_password
        database, schema, role = context.database, context.schema, context.role
        max_rows, connection = context.max_rows, context.connection
        session_id, file_id = context.session_id, context.file_id

        # 5. Execute
        #
        # ``connection`` is an already-authenticated engine session supplied by
        # the MySQL proxy, which relays StarRocks' own challenge and therefore
        # never holds a password (see ``app/proxy/auth.py``). Only the
        # connection-opening path needs the plaintext, so the decrypt is skipped
        # when one was injected — otherwise an empty ``encrypted_password``
        # would raise ``InvalidToken`` before the statement ever ran.
        password = "" if connection is not None else self._decrypt(encrypted_password)

        # The statement sent to the engine carries real storage credentials —
        # that is unavoidable, FILES() needs them. Everything derived from it
        # that leaves the process (audit row, API response) must carry the
        # redacted form instead: NOVA_SYSTEM and API JSON are on the
        # never-store-credentials list in AGENTS.md.
        #
        # Redacted up front rather than read back off the result: the ERROR
        # branch below needs it too, and the engine call may never return.
        # ``QueryResult`` redacts ``executed_sql`` as well, so the value the
        # repository hands back is independently safe.
        # Audit rows, like responses, name stages rather than buckets.
        redacted_sql = _logical_location(audit_sql, location_map) if location_map else audit_sql
        statement = context.statements.get(plan.source_key)
        if statement is not None:
            # A user variable's value is session data: audit records ``SET @v = ?``.
            from app.sql_frontend.session import redact_user_variable_values

            hidden = redact_user_variable_values(statement)
            if hidden is not None:
                redacted_sql = redact_for_output(hidden)
        browse = bool(location_map) and parsed.command_type == CommandType.STAGE_BROWSE
        row_sink = context.row_sink
        if browse and row_sink is not None:
            row_sink = _LogicalLocationSink(row_sink, location_map)
        shows_paths = _shows_exports(context.statements.get(plan.source_key), database)
        if shows_paths and row_sink is not None:
            from app.sql_frontend.unload import export_location_map

            row_sink = _StoragePathSink(row_sink, await export_location_map(username, role))
        brokers: list[tuple[str, str]] | None = None
        if _shows_routine_loads(context.statements.get(plan.source_key), database):
            from app.sql_frontend.routine_load import broker_connection_map

            brokers = await broker_connection_map(username, role)
            if row_sink is not None:
                row_sink = _RoutineLoadSink(row_sink, brokers)
        try:
            result = await self._repo.execute_as_user(
                sql=executed_sql,
                username=username,
                password=password,
                database=database,
                role=role,
                max_rows=max_rows,
                connected=connection,
                **({"session_prepared": True} if context.engine_session_prepared else {}),
                **({"row_sink": row_sink} if row_sink is not None else {}),
                **({"parameters": context.parameters} if context.parameters is not None else {}),
            )

            if browse:
                result.rows = [
                    _listing_row(row, location_map, result.columns) for row in result.rows
                ]
            if location_map and result.rows and parsed.command_type == CommandType.STAGE_UNLOAD:
                # ``EXPORT ... WITH SYNC MODE`` answers with the job row, whose
                # path is the physical location: the client sees the stage.
                result.rows = [_logical_row(row, location_map) for row in result.rows]
            if result.rows and _prints_terminal_profile(context.statements.get(plan.source_key)):
                result.rows = [_without_terminal_codes(row) for row in result.rows]
            if result.rows and shows_paths:
                from app.sql_frontend.unload import export_location_map, logical_export_text

                export_map = await export_location_map(username, role)
                result.rows = [
                    [
                        logical_export_text(value, export_map)
                        if isinstance(value, str) else value
                        for value in row
                    ]
                    for row in result.rows
                ]
            if result.rows and brokers is not None:
                result.rows = [_routine_load_row(row, brokers) for row in result.rows]
            if location_map and result.error:
                result.error = _logical_location(result.error, location_map)
            result.original_sql = redact_for_output(sql)
            # The client knows stages, not buckets or storage endpoints.
            result.executed_sql = (
                _logical_location(redacted_sql, location_map) if location_map else redacted_sql
            )
            result.warnings = warnings

            await self._audit(
                event_type="query",
                user_name=username,
                action="execute",
                object_type="sql",
                object_name=(database or "") if database else "workspace",
                status="ERROR"
                if result.error
                else ("EXECUTED" if context.transaction_active else "SUCCESS"),
                sql_text=redacted_sql,
                rewritten_sql=redacted_sql,
                duration_ms=int(result.elapsed_ms),
                rows_affected=result.affected_rows or result.row_count,
                session_id=session_id,
                file_id=file_id,
                database_name=database,
                schema_name=schema,
                active_role=role,
            )
            return result
        except Exception as exc:
            denial = exc if isinstance(exc, StarRocksError) and exc.access_denied else None
            await self._audit(
                event_type="query",
                user_name=username,
                action="execute",
                object_type="sql",
                object_name=(database or "") if database else "workspace",
                status="ERROR",
                **({"decision": "DENY", "deny_reason": denial.deny_reason} if denial else {}),
                sql_text=redacted_sql,
                rewritten_sql=redacted_sql,
                error_message=_redact_error_message(str(exc)),
                session_id=session_id,
                file_id=file_id,
                database_name=database,
                schema_name=schema,
                active_role=role,
            )
            if location_map and isinstance(exc, StarRocksError):
                # Storage errors name the physical bucket path; the client knows
                # the stage, not the bucket.
                raise StarRocksError(
                    _logical_location(str(exc), location_map),
                    engine_code=exc.engine_code,
                ) from exc
            raise

    async def _execute_create_ml_model(
        self,
        *,
        sql: str,
        normalized_sql: str,
        username: str,
        encrypted_password: str,
        database: str | None,
        role: str | None,
        session_id: str | None,
        file_id: str | None,
        schema: str | None,
        tenant: str = "default",
        parsed_frontend=None,
        validated_frontend=None,
        connection: asyncmy.Connection | None = None,
        security_context_version: int = 1,
    ) -> QueryResult:
        """Execute LakeSpace CREATE ML_MODEL DDL through the ML engine."""
        start = time.monotonic()
        try:
            if connection is not None and not encrypted_password:
                raise CapabilityUnsupportedError(
                    "CREATE ML_MODEL requires an API session for training. "
                    "Use bounded ML_PREDICT on a relayed MySQL connection."
                )
            statement = validated_frontend or parse_create_ml_model(
                normalized_sql, tokens=parsed_frontend.visible_tokens if parsed_frontend else None
            )
            password = self._decrypt(encrypted_password)

            from app.modules.ml_engine.service import ml_engine_service

            result = await ml_engine_service.train_model(
                **tenant_arguments(tenant),
                model_name=statement.model_name,
                model_type=statement.model_type,
                algorithm=statement.algorithm,
                training_sql=statement.training_sql,
                target_column=statement.target_column,
                feature_columns=statement.feature_columns,
                hyperparameters=statement.hyperparameters,
                test_size=statement.test_size,
                database_name=database,
                created_by=username,
                username=username,
                password=password,
                role=role,
                security_context_version=security_context_version,
                timestamp_column=statement.timestamp_column,
                series_column=statement.series_column,
                horizon=statement.horizon,
                frequency=statement.frequency,
                mode=statement.mode,
                session_id=session_id,
                schema_name=schema,
            )
            elapsed_ms = round((time.monotonic() - start) * 1000, 2)
            columns = [
                "model_id",
                "model_name",
                "model_type",
                "algorithm",
                "version",
                "status",
                "training_rows",
                "feature_columns",
                "metrics",
            ]
            row = [
                result.get("model_id"),
                result.get("model_name"),
                result.get("model_type"),
                result.get("algorithm"),
                result.get("version"),
                result.get("status"),
                result.get("training_rows"),
                json.dumps(result.get("feature_columns", [])),
                json.dumps(result.get("metrics", {})),
            ]
            await self._audit(
                event_type="query",
                user_name=username,
                action="execute",
                object_type="ml_model",
                object_name=statement.model_name,
                status="SUCCESS",
                sql_text=sql,
                rewritten_sql=normalized_sql,
                duration_ms=int(elapsed_ms),
                rows_affected=result.get("training_rows"),
                session_id=session_id,
                file_id=file_id,
                database_name=database,
                schema_name=schema,
            )
            return QueryResult(
                columns=columns,
                rows=[row],
                row_count=1,
                affected_rows=int(result.get("training_rows") or 0),
                elapsed_ms=elapsed_ms,
                original_sql=sql,
                executed_sql=normalized_sql,
            )
        except Exception as exc:
            elapsed_ms = round((time.monotonic() - start) * 1000, 2)
            await self._audit(
                event_type="query",
                user_name=username,
                action="execute",
                object_type="ml_model",
                object_name=database or "workspace",
                status="ERROR",
                sql_text=sql,
                rewritten_sql=normalized_sql,
                error_message=str(exc),
                duration_ms=int(elapsed_ms),
                session_id=session_id,
                file_id=file_id,
                database_name=database,
                schema_name=schema,
            )
            raise

    async def _execute_ml_predict(
        self,
        *,
        sql: str,
        normalized_sql: str,
        match: MLPredictCall | None,
        username: str,
        encrypted_password: str,
        database: str | None,
        role: str | None,
        session_id: str | None,
        file_id: str | None,
        schema: str | None,
        connection: asyncmy.Connection | None,
        max_rows: int | None,
        tenant: str = "default",
        parsed_frontend=None,
        validated_frontend=None,
        security_context_version: int = 1,
    ) -> QueryResult:
        """Execute LakeSpace ``ML_PREDICT`` as one columnar, vectorized batch."""
        start = time.monotonic()
        alias = (
            validated_frontend.alias
            if validated_frontend is not None
            else match.group(1) if match is not None else ""
        )
        feature_sql = ""
        password = "" if connection is not None else self._decrypt(encrypted_password)
        from app.modules.ml_engine.service import ml_engine_service

        try:
            if validated_frontend is not None:
                rewrite = validated_frontend
            else:
                if match is None:
                    raise ValueError("ML_PREDICT requires a validated projection")
                rewrite = rewrite_ml_predict_projection(
                    normalized_sql,
                    match,
                    tree=parsed_frontend.parse_tree if parsed_frontend else None,
                )
            alias = rewrite.alias
            feature_sql = rewrite.feature_sql
            metadata, result_table = await ml_engine_service.batch_predict_projected(
                **tenant_arguments(tenant),
                model_alias=alias,
                prediction_sql=feature_sql,
                feature_source_columns=rewrite.feature_columns,
                prediction_index=rewrite.prediction_index,
                prediction_name=rewrite.prediction_name,
                database_name=database,
                username=username,
                password=password,
                role=role,
                connection=connection,
                max_rows=max_rows,
                security_context_version=security_context_version,
                **prediction_arguments(rewrite.predictions),
            )
            del metadata
            columns = result_table.column_names
            # Building up to ML_SQL_RESULT_MAX_ROWS Python rows is CPU work, so
            # it runs beside inference rather than on the event loop.
            rows = await ml_engine_service.runtime.executor.run(_table_rows, result_table)
            elapsed_ms = round((time.monotonic() - start) * 1000, 2)
            await self._audit(
                event_type="query",
                user_name=username,
                action="ml_predict_batch",
                object_type="ml_model",
                object_name=alias,
                status="SUCCESS",
                sql_text=sql,
                rewritten_sql=feature_sql,
                duration_ms=int(elapsed_ms),
                rows_affected=len(rows),
                session_id=session_id,
                file_id=file_id,
                database_name=database,
                schema_name=schema,
            )
            return QueryResult(
                columns=columns,
                rows=rows,
                row_count=len(rows),
                elapsed_ms=elapsed_ms,
                original_sql=sql,
                executed_sql=feature_sql,
                warnings=["Predictions were computed in batches"],
            )
        except Exception as exc:
            await self._audit(
                event_type="query",
                user_name=username,
                action="ml_predict_batch",
                object_type="ml_model",
                object_name=alias,
                status="ERROR",
                sql_text=sql,
                rewritten_sql=feature_sql,
                error_message=_redact_error_message(str(exc)),
                duration_ms=int((time.monotonic() - start) * 1000),
                session_id=session_id,
                file_id=file_id,
                database_name=database,
                schema_name=schema,
            )
            raise

    async def _execute_ml_forecast(
        self,
        *,
        sql: str,
        normalized_sql: str,
        call: MLForecastCall,
        username: str,
        database: str | None,
        session_id: str | None,
        file_id: str | None,
        schema: str | None,
        tenant: str = "default",
    ) -> QueryResult:
        """Execute persisted forecast SQL without pretending it is row inference."""
        start = time.monotonic()
        from app.modules.ml_engine.service import ml_engine_service

        object_name = call.model_alias or call.model_id or "forecast"
        try:
            if call.model_alias is not None:
                result = await ml_engine_service.forecast_alias(
                    call.model_alias,
                    call.horizon,
                    owner_name=username,
                    database_name=database,
                    level=call.confidence_level,
                    series=call.series,
                    **({"tenant": tenant} if tenant != "default" else {}),
                )
            else:
                assert call.model_id is not None and call.version is not None
                result = await ml_engine_service.forecast_version(
                    call.model_id,
                    call.version,
                    call.horizon,
                    owner_name=username,
                    database_name=database,
                    level=call.confidence_level,
                    series=call.series,
                    **({"tenant": tenant} if tenant != "default" else {}),
                )
            forecast = result["forecast"]
            columns = ["timestamp", "series", "prediction", "lower", "upper"]
            rows = [[row.get(column) for column in columns] for row in forecast]
            elapsed_ms = round((time.monotonic() - start) * 1000, 2)
            await self._audit(
                event_type="query",
                user_name=username,
                action="ml_forecast",
                object_type="ml_model",
                object_name=object_name,
                status="SUCCESS",
                sql_text=sql,
                rewritten_sql=normalized_sql,
                duration_ms=int(elapsed_ms),
                rows_affected=len(rows),
                session_id=session_id,
                file_id=file_id,
                database_name=database,
                schema_name=schema,
            )
            return QueryResult(
                columns=columns,
                rows=rows,
                row_count=len(rows),
                elapsed_ms=elapsed_ms,
                original_sql=sql,
                executed_sql=normalized_sql,
                warnings=["Forecast computed from the saved model"],
            )
        except Exception as exc:
            await self._audit(
                event_type="query",
                user_name=username,
                action="ml_forecast",
                object_type="ml_model",
                object_name=object_name,
                status="ERROR",
                sql_text=sql,
                rewritten_sql=normalized_sql,
                error_message=_redact_error_message(str(exc)),
                duration_ms=int((time.monotonic() - start) * 1000),
                session_id=session_id,
                file_id=file_id,
                database_name=database,
                schema_name=schema,
            )
            raise

    async def task_statement(
        self, plan: LakeSpaceActionPlan, context: ExecutionContext
    ) -> QueryResult:
        """ALTER TASK RESUME/SUSPEND, SHOW TASKS and DESCRIBE TASK on LakeSpace tasks.

        ``ALTER TASK`` on a name that is not a LakeSpace task goes to the engine
        unchanged (its own ``SUBMIT TASK`` templates), as before.
        """
        from app.modules.task_orchestration.lowering import set_task_lifecycle
        from app.modules.task_orchestration.views import describe_task, show_tasks

        payload = plan.payload
        if not isinstance(payload, TaskStatementPayload):
            raise SemanticError("Task statement requires a typed payload")
        parsed = context.statements[payload.source_key].parsed
        user = {"username": context.username, "active_role": context.role}
        start = time.monotonic()
        try:
            if payload.action == "show":
                columns, rows = await show_tasks(payload.database, payload.schema, user)
            elif payload.action == "describe":
                found = await describe_task(
                    payload.name or "", payload.database, payload.schema or "default", user
                )
                if found is None:
                    raise TaskLoweringError(
                        f"Task {payload.name} does not exist or is not owned by your role"
                    )
                columns, rows = found
            else:
                changed = await set_task_lifecycle(
                    payload.name or "", payload.database, payload.schema or "default",
                    payload.action, user,
                )
                if changed is None:
                    name_node = parsed.statement_context.novaQualifiedTaskName()
                    if name_node is not None and name_node.getText().count(".") >= 2:
                        # Engine tasks are named db.task at most; a schema in
                        # the name means a LakeSpace task the role does not have.
                        raise TaskLoweringError(
                            f"Task {payload.name} does not exist or is not owned by your role"
                        )
                    sql = parsed.normalized_sql
                    return await self.execute_engine(
                        EngineSqlPlan(sql, sql, plan.effects, payload.source_key,
                                      requires_confirmation=plan.requires_confirmation),
                        context,
                    )
                await self._audit(
                    event_type="task", user_name=context.username,
                    action=f"{payload.action.upper()}_TASK", object_type="task",
                    object_name=f"{changed.get('database_name')}.{changed.get('schema_name')}."
                    f"{changed.get('name')}",
                    status="SUCCESS", sql_text=parsed.original_sql, active_role=context.role,
                    session_id=context.session_id, database_name=changed.get("database_name"),
                    schema_name=changed.get("schema_name"),
                )
                columns = ["task", "state"]
                rows = [[f"{changed.get('database_name')}.{changed.get('schema_name')}."
                         f"{changed.get('name')}", changed["lifecycle_state"]]]
        except TaskLoweringError as exc:
            return QueryResult(error=str(exc), original_sql=parsed.original_sql,
                               executed_sql=parsed.normalized_sql)
        return QueryResult(
            columns=columns, rows=rows, row_count=len(rows),
            elapsed_ms=round((time.monotonic() - start) * 1000, 2),
            original_sql=parsed.original_sql, executed_sql=parsed.normalized_sql,
        )

    async def drop_task(self, plan: LakeSpaceActionPlan, context: ExecutionContext) -> QueryResult:
        """``DROP TASK``: a LakeSpace task by its scoped name, else the engine's task.

        LakeSpace tasks (``CREATE TASK``) live in ``CONFIG_TASK*`` and the engine has
        never seen them; any other name is the engine's own ``SUBMIT TASK``
        template and the statement is forwarded unchanged, as before.
        """
        from app.modules.task_orchestration.lowering import drop_lakespace_task

        if not isinstance(plan.payload, DropTaskPayload):
            raise SemanticError("DROP TASK requires a typed payload")
        payload = plan.payload
        parsed = context.statements[payload.source_key].parsed
        start = time.monotonic()
        user = {"username": context.username, "active_role": context.role}
        audit = dict(
            event_type="query",
            user_name=context.username,
            action="execute",
            object_type="task",
            sql_text=parsed.original_sql,
            rewritten_sql=parsed.normalized_sql,
            session_id=context.session_id,
            file_id=context.file_id,
            database_name=payload.database,
            schema_name=payload.schema,
        )
        qualified = ".".join(p for p in (payload.database, payload.schema, payload.name) if p)
        try:
            dropped = await drop_lakespace_task(
                payload.name, payload.database, payload.schema, user
            )
        except TaskLoweringError as exc:
            elapsed = round((time.monotonic() - start) * 1000, 2)
            await self._audit(**audit, object_name=qualified, status="ERROR",
                              error_message=str(exc), duration_ms=int(elapsed))
            return QueryResult(error=str(exc), elapsed_ms=elapsed,
                               original_sql=parsed.original_sql,
                               executed_sql=parsed.normalized_sql)
        if dropped is None:
            sql = parsed.normalized_sql
            return await self.execute_engine(
                EngineSqlPlan(sql, sql, plan.effects, payload.source_key,
                              requires_confirmation=plan.requires_confirmation),
                context,
            )
        elapsed = round((time.monotonic() - start) * 1000, 2)
        await self._audit(**audit, object_name=qualified, status="SUCCESS",
                          rows_affected=1, duration_ms=int(elapsed))
        return QueryResult(
            columns=["task_id", "name", "database_name", "schema_name"],
            rows=[[dropped["id"], dropped["name"], dropped.get("database_name"),
                   dropped.get("schema_name")]],
            row_count=1,
            affected_rows=1,
            elapsed_ms=elapsed,
            original_sql=parsed.original_sql,
            executed_sql=parsed.normalized_sql,
            warnings=["DROP TASK removed a LakeSpace task; its run history is kept."],
        )

    async def _execute_execute_task(
        self,
        *,
        sql: str,
        normalized_sql: str,
        username: str,
        encrypted_password: str,
        role: str | None,
        database: str | None,
        session_id: str | None,
        file_id: str | None,
        security_context_version: int,
        validated_frontend=None,
    ) -> QueryResult:
        """``EXECUTE TASK``: queue one run of the task's graph now, as the caller.

        The same path as the Run button: the caller's role must be the task's
        owner role and the run uses the caller's session. Like Snowflake it
        returns once the run is queued; the run's progress is in Tasks.
        """
        from fastapi import HTTPException

        from app.modules.task_orchestration.router import (
            enqueue_manual_run,
            resolve_execute_target,
        )

        start = time.monotonic()
        target = validated_frontend
        user = {
            "username": username,
            "encrypted_password": encrypted_password,
            "active_role": role,
            "assigned_roles": [role] if role else [],
            "session_id": session_id,
            "security_context_version": security_context_version,
        }
        try:
            if not isinstance(target, ExecuteTaskPayload) or not target.database:
                raise HTTPException(
                    400, "EXECUTE TASK needs a database: select one, or name database.schema.task"
                )
            # A manual run executes under the caller's LakeSpace session, which the
            # worker reads back. A MySQL client connection has none, so a run
            # queued from it could never start.
            from app.core.redis import session_store

            session = await session_store.get(session_id) if session_id else None
            if not session or session.get("username") != username:
                raise HTTPException(
                    403,
                    "EXECUTE TASK runs under your LakeSpace sign-in; run it from a Workspace "
                    "or the Tasks page",
                )
            graph_id = await resolve_execute_target(
                target.name, target.database, target.schema or "default", user
            )
            run = await enqueue_manual_run(graph_id, user)
        except HTTPException as exc:
            return QueryResult(
                error=str(exc.detail),
                elapsed_ms=round((time.monotonic() - start) * 1000, 2),
                original_sql=sql,
                executed_sql=normalized_sql,
            )
        return QueryResult(
            columns=["task", "run_id", "state", "trigger"],
            rows=[[graph_id, str(run["id"]), str(run.get("state") or "pending"), "manual"]],
            row_count=1,
            affected_rows=0,
            elapsed_ms=round((time.monotonic() - start) * 1000, 2),
            original_sql=sql,
            executed_sql=normalized_sql,
            warnings=["Task run queued. Follow its progress in Tasks."],
        )

    async def _execute_create_task(
        self,
        *,
        sql: str,
        normalized_sql: str,
        username: str,
        role: str | None,
        database: str | None,
        session_id: str | None,
        file_id: str | None,
        schema: str | None,
        encrypted_password: str = "",
        security_context_version: int = 1,
        parsed_frontend=None,
        validated_frontend=None,
    ) -> QueryResult:
        """Lower LakeSpace ``CREATE TASK`` (and ``SUBMIT TASK``) to ``CONFIG_TASK*`` metadata.

        ``SUBMIT TASK`` without a schedule is ``CREATE TASK`` followed by one
        ``EXECUTE TASK`` as the caller: the run is queued under the caller's
        LakeSpace session and active role (the task's owner role), and the result
        names the task and the run.

        The raw statement is **never** executed: it is parsed, validated, and
        written to LakeSpace's own metadata tables. The engine statement for a node
        is produced later by the worker via ``execution.build_submit_task`` on
        the owner's connection (delegate-first, design D9.4).

        No credential is accepted here — the statement cannot embed one, and the
        body is stored opaquely.
        """
        start = time.monotonic()
        try:
            if not role:
                raise TaskLoweringError("CREATE TASK requires an explicit execution role")
            timezone = await self._task_repository.get_engine_timezone()
            if not timezone:
                raise TaskLoweringError(
                    "LakeSpace cannot determine the server time zone, so the task was not "
                    "saved. Try again in a moment."
                )
            task = validated_frontend or parse_create_task(
                normalized_sql,
                database=database,
                schema=schema,
                timezone=timezone,
                parsed=parsed_frontend,
            )
            task = replace(
                task,
                database_name=task.database_name or database,
                schema_name=task.schema_name or schema or "default",
                timezone=task.timezone or timezone,
            )
            if not task.database_name:
                # A task is scoped to database.schema; without a database the
                # graph cannot resolve its node and the run fails empty.
                raise TaskLoweringError(
                    ("SUBMIT TASK" if task.submitted else "CREATE TASK")
                    + " needs a database: select one, or name the task database.task"
                )
            if task.run_once:
                # The run is queued under the caller's LakeSpace session; a MySQL
                # client connection has none, so refuse before saving anything.
                from app.core.redis import session_store

                session = await session_store.get(session_id) if session_id else None
                if not session or session.get("username") != username:
                    raise TaskLoweringError(
                        "SUBMIT TASK runs under your LakeSpace sign-in; run it from a Workspace"
                    )
            persisted = await persist_lowered_task(task, created_by=username, owner_role=role)
            if task.run_once:
                return await self._run_submitted_task(
                    task, persisted.task, sql=sql, normalized_sql=normalized_sql,
                    username=username, encrypted_password=encrypted_password, role=role,
                    session_id=session_id, file_id=file_id,
                    security_context_version=security_context_version, start=start,
                )
            elapsed_ms = round((time.monotonic() - start) * 1000, 2)
            task_row = persisted.task
            edge_count = len(persisted.edges)

            await self._audit(
                event_type="query",
                user_name=username,
                action="execute",
                object_type="task",
                object_name=task.qualified_name,
                status="SUCCESS",
                sql_text=sql,
                rewritten_sql=normalized_sql,
                duration_ms=int(elapsed_ms),
                rows_affected=1,
                session_id=session_id,
                file_id=file_id,
                database_name=task.database_name,
                schema_name=task.schema_name,
            )
            return QueryResult(
                columns=[
                    "task_id",
                    "name",
                    "database_name",
                    "schema_name",
                    "schedule_kind",
                    "schedule_expr",
                    "overlap_policy",
                    "edges",
                ],
                rows=[
                    [
                        task_row["id"],
                        task_row["name"],
                        task_row["database_name"],
                        task_row["schema_name"],
                        task_row["schedule_kind"],
                        task_row["schedule_expr"],
                        task_row["overlap_policy"],
                        edge_count,
                    ]
                ],
                row_count=1,
                affected_rows=1,
                elapsed_ms=elapsed_ms,
                original_sql=sql,
                # The raw CREATE TASK is metadata, not the executed SQL; the run
                # statement is built per node at execution time. Surfacing the
                # normalized statement here is honest about what LakeSpace did with it
                # and never implies the engine saw it.
                executed_sql=normalized_sql,
                warnings=[TASK_SAVED_NOTE],
            )
        except (TaskDDLError, TaskLoweringError) as exc:
            elapsed_ms = round((time.monotonic() - start) * 1000, 2)
            await self._audit(
                event_type="query",
                user_name=username,
                action="execute",
                object_type="task",
                object_name=database or "workspace",
                status="ERROR",
                sql_text=sql,
                rewritten_sql=normalized_sql,
                error_message=str(exc),
                duration_ms=int(elapsed_ms),
                session_id=session_id,
                file_id=file_id,
                database_name=database,
                schema_name=schema,
            )
            # Return, rather than raise, so the LakeSpace-surface validation message
            # reaches the worksheet as an explicit failure instead of being lost
            # behind a generic engine error.
            return QueryResult(
                error=str(exc),
                elapsed_ms=elapsed_ms,
                original_sql=sql,
                executed_sql=normalized_sql,
            )

    async def _run_submitted_task(
        self,
        task: Any,
        task_row: dict[str, Any],
        *,
        sql: str,
        normalized_sql: str,
        username: str,
        encrypted_password: str,
        role: str | None,
        session_id: str | None,
        file_id: str | None,
        security_context_version: int,
        start: float,
    ) -> QueryResult:
        """Queue the one run of a ``SUBMIT TASK`` as the caller (``EXECUTE TASK``)."""
        from fastapi import HTTPException

        from app.modules.task_orchestration.router import (
            enqueue_manual_run,
            resolve_execute_target,
        )

        user = {
            "username": username,
            "encrypted_password": encrypted_password,
            "active_role": role,
            "assigned_roles": [role] if role else [],
            "session_id": session_id,
            "security_context_version": security_context_version,
        }
        qualified = task.qualified_name
        audit = dict(
            event_type="query", user_name=username, action="execute", object_type="task",
            object_name=qualified, sql_text=sql, rewritten_sql=normalized_sql,
            session_id=session_id, file_id=file_id, database_name=task.database_name,
            schema_name=task.schema_name, active_role=role,
        )
        try:
            graph_id = await resolve_execute_target(
                task.name, task.database_name, task.schema_name or "default", user
            )
            run = await enqueue_manual_run(graph_id, user)
        except HTTPException as exc:
            elapsed_ms = round((time.monotonic() - start) * 1000, 2)
            message = (
                f"Task {qualified} was saved but its run did not start: {exc.detail}. "
                f"Start it with EXECUTE TASK {qualified}, or remove it with DROP TASK {qualified}"
            )
            await self._audit(**audit, status="ERROR", error_message=message,
                              duration_ms=int(elapsed_ms))
            return QueryResult(error=message, elapsed_ms=elapsed_ms, original_sql=sql,
                               executed_sql=normalized_sql)
        elapsed_ms = round((time.monotonic() - start) * 1000, 2)
        await self._audit(**audit, status="SUCCESS", rows_affected=1, duration_ms=int(elapsed_ms))
        return QueryResult(
            columns=["TaskName", "Status", "task_id", "run_id", "run_state", "owner_role"],
            rows=[[
                qualified, "SUBMITTED", task_row["id"], str(run["id"]),
                str(run.get("state") or "pending"), role,
            ]],
            row_count=1,
            affected_rows=1,
            elapsed_ms=elapsed_ms,
            original_sql=sql,
            executed_sql=normalized_sql,
            warnings=[
                f"SUBMIT TASK saved the LakeSpace task {qualified} and queued one run as {role}. "
                f"Follow it with DESCRIBE TASK {qualified} or on the Tasks page; remove it "
                f"with DROP TASK {qualified}."
            ],
        )

    async def _execute_force_password_change(
        self,
        *,
        sql: str,
        normalized_sql: str,
        username: str,
        database: str | None,
        session_id: str | None,
        file_id: str | None,
        schema: str | None,
        role: str | None,
        security_context_version: int = 1,
        parsed_frontend=None,
        validated_frontend=None,
    ) -> QueryResult:
        """Record the first-login password-change flag for a user.

        The statement is LakeSpace metadata: StarRocks has no such attribute, so it is
        parsed here and written to the preference metadata as the caller's actor
        (PostgreSQL also requires the active administration role); the engine
        never sees it. Only the flag is stored — no password.
        """
        start = time.monotonic()
        try:
            parsed = validated_frontend or parse_force_password_change(
                normalized_sql, parsed=parsed_frontend
            )
            from app.modules.users.service import user_service

            if role not in {"ACCOUNTADMIN", "SECURITYADMIN", "user_admin", "security_admin"}:
                raise ForbiddenSQLError(
                    "An active security-admin role is required for password-change policy."
                )
            if parsed.username.casefold() == "root":
                raise ForbiddenSQLError("The root account is protected.")
            if not await user_service.user_exists(parsed.username):
                raise ValueError("The target user does not exist.")
            from app.modules.access_control.security_context import SecurityContext

            actor = SecurityContext(
                principal=username,
                active_role=role or "",
                session_id=session_id,
                security_context_version=security_context_version or 1,
            )
            await self._set_flag(parsed.username, required=parsed.required, actor=actor)
        except Exception as exc:
            elapsed_ms = round((time.monotonic() - start) * 1000, 2)
            await self._audit(
                event_type="query",
                user_name=username,
                action="execute",
                object_type="user",
                object_name=username,
                status="ERROR",
                sql_text=sql,
                rewritten_sql=normalized_sql,
                error_message=_redact_error_message(str(exc)),
                duration_ms=int(elapsed_ms),
                session_id=session_id,
                file_id=file_id,
                database_name=database,
                schema_name=schema,
            )
            return QueryResult(
                error=_redact_error_message(str(exc)),
                elapsed_ms=elapsed_ms,
                original_sql=sql,
                executed_sql=normalized_sql,
            )

        elapsed_ms = round((time.monotonic() - start) * 1000, 2)
        await self._audit(
            event_type="query",
            user_name=username,
            action="execute",
            object_type="user",
            object_name=parsed.username,
            status="SUCCESS",
            sql_text=sql,
            rewritten_sql=normalized_sql,
            duration_ms=int(elapsed_ms),
            rows_affected=1,
            session_id=session_id,
            file_id=file_id,
            database_name=database,
            schema_name=schema,
        )
        return QueryResult(
            columns=["user", "must_change_password"],
            rows=[[parsed.username, parsed.required]],
            row_count=1,
            affected_rows=1,
            elapsed_ms=elapsed_ms,
            original_sql=sql,
            executed_sql=normalized_sql,
            warnings=[
                "The user will be asked to choose a new password the next time they sign in."
                if parsed.required
                else "The user is no longer asked to choose a new password."
            ],
        )

    def stage_runtime(self) -> StageRuntime:
        from app.sql_frontend.execution.stages import StageRuntime

        return StageRuntime(
            access_check=self._check_stage_access,
            storage_connection=self._storage_connection,
            credentials=self._resolve_credentials,
        )

    async def _resolve_stage_refs(self, parsed: ParsedSQL, **kwargs: Any) -> tuple[ParsedSQL, dict]:
        return await self.stage_runtime()._resolve_stage_refs(parsed, **kwargs)

    async def _detect_csv_params(
        self, parsed: ParsedSQL, stage_configs: dict
    ) -> tuple[dict[str, str], list[str] | None]:
        return await self.stage_runtime()._detect_csv_params(parsed, stage_configs)

    async def materialize(
        self, plan: LakeSpaceActionPlan, context: ExecutionContext
    ) -> QueryResult:
        parsed_frontend = context.statements[plan.payload.source_key].parsed
        sql, normalized_sql = parsed_frontend.original_sql, parsed_frontend.normalized_sql
        username, encrypted_password = context.username, context.encrypted_password
        database, schema, role = context.database, context.schema, context.role
        connection, tenant = context.connection, context.tenant
        security_context_version = context.security_context_version
        from app.modules.ml_engine.service import ml_engine_service
        from app.modules.ml_engine.spec import MLSecurityContext

        if not isinstance(plan.payload, MaterializePayload) or not plan.payload.input_sql:
            raise SemanticError("Materialization requires validated prediction input")
        alias, input_sql = plan.payload.model_alias, plan.payload.input_sql
        started = time.monotonic()
        try:
            if connection is not None and not encrypted_password:
                raise ValueError(
                    "Materialized ML prediction requires an API session. "
                    "Use bounded ML_PREDICT for a relayed client connection."
                )
            result = await ml_engine_service.materialize_prediction(
                alias,
                input_sql,
                MLSecurityContext(
                    username=username,
                    password=self._decrypt(encrypted_password),
                    database=database,
                    schema=schema,
                    role=role,
                    tenant=tenant,
                    security_context_version=security_context_version,
                ),
            )
            await self._audit(
                event_type="query",
                user_name=username,
                action="ml_predict_materialize",
                object_type="ml_model",
                object_name=alias,
                status="SUCCESS",
                rows_affected=result["total_rows"],
                database_name=database,
                schema_name=schema,
            )
            return QueryResult(
                columns=["result_id", "total_rows", "parts"],
                rows=[[result["result_id"], result["total_rows"], result["parts"]]],
                row_count=1,
                elapsed_ms=(time.monotonic() - started) * 1000,
                original_sql=sql,
                executed_sql=redact_for_output(normalized_sql),
            )
        except Exception as exc:
            await self._audit(
                event_type="query",
                user_name=username,
                action="ml_predict_materialize",
                object_type="ml_model",
                object_name=alias,
                status="ERROR",
                error_message=_redact_error_message(str(exc)),
            )
            raise

    async def security(self, plan: LakeSpaceActionPlan, context: ExecutionContext) -> QueryResult:
        from app.modules.access_control.security_context import require_security_context
        from app.sql_frontend.security import SecurityOperation, execute_security_operation

        if not isinstance(plan.payload, SecurityPayload):
            raise SemanticError("Security action requires a typed security payload")
        parsed = context.statements[plan.payload.source_key].parsed
        security = require_security_context(
            principal=context.username,
            active_role=context.role,
            database=context.database,
            session_id=context.session_id,
            security_context_version=context.security_context_version,
        )
        try:
            result = await execute_security_operation(
                SecurityOperation(plan.payload.operation, plan.payload.identifiers),
                security,
                parsed.original_sql,
                connection=context.connection,
            )
        except Exception as exc:
            await self._audit(
                event_type="query",
                user_name=context.username,
                action="execute",
                object_type="security",
                object_name=context.role or "",
                status="ERROR",
                sql_text=parsed.normalized_sql,
                error_message=str(exc),
                active_role=context.role,
                database_name=context.database,
                schema_name=context.schema,
                session_id=context.session_id,
            )
            raise
        await self._audit(
            event_type="query",
            user_name=context.username,
            action="execute",
            object_type="security",
            object_name=context.role or "",
            status="SUCCESS",
            sql_text=parsed.normalized_sql,
            active_role=context.role,
            database_name=context.database,
            schema_name=context.schema,
            session_id=context.session_id,
        )
        return result


def vars_context(context: ExecutionContext) -> dict[str, Any]:
    return {
        name: getattr(context, name)
        for name in (
            "username",
            "encrypted_password",
            "database",
            "schema",
            "role",
            "max_rows",
            "session_id",
            "file_id",
            "tenant",
            "security_context_version",
            "connection",
        )
    }


def tenant_arguments(tenant: str) -> dict[str, Any]:
    return {"tenant": tenant} if tenant != "default" else {}


def prediction_arguments(predictions: tuple) -> dict[str, Any]:
    return {"predictions": predictions} if len(predictions) > 1 else {}


def forecast_call(parsed: ParsedStatement) -> MLForecastCall | None:
    return detect_ml_forecast(parsed.normalized_sql, parsed=parsed)
