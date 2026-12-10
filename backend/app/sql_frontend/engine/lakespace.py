"""LakeSpace's ``EngineSession``: one gateway session behind the Engine Port.

LakeSpace is the only engine. A ``LakeSpaceSession`` wraps one gateway session
(``gateway.GatewaySession``), opened with an identity assertion for exactly one
principal and one active role
(docs/architecture/native-engine/IDENTITY_ASSERTION.md).

* the active role is the assertion's role. ``activate_role`` confirms it and
  refuses any other: a role switch raises the security context version and
  opens a new session with a new assertion;
* ``wire_values`` never applies; Arrow results carry typed values;
* bound parameters are refused until the gateway serves prepared statements;
* each session takes the configured time zone (``LAKESPACE_TIMEZONE``) with
  ``ALTER SESSION SET TIMEZONE`` when it opens; a session that cannot take it
  is closed, not used.

The ``engine_lifecycle`` administration asks the gateway whether it serves
(``LakeSpaceLifecycleAdmin``): a process does not start, and readiness fails, while
the gateway is not ready or refuses the configured time zone.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import time
import uuid
from collections.abc import AsyncIterator, Callable, Iterator, Mapping, Sequence
from contextlib import AbstractAsyncContextManager, asynccontextmanager, contextmanager
from functools import partial
from typing import TYPE_CHECKING, Any, TypeVar

import pyarrow as pa

from app.common.identifiers import check_identifier
from app.common.sql_guard import strip_sql_comments
from app.core.exceptions import StarRocksError
from app.sql_frontend.engine.analysis import AnalysisFormatError
from app.sql_frontend.engine.assertion import (
    AUTOMATION_WORK,
    MONITORING,
    STREAM_TRIGGER_CHECK,
    SYNTAX_ANALYSIS,
    TASK_WORKER_IMPERSONATION,
    AssertionKey,
    AssertionRefused,
    Kind,
    fold_role,
    sign_assertion,
)
from app.sql_frontend.engine.autopilot import AutopilotStructure
from app.sql_frontend.engine.dataset import DatasetQuery, arrow_arguments, declarations
from app.sql_frontend.engine.expressions import AnalyzedExpressions
from app.sql_frontend.engine.gateway import (
    GatewayClient,
    GatewayFailure,
    GatewayResult,
    GatewaySession,
    GatewaySessionExpired,
    GatewaySignInRefused,
    GatewayTable,
)
from app.sql_frontend.engine.joins import AnalyzedJoins
from app.sql_frontend.engine.port import ActingAs, ServicePrincipalRefused

if TYPE_CHECKING:
    import asyncio as _asyncio

    from app.modules.access_control.role_activation import RoleAssignments
    from app.modules.access_control.security_context import SecurityContext
    from app.modules.query.repository import QueryResult, RowSink
    from app.sql_frontend.binding.models import BoundColumn, BoundTable, TableName
    from app.sql_frontend.context import ExecutionContext
    from app.sql_frontend.engine.analysis import StatementAnalysis
    from app.sql_frontend.engine.capabilities import EngineCapabilities
    from app.sql_frontend.engine.port import EngineAdmin
    from app.sql_frontend.parameters import BoundParameters, ParameterSpec

_T = TypeVar("_T")

#: Statements that answer with rows; everything else is an update.
#: ``LIST @stage`` answers with the stage's files and ``GET @stage/path`` with
#: one file (grammar/pipelines.md §1).
_ROW_STATEMENTS = frozenset(
    {
        "SELECT", "WITH", "SHOW", "DESCRIBE", "DESC", "EXPLAIN", "VALUES", "TABLE", "FROM",
        "LIST", "GET",
    }
)
#: Rows handed to a row sink per call, as the StarRocks executor does.
_SINK_BATCH_ROWS = 1000


class EngineIdentityRefused(StarRocksError):
    """The gateway refused the caller's identity assertion. It says why only
    in its own audit; neither does this."""

    def __init__(self) -> None:
        super().__init__("The engine refused the caller's identity")


class SemanticViewCreationRefused(StarRocksError):
    """The gateway's policy engine refused ``CREATE SEMANTIC VIEW`` to the active
    role (``LAKESPACE_PERMISSION_DENIED``). A refusal, answered 403."""

    def __init__(self, message: str) -> None:
        super().__init__(message, status_code=403)


class ModelCreationRefused(StarRocksError):
    """The gateway's policy engine refused ``CREATE MODEL`` to the active role
    (``LAKESPACE_PERMISSION_DENIED``). A refusal, answered 403, never an outage."""

    def __init__(self, message: str) -> None:
        super().__init__(message, status_code=403)


def _returns_rows(sql: str) -> bool:
    words = strip_sql_comments(sql).lstrip(" \t\r\n(").split(None, 1)
    return bool(words) and words[0].upper() in _ROW_STATEMENTS


def _engine_error(failure: GatewayFailure) -> StarRocksError:
    """A gateway failure in the executor's error type, code and SQLSTATE kept."""
    reference = ", ".join(
        part for part in (failure.code, failure.sqlstate and f"SQLSTATE {failure.sqlstate}") if part
    )
    message = f"SQL error: {failure.message}" + (f" ({reference})" if reference else "")
    # An unreachable gateway or one asking for a retry is unavailable: callers
    # answer 503, never a refusal that reads as "not permitted".
    unavailable = failure.unreachable or failure.retryable == "yes"
    return StarRocksError(
        message, overloaded=unavailable, engine_error=engine_error_fields(failure)
    )


def engine_error_fields(failure: GatewayFailure) -> dict | None:
    """The gateway's own error, as the worksheet shows it; None without a code."""
    if failure.unreachable or not failure.code:
        return None

    def number(name: str) -> int | None:
        value = failure.fields.get(name)
        return int(value) if value and value.isdigit() else None

    return {
        "code": failure.code,
        "sqlstate": failure.sqlstate,
        "message": failure.message,
        "hint": failure.hint,
        "line": number("line"),
        "column": number("column"),
    }


async def _next_batch(batches: Iterator[pa.RecordBatch]) -> pa.RecordBatch | None:
    """The next batch of a running statement. A failure here, an expired
    session included, is reported: the statement already ran, so it is never
    replayed."""
    try:
        return await asyncio.to_thread(next, batches, None)
    except GatewayFailure as failure:
        raise _engine_error(failure) from None


def _sql_type(kind: pa.DataType) -> str:
    """The SQL type name the binder reads for an Arrow type; Arrow's own otherwise."""
    if pa.types.is_string(kind) or pa.types.is_large_string(kind) or pa.types.is_string_view(kind):
        return "VARCHAR"
    if pa.types.is_decimal(kind):
        return f"DECIMAL({kind.precision},{kind.scale})"
    if pa.types.is_timestamp(kind):
        return "DATETIME"
    if pa.types.is_binary(kind) or pa.types.is_large_binary(kind):
        return "VARBINARY"
    named = {
        pa.bool_(): "BOOLEAN", pa.int8(): "TINYINT", pa.int16(): "SMALLINT",
        pa.int32(): "INT", pa.int64(): "BIGINT", pa.float32(): "FLOAT",
        pa.float64(): "DOUBLE", pa.date32(): "DATE",
    }
    return named.get(kind, str(kind))


def column_type(field: pa.Field) -> str:
    """The SQL type name of a gateway column, as cursors and catalogs show it."""
    return _sql_type(field.type)


def _rows(batch: pa.RecordBatch) -> list[list]:
    columns = [column.to_pylist() for column in batch.columns]
    return [list(row) for row in zip(*columns, strict=True)] if columns else []


#: The schema metadata key of the gateway's notice on a statement.
_NOTICE = b"lakespace.warning"


class LakeSpaceCursor:
    """A DB-API shaped cursor over one gateway session (``EngineCursor``)."""

    def __init__(self, session: LakeSpaceSession, *, dicts: bool) -> None:
        self._session = session
        self._dicts = dicts
        self._names: list[str] = []
        self._pending: Iterator[pa.RecordBatch] = iter(())
        self._buffer: list[list] = []
        self.description: tuple[tuple, ...] | None = None
        self.rowcount = -1

    async def __aenter__(self) -> LakeSpaceCursor:
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        self._pending = iter(())
        self._buffer = []

    async def execute(self, sql: str, args: Any = None) -> int:
        if args is not None:
            raise StarRocksError("Bound parameters need gateway prepared statements")
        self._buffer, self.description = [], None
        if _returns_rows(sql):
            result = await self._session._query(sql)
            self._names = list(result.schema.names)
            self.description = tuple(
                (field.name, column_type(field), None, None, None, None, field.nullable)
                for field in result.schema
            )
            self._pending = result.batches
            self.rowcount = result.total_records
            return self.rowcount
        self._pending = iter(())
        self.rowcount = await self._session._update(sql)
        return self.rowcount

    def _shape(self, row: list) -> Any:
        return dict(zip(self._names, row, strict=True)) if self._dicts else tuple(row)

    async def _fill(self, wanted: int | None) -> None:
        while wanted is None or len(self._buffer) < wanted:
            batch = await _next_batch(self._pending)
            if batch is None:
                return
            self._buffer.extend(_rows(batch))

    async def fetchone(self) -> Any:
        await self._fill(1)
        return self._shape(self._buffer.pop(0)) if self._buffer else None

    async def fetchmany(self, size: int | None = None) -> list:
        count = 1 if size is None else size
        await self._fill(count)
        taken, self._buffer = self._buffer[:count], self._buffer[count:]
        return [self._shape(row) for row in taken]

    async def fetchall(self) -> list:
        await self._fill(None)
        taken, self._buffer = self._buffer, []
        return [self._shape(row) for row in taken]


class LakeSpaceSession:
    """One gateway session as one principal with exactly one active role.

    Gateway sessions have a fixed lifetime. When the gateway refuses an
    expired session on a statement's first call, the statement never ran:
    ``reopen`` signs a fresh assertion for the same identity, the selected
    database is selected again, and the statement runs once on the new
    session. A session that expires after the statement started is reported,
    not replayed, because its outcome is unknown.
    """

    __slots__ = (
        "_caller", "_database", "_gateway", "_principal", "_reopen", "_role", "sandbox_database",
    )

    #: Tells a port session from a raw driver connection (see ``starrocks.py``).
    is_engine_session = True

    def __init__(
        self,
        principal: str,
        role: str,
        gateway: GatewaySession,
        *,
        reopen: Callable[[], GatewaySession] | None = None,
    ) -> None:
        self._principal = principal
        self._role = fold_role(role)
        self._gateway = gateway
        self._reopen = reopen
        self.sandbox_database: str | None = None
        self._caller: SecurityContext | None = None
        self._database: str | None = None

    @property
    def principal(self) -> str:
        return self._principal

    @property
    def workload_caller(self) -> SecurityContext | None:
        return self._caller

    @property
    def workload_database(self) -> str | None:
        return self._database

    @property
    def handle(self) -> GatewaySession:
        return self._gateway

    def _renew(self) -> None:
        """Replace the expired gateway session with one opened by a new assertion."""
        assert self._reopen is not None
        self._gateway.close()
        self._gateway = self._reopen()
        if self._database:
            self._gateway.update(f"USE DATABASE {self._database}")

    async def _run(self, call: Callable[[GatewaySession], _T]) -> _T:
        try:
            try:
                return await asyncio.to_thread(call, self._gateway)
            except GatewaySessionExpired as expired:
                if not (expired.before_statement and self._reopen is not None):
                    raise
            await asyncio.to_thread(self._renew)
            return await asyncio.to_thread(call, self._gateway)
        except GatewaySignInRefused:
            raise EngineIdentityRefused() from None
        except GatewayFailure as failure:
            raise _engine_error(failure) from None

    async def _query(self, sql: str) -> GatewayResult:
        return await self._run(partial(GatewaySession.query, sql=sql))

    async def describe(self, sql: str) -> pa.Schema:
        return await self._run(partial(GatewaySession.describe, sql=sql))

    async def _tables(
        self, database: str | None, schema: str | None, table: str
    ) -> list[GatewayTable]:
        return await self._run(
            partial(GatewaySession.tables, database=database, schema_pattern=schema,
                    table_pattern=table)
        )

    async def _update(self, sql: str) -> int:
        return await self._run(partial(GatewaySession.update, sql=sql))

    async def run_with_notice(self, sql: str) -> str | None:
        """Run a statement without rows and return the notice the gateway left.

        The statement runs as a query, whose schema carries the gateway's
        notice (``lakespace.warning``): a statement that succeeded but did not
        do all it meant to, such as a ``CREATE DATABASE`` whose creator could
        not be granted its use. An update returns a row count only.
        """
        result = await self._query(sql)
        while await _next_batch(result.batches) is not None:
            pass
        raw = (result.schema.metadata or {}).get(_NOTICE)
        return raw.decode("utf-8", "replace") if raw else None

    async def catalog_lineage(self, request: dict[str, Any]) -> dict[str, Any]:
        return await self._run(partial(GatewaySession.catalog_lineage, request=request))

    async def prepare_dataset(self, sql: str, specs: tuple[ParameterSpec, ...],
                              bound: BoundParameters | None = None) -> DatasetQuery:
        return await self._run(partial(GatewaySession.dataset_query, sql=sql,
                                       parameters=declarations(specs, bound)))

    async def autopilot_structure(self, sql: str, *, mapping: Mapping[str, str] | None = None,
                                  sandbox: str | None = None) -> AutopilotStructure:
        return await self._run(partial(GatewaySession.autopilot_structure, sql=sql, mapping=mapping,
                                       sandbox=sandbox))

    async def verify_semantic_query(self, expected: str, supplied: str) -> bool:
        return await self._run(partial(GatewaySession.verify_semantic_query,
                                       expected=expected, supplied=supplied))

    async def analyze(
        self, sql: str, *, bind: bool = False, names: Mapping[str, str] | None = None,
        references: bool = False,
    ) -> StatementAnalysis:
        """The gateway's analysis of ``sql`` on this session (STATEMENT_ANALYSIS.md)."""
        try:
            return await self._run(partial(
                GatewaySession.analyze, sql=sql, bind=bind, names=names, references=references,
            ))
        except AnalysisFormatError:
            raise StarRocksError("The engine's statement analysis could not be read") from None

    async def analyze_expressions(self, expressions: Sequence[str]) -> AnalyzedExpressions:
        """The gateway's reading of semantic expressions (STATEMENT_ANALYSIS.md)."""
        try:
            return await self._run(
                partial(GatewaySession.analyze_expressions, expressions=tuple(expressions))
            )
        except AnalysisFormatError:
            raise StarRocksError("The engine's expression analysis could not be read") from None

    async def analyze_joins(self, statements: Sequence[tuple[str, str | None]]) -> AnalyzedJoins:
        """The gateway's join discovery reading (STATEMENT_ANALYSIS.md)."""
        try:
            return await self._run(
                partial(GatewaySession.analyze_joins, statements=tuple(statements))
            )
        except AnalysisFormatError:
            raise StarRocksError("The engine's join analysis could not be read") from None

    async def analyze_audit_text(self, statements: Sequence[str]) -> tuple[str | None, ...]:
        """The gateway's literal-free audit text (STATEMENT_ANALYSIS.md)."""
        try:
            return await self._run(
                partial(GatewaySession.analyze_audit_text, statements=tuple(statements))
            )
        except AnalysisFormatError:
            raise StarRocksError("The engine's audit text could not be read") from None

    async def check_autopilot_sandbox(self, principal: str, role: str, database: str) -> None:
        await self._run(partial(GatewaySession.check_autopilot_sandbox, principal=principal,
                                role=fold_role(role), database=database))

    async def put_file(self, sql: str, content: bytes, *, role: str) -> int:
        """``PUT 'file://<name>' @stage`` with the file's bytes, under ``role``."""
        self._require_role(role)
        return await self._run(partial(GatewaySession.put, sql=sql, content=content))

    async def gateway_capabilities(self) -> dict[str, Any]:
        """What this gateway session serves (``lakespace-capabilities/1``)."""
        return await self._run(GatewaySession.capabilities)

    async def gateway_metrics(self) -> str:
        """The gateway's Prometheus exposition, for a session under ``accountadmin``
        or the monitoring service's session."""
        return await self._run(GatewaySession.metrics)

    def _require_role(self, role: str | None) -> None:
        if not role:
            raise StarRocksError("User-data execution requires exactly one explicit active role")
        if fold_role(role) != self._role:
            raise StarRocksError(
                "This session's active role is fixed; switch roles through LakeSpace"
            )

    async def prepare_worksheet(self, sql: str, schema: str | None) -> StatementAnalysis:
        self._reopen = None
        if schema:
            name = check_identifier(schema, field="schema")
            await self._update(f"USE SCHEMA {name}")
        return await self.analyze(sql)

    async def execute_worksheet(
        self, sql: str, *, role: str, affected_rows: bool, max_rows: int | None,
    ) -> QueryResult:
        self._require_role(role)
        return await self._execute_sql(sql, affected_rows, max_rows, None)

    async def execute(
        self,
        sql: str,
        *,
        role: str,
        database: str | None = None,
        max_rows: int | None = None,
        row_sink: RowSink | None = None,
        parameters: BoundParameters | None = None,
    ) -> QueryResult:
        self._require_role(role)
        if database:
            await self.select_database(database)
        return await self._execute_sql(
            sql, not _returns_rows(sql), max_rows, row_sink, parameters=parameters
        )

    async def _execute_sql(
        self, sql: str, affected_rows: bool, max_rows: int | None, row_sink: RowSink | None,
        *, parameters: BoundParameters | None = None,
    ) -> QueryResult:
        from app.modules.query.repository import QueryResult

        start = time.monotonic()
        result = QueryResult(executed_sql=sql)
        from app.modules.query.provenance import current_dataset_query
        from app.sql_frontend.parameters import BoundParameters

        if parameters is not None and not isinstance(parameters, BoundParameters):
            raise StarRocksError("Gateway prepared statements require typed parameters")
        if current_dataset_query() is not None or parameters is not None:
            from app.core.database import configured_timezone

            specs = parameters.specs if parameters else ()
            query = await self.prepare_dataset(sql, specs, parameters)
            if parameters is None:
                answer = await self._query(query.prepared)
            else:
                batch = arrow_arguments(query, parameters, configured_timezone())
                answer = await self._run(partial(GatewaySession.bound_query, sql=query.prepared,
                                                 batch=batch))
        elif affected_rows:
            result.affected_rows = await self._update(sql)
            result.elapsed_ms = round((time.monotonic() - start) * 1000, 2)
            return result
        else:
            from app.modules.query_autopilot.telemetry import EXECUTION, collector

            observation = EXECUTION.get()
            if observation is not None and observation.workload_digest:
                await collector.analyze_workload(observation, self, sql)
            answer = await self._query(sql)
        result.columns = list(answer.schema.names)
        result.column_types = tuple(column_type(field) for field in answer.schema)
        if answer.query_id:
            from app.modules.query_autopilot.telemetry import EXECUTION

            # The gateway returns the engine query ID with the result itself.
            result.engine_query_ids = [answer.query_id]
            result.correlation_status = "available"
            execution = EXECUTION.get()
            if execution is not None:
                execution.query_ids.append(answer.query_id)
                # The gateway keeps every statement's measured record (never
                # its text), so a sampled execution can be read back with
                # DESCRIBE QUERY; nothing has to be switched on first.
                execution.profile_enabled = execution.capture_profile
        if row_sink is not None:
            await row_sink.begin(result.columns, result.column_types)
        rows: list[list] = []
        while True:
            batch = await _next_batch(answer.batches)
            if batch is None:
                break
            chunk = _rows(batch)
            if row_sink is not None:
                for offset in range(0, len(chunk), _SINK_BATCH_ROWS):
                    await row_sink.rows(chunk[offset : offset + _SINK_BATCH_ROWS])
                result.row_count += len(chunk)
                continue
            rows.extend(chunk)
            if max_rows and len(rows) > max_rows:
                result.truncated = True
                break  # The rest of the stream is never read into memory.
        if row_sink is not None:
            result.streamed = True
        else:
            result.rows = rows[:max_rows] if max_rows else rows
            result.row_count = len(result.rows)
        result.elapsed_ms = round((time.monotonic() - start) * 1000, 2)
        result.redact_metadata()
        return result

    def cursor(self, *, streaming: bool = False, dicts: bool = False) -> LakeSpaceCursor:
        # Arrow batches already arrive one at a time, so every cursor streams.
        del streaming
        return LakeSpaceCursor(self, dicts=dicts)

    async def select_database(self, name: str) -> None:
        # LakeSpace names the kind: USE DATABASE, USE SCHEMA or USE ROLE.
        name = check_identifier(name, field="database")
        await self._update(f"USE DATABASE {name}")
        self._database = name  # selected again on a renewed session

    async def select_schema(self, name: str) -> None:
        """Selects ``name`` in the current database (``USE SCHEMA``)."""
        name = check_identifier(name, field="schema")
        await self._update(f"USE SCHEMA {name}")

    async def authorize_create_model(self, database: str | None, schema: str | None) -> None:
        """Whether this session's role may create an ML model in ``database.schema``.

        The schema is selected on the session first, so the gateway resolves
        and checks it as it would any name; without one, the session's current
        schema is asked. A refusal raises ``ModelCreationRefused``; any other
        failure, such as an unreachable gateway, the usual ``StarRocksError``.
        """
        if database:
            await self.select_database(database)
        if schema:
            await self.select_schema(schema)

        def ask(gateway: GatewaySession) -> None:
            try:
                gateway.authorize_create_model()
            except GatewayFailure as failure:
                if failure.code != "LAKESPACE_PERMISSION_DENIED":
                    raise
                raise ModelCreationRefused(_engine_error(failure).message) from None

        await self._run(ask)

    async def authorize_create_semantic_view(self, database: str, schema: str) -> None:
        """Whether this session's role may create a semantic view in ``database.schema``.

        As :meth:`authorize_create_model`: the schema is selected first, so the
        gateway resolves it as any name. A refusal raises
        ``SemanticViewCreationRefused``; any other failure the usual error.
        """
        await self.select_database(database)
        await self.select_schema(schema)

        def ask(gateway: GatewaySession) -> None:
            try:
                gateway.authorize_create_semantic_view()
            except GatewayFailure as failure:
                if failure.code != "LAKESPACE_PERMISSION_DENIED":
                    raise
                raise SemanticViewCreationRefused(_engine_error(failure).message) from None

        await self._run(ask)

    def pin_to_client(self) -> None:
        # A new bearer would silently lose the MySQL client's open transaction.
        self._reopen = None

    def discard(self) -> None:
        self._gateway.close()

    @contextmanager
    def wire_values(self, enabled: bool) -> Iterator[bool]:
        del enabled
        yield False

    async def activate_role(
        self, requested_role: str | None, *, known_default_role: str | None = None
    ) -> tuple[str, RoleAssignments]:
        from app.modules.access_control.role_activation import (
            RoleActivationError,
            RoleAssignments,
        )

        wanted = requested_role or known_default_role or self._role
        if fold_role(wanted) != self._role:
            raise RoleActivationError(
                "This session's active role is fixed; switch roles through LakeSpace"
            )
        return self._role, RoleAssignments((self._role,), self._role)

    def __repr__(self) -> str:  # never the gateway session: it holds a bearer token
        return f"LakeSpaceSession(principal={self._principal!r}, role={self._role!r})"


def open_lakespace_session(
    client: GatewayClient,
    key: AssertionKey,
    *,
    principal: str,
    role: str,
    security_context_version: int,
    session: str,
    kind: Kind = "user",
    purpose: str | None = None,
    act: dict[str, str] | None = None,
    time_zone: str | None = None,
) -> LakeSpaceSession:
    """Sign an assertion for this identity and open its gateway session.

    The only place LakeSpace builds an assertion: the role is folded to lowercase
    here, as LakeSpace stores role names (``fold_role``). With ``time_zone`` the
    session takes that zone before it is used; when it cannot, the session
    is closed and the failure raised.

    The session renews itself the same way when the gateway expires it: each
    renewal signs a new assertion (a new ``jti``) for the same identity.
    With ``act`` (the task worker's) the session is the owner's, under
    ``act["role"]``, which the caller folds.

    Blocking (a Flight handshake); async callers use ``asyncio.to_thread``.
    """

    role = fold_role(role)

    def sign_in() -> GatewaySession:
        assertion = sign_assertion(
            key,
            principal=principal,
            role=role,
            security_context_version=security_context_version,
            session=session,
            kind=kind,
            purpose=purpose,
            act=act,
        )
        opened = client.open_session(assertion)
        if time_zone is not None:
            try:
                opened.update(f"ALTER SESSION SET TIMEZONE = {_string(time_zone)}")
            except BaseException:
                opened.close()
                raise
        return opened

    if act is not None:
        # The gateway runs the session as the owner, under the owner's role.
        # A new Autopilot session must recheck its enrollment first, and a
        # Feature View build is not reopened; a task or an automation is.
        work = act.get("work_ref", "")
        reopen = sign_in if "task" in act or work.startswith(AUTOMATION_WORK) else None
        opened = LakeSpaceSession(act["sub"], act["role"], sign_in(), reopen=reopen)
        opened.sandbox_database = act.get("sandbox_database")
        return opened
    return LakeSpaceSession(principal, role, sign_in(), reopen=sign_in)


def _string(value: str) -> str:
    """A SQL string literal; an embedded quote is doubled."""
    return "'" + value.replace("'", "''") + "'"


# ── the engine ────────────────────────────────────────────────────────


def _bound_columns(schema: pa.Schema) -> tuple[BoundColumn, ...]:
    from app.sql_frontend.binding.models import BoundColumn

    return tuple(
        BoundColumn(field.name, column_type(field), index, field.nullable)
        for index, field in enumerate(schema, 1)
    )


#: Gateway ``GetTables`` kinds as the binder names them.
_BOUND_KINDS = {"TABLE": "BASE TABLE", "VIEW": "VIEW"}


class LakeSpaceCatalogProvider:
    """The binder's catalog on LakeSpace, read through the caller's own session.

    Tables come from Flight SQL ``GetTables`` with their schemas, which the
    gateway scopes to the session's active role: a table the role cannot
    read is not listed, so it is not found, and its columns are the ones a
    ``SELECT *`` returns under the role's policy.

    LakeSpace names are ``database.schema.table``. The parser reads three parts
    as ``catalog.database.table`` and two as ``database.table``, so: three
    parts name all three; two name the schema in the session's database; one
    names the table in the session's database and schema.
    """

    def __init__(self, engine: LakeSpaceEngine, context: ExecutionContext) -> None:
        self._engine = engine
        self._context = context

    def _parts(self, name: TableName) -> tuple[str | None, str | None, str]:
        if name.catalog and name.catalog != "default_catalog":
            return name.catalog, name.database, name.table
        if name.database:
            return self._context.database, name.database, name.table
        return self._context.database, self._context.schema, name.table

    async def _listed(self, name: TableName) -> GatewayTable | None:
        async with self._engine.connect_as_caller(self._context.username, "") as session:
            return await self._exact_table(session, *self._parts(name))

    async def _exact_table(
        self, session: LakeSpaceSession, database: str | None, schema: str | None, table: str
    ) -> GatewayTable | None:
        from app.sql_frontend.errors import BindingError

        listed = await session._tables(database, schema, table)
        # Patterns match ``_`` and ``%`` too; only the exact name counts.
        matches = [
            item for item in listed
            if item.name == table
            and (database is None or item.database == database)
            and (schema is None or item.schema == schema)
        ]
        if len(matches) > 1:
            raise BindingError(f"Table name is ambiguous: {table}")
        return matches[0] if matches else None

    async def _columns(self, name: TableName) -> tuple[BoundColumn, ...] | None:
        listed = await self._listed(name)
        return _bound_columns(listed.columns) if listed else None

    async def get_source_schema(self, name: TableName) -> BoundTable:
        from app.sql_frontend.binding.models import BoundTable
        from app.sql_frontend.errors import SemanticError

        # Dataset requests name a database and schema explicitly, unlike parser names.
        if name.catalog != "default_catalog" or not name.database:
            raise SemanticError("Source identity is unavailable")
        async with self._engine.catalog_session(self._context) as session:
            listed = await self._exact_table(session, name.database, name.schema, name.table)
        if listed is None or listed.table_type not in {"TABLE", "VIEW"}:
            raise SemanticError("Source is unavailable")
        metadata = listed.columns.metadata or {}
        try:
            revision: str | int
            if listed.table_type == "VIEW":
                physical_id = str(uuid.UUID(metadata[b"lakespace.view_id"].decode("ascii")))
                view_revision: str = metadata[b"lakespace.view_revision"].decode("ascii")
                if not re.fullmatch(r"[0-9a-f]{64}", view_revision):
                    raise ValueError
                revision = view_revision
            else:
                physical_id = str(uuid.UUID(metadata[b"lakespace.table_uuid"].decode("ascii")))
                revision = int(metadata[b"lakespace.schema_id"])
                if revision < 0:
                    raise ValueError
        except (ValueError, KeyError):
            raise SemanticError("Source identity is unavailable") from None
        columns = _bound_columns(listed.columns)
        if not columns or len({c.name.casefold() for c in columns}) != len(columns):
            raise SemanticError("Source schema is unavailable")
        # Include the policy-visible schema: a mask can change its nullability
        # without advancing Iceberg's physical schema revision.
        version = hashlib.sha256(json.dumps(
            [physical_id, revision, [(c.name, c.data_type, c.nullable) for c in columns]],
            separators=(",", ":"),
        ).encode()).hexdigest()
        return BoundTable(name, listed.table_type, columns=columns, physical_id=physical_id,
                          schema_version=version)

    async def resolve_table(self, name: TableName) -> BoundTable | None:
        from app.sql_frontend.binding.models import BoundTable
        from app.sql_frontend.errors import BindingError

        listed = await self._listed(name)
        if listed is None:
            return None
        # The binder names kinds as ``information_schema.tables`` does.
        kind = _BOUND_KINDS.get(listed.table_type)
        if kind is None:
            raise BindingError(f"Unsupported object kind for {name.table}")
        return BoundTable(name, kind, _bound_columns(listed.columns))

    async def get_columns(self, name: TableName) -> tuple[BoundColumn, ...]:
        return await self._columns(name) or ()

    async def get_details(self, name: TableName) -> BoundTable:
        from app.sql_frontend.errors import BindingError

        table = await self.resolve_table(name)
        if table is None:
            raise BindingError(f"Table not found: {name.table}")
        return table


class GatewayNotReady(RuntimeError):
    """The gateway does not serve, or refuses LakeSpace's configured time zone.

    ``waiting`` is true when the gateway may still become ready (it is not
    ready or not reachable), false when it refused the time zone.
    """

    def __init__(self, message: str, *, waiting: bool) -> None:
        super().__init__(message)
        self.waiting = waiting


#: The readiness probe the lifecycle answers from the gateway.
READINESS_PROBE = "SELECT 1"

#: How long a starting process waits for the gateway, and how often it asks.
GATEWAY_READY_WAIT_SECONDS = 60.0
GATEWAY_READY_INTERVAL_SECONDS = 1.0


class LakeSpaceLifecycleAdmin:
    """``engine_lifecycle`` on LakeSpace: the gateway, and no StarRocks.

    What aligned the StarRocks frontend is asked of the gateway, failing
    closed. StarRocks is not needed to start or to be ready:

    * ``start`` waits a bounded time for the gateway to serve and to accept
      the configured time zone, else raises ``GatewayNotReady`` and the
      process does not start. It opens no StarRocks pool; that pool opens on
      first use (``StarRocksConnectionFactory.system_conn``);
    * ``apply_global_time_zone`` checks the configured zone with the gateway
      (each session takes it when it opens) instead of setting the
      frontend's global ``time_zone``;
    * ``execute`` answers only the readiness probe's ``SELECT 1``, from the
      gateway, so readiness fails while it does not serve. Any other
      statement is refused: lifecycle administration runs nothing else.
    * ``stop`` closes the StarRocks pool if a surface opened it.
    """

    __slots__ = ("_client", "_system")

    def __init__(self, system: EngineAdmin, client: GatewayClient) -> None:
        self._system = system
        self._client = client

    @property
    def purpose(self) -> str:
        return self._system.purpose

    async def _ready(self) -> str:
        from app.core.database import configured_timezone

        zone = configured_timezone()
        try:
            return await asyncio.to_thread(self._client.ready, zone)
        except GatewayFailure as failure:
            reason = "is not ready" if failure.unreachable else "refuses the configured time zone"
            raise GatewayNotReady(
                f"The LakeSpace gateway {reason}: {failure.message}", waiting=failure.unreachable
            ) from None

    async def _wait_ready(self) -> None:
        deadline = time.monotonic() + GATEWAY_READY_WAIT_SECONDS
        while True:
            try:
                await self._ready()
                return
            except GatewayNotReady as not_ready:
                if not not_ready.waiting or time.monotonic() >= deadline:
                    raise
            await asyncio.sleep(GATEWAY_READY_INTERVAL_SECONDS)

    def connection(self) -> AbstractAsyncContextManager[Any]:
        return self._system.connection()

    async def execute(self, sql: str, params: list | tuple | None = None) -> dict:
        if " ".join(sql.split()).upper() != READINESS_PROBE or params:
            raise StarRocksError(
                "LakeSpace lifecycle administration answers only the readiness probe"
            )
        await self._ready()
        return {"columns": ["1"], "rows": [[1]], "row_count": 1}

    async def change(
        self, sql: str, *, action: str, object_type: str, object_name: str,
        params: list | tuple | None = None,
    ) -> dict:
        return await self._system.change(
            sql, action=action, object_type=object_type, object_name=object_name, params=params
        )

    async def open_root_connection(self, **options: Any) -> Any:
        return await self._system.open_root_connection(**options)

    async def start(self) -> None:
        await self._wait_ready()

    async def session_time_zone(self) -> str:
        return await self._ready()

    async def apply_global_time_zone(self) -> None:
        await self._ready()

    async def stop(self) -> None:
        await self._system.stop()

    def __repr__(self) -> str:
        return f"LakeSpaceLifecycleAdmin(purpose={self.purpose!r})"


class LakeSpaceEngine:
    """The LakeSpace engine behind the Engine Port.

    User data runs on gateway sessions opened by identity assertion, one per
    caller identity (principal, active role, security context version and
    LakeSpace session). LakeSpace never receives the caller's login password. LakeSpace's
    own control metadata stays with ``system`` (the engine that owns
    ``LAKESPACE_SYSTEM``) until its verified cutover.

    ``LAKESPACE_ENGINE=lakespace`` selects it; StarRocks is the default before W5.
    """

    name = "lakespace"

    def __init__(self, client: GatewayClient, key: AssertionKey) -> None:
        self._client = client
        self._key = key

    async def serving(self) -> bool:
        """Whether the gateway answers its ``Ready`` action now, without a session."""
        try:
            await asyncio.to_thread(self._client.ready)
        except GatewayFailure:
            return False
        return True

    def _open(self, identity: SecurityContext) -> LakeSpaceSession:
        from app.core.database import configured_timezone

        opened = open_lakespace_session(
            self._client,
            self._key,
            principal=identity.principal,
            role=identity.active_role,
            security_context_version=identity.security_context_version,
            session=identity.session_id or uuid.uuid4().hex,
            time_zone=configured_timezone(),
        )
        opened._caller = identity
        return opened

    @asynccontextmanager
    async def _caller(
        self, username: str, identity: SecurityContext | None, database: str | None
    ) -> AsyncIterator[LakeSpaceSession]:
        from app.core.metadata_scope import acting_actor

        identity = identity or acting_actor()
        if (
            identity is None
            or identity.principal_type != "USER"
            or identity.principal != username
        ):
            # Fail closed: a session is opened only for a known caller identity.
            raise StarRocksError("User-data execution requires the caller's security context")
        try:
            session = await asyncio.to_thread(self._open, identity)
        except GatewaySignInRefused:
            raise EngineIdentityRefused() from None
        except GatewayFailure as failure:
            raise _engine_error(failure) from None
        from app.core.console_query_session import while_signed_in

        async def stop(_role: str) -> None:
            await asyncio.to_thread(session.discard)

        try:
            async with while_signed_in(username, stop):
                if database:
                    await session.select_database(database)
                yield session
        finally:
            await asyncio.to_thread(session.discard)

    def connect_as_caller(
        self,
        username: str,
        password: str,
        *,
        database: str | None = None,
        identity: SecurityContext | None = None,
    ) -> AbstractAsyncContextManager[LakeSpaceSession]:
        del password  # LakeSpace signs in by identity assertion, never with the login
        return self._caller(username, identity, database)

    def _open_service(
        self, principal: str, role: str, purpose: str, act: dict[str, str] | None,
        security_context_version: int = 1,
    ) -> LakeSpaceSession:
        from app.core.database import configured_timezone

        return open_lakespace_session(
            self._client,
            self._key,
            principal=principal,
            role=role,
            security_context_version=security_context_version,
            session=uuid.uuid4().hex,
            kind="service",
            purpose=purpose,
            act=act,
            # The gateway answers a syntax analysis session only analysis
            # requests and a monitoring session only its metrics; neither
            # reads data or needs a time zone.
            time_zone=(
                None if purpose in (SYNTAX_ANALYSIS, MONITORING) else configured_timezone()
            ),
        )

    @asynccontextmanager
    async def _service(
        self, principal: str, purpose: str, role: str | None, acting_as: ActingAs | None
    ) -> AsyncIterator[LakeSpaceSession]:
        if not role:
            # Fail closed: a service signs in under its own named role only.
            raise ServicePrincipalRefused("A service principal names its own role on LakeSpace")
        act = None
        if acting_as is not None:
            if acting_as.role is None or acting_as.work is None:
                raise ServicePrincipalRefused(
                    "On LakeSpace, acting as an owner needs the work's recorded role and a typed "
                    "work reference"
                )
            if acting_as.work_kind in {"autopilot", "autopilot-sandbox"}:
                act = {"sub": acting_as.owner, "role": fold_role(acting_as.role),
                       "work_ref": acting_as.work, "enrollment": str(acting_as.enrollment_id),
                       "revision": str(acting_as.enrollment_revision)}
                if acting_as.sandbox_database:
                    act["sandbox_database"] = acting_as.sandbox_database
            elif acting_as.work_kind == "task":
                act = {"sub": acting_as.owner, "role": fold_role(acting_as.role),
                       "task": acting_as.work}
                if acting_as.stream_trigger_check:
                    act["check"] = STREAM_TRIGGER_CHECK
            elif acting_as.work_kind == "automation":
                # A Studio agent automation's scheduled run, as its owner (W5 R7).
                act = {"sub": acting_as.owner, "role": fold_role(acting_as.role),
                       "work_ref": acting_as.work}
            elif acting_as.work_kind == "feature_view":
                # A scheduled build, confined by the gateway to the view's tables.
                act = {"sub": acting_as.owner, "role": fold_role(acting_as.role),
                       "work_ref": acting_as.work}
            else:
                raise ServicePrincipalRefused(
                    f"{acting_as.work_kind} work cannot act as its owner on LakeSpace yet"
                )
        elif purpose == TASK_WORKER_IMPERSONATION:
            raise ServicePrincipalRefused("The task worker acts only as a task's owner")
        try:
            if acting_as is not None and acting_as.security_context_version is not None:
                session = await asyncio.to_thread(
                    self._open_service, principal, role, purpose, act,
                    security_context_version=acting_as.security_context_version,
                )
            else:
                session = await asyncio.to_thread(self._open_service, principal, role, purpose, act)
        except AssertionRefused:
            refused = "This service principal cannot sign in as asked"
            raise ServicePrincipalRefused(refused) from None
        except GatewaySignInRefused:
            raise EngineIdentityRefused() from None
        except GatewayFailure as failure:
            raise _engine_error(failure) from None
        try:
            yield session
        finally:
            await asyncio.to_thread(session.discard)

    def connect_as_service_principal(
        self,
        principal: str,
        password: str,
        *,
        purpose: str,
        role: str | None = None,
        acting_as: ActingAs | None = None,
    ) -> AbstractAsyncContextManager[LakeSpaceSession]:
        """A gateway session for one of LakeSpace's service principals.

        Signed in by a service assertion for ``purpose`` under the service's
        own role. For a task or an enrolled Autopilot job the assertion's
        ``act`` names the owner, the owner's role and
        the work, and the gateway opens the session as that owner after
        checking its ``IMPERSONATE`` grant (IDENTITY_ASSERTION.md).
        """
        del password  # LakeSpace signs in by identity assertion, never with the login
        return self._service(principal, purpose, role, acting_as)

    def adopt_authenticated(
        self, principal: str, reader: _asyncio.StreamReader, writer: _asyncio.StreamWriter
    ) -> LakeSpaceSession:
        raise StarRocksError(
            "The MySQL proxy reaches LakeSpace over Flight SQL from the W5 cutover"
        )

    def admin(self, purpose: str) -> EngineAdmin:
        system = self._system_admin(purpose)
        if purpose == "engine_lifecycle":
            return LakeSpaceLifecycleAdmin(system, self._client)
        return system

    @staticmethod
    def _system_admin(purpose: str) -> EngineAdmin:
        """Control-metadata administration, until it moves to PostgreSQL."""
        from app.sql_frontend.engine.admin import StarRocksAdmin

        return StarRocksAdmin(purpose)

    async def capabilities(self) -> EngineCapabilities:
        from app.sql_frontend.engine.capabilities import EngineCapabilities

        # Conservative: every optional feature stays off until the engine serves it.
        return EngineCapabilities(engine="lakespace", source="lakespace-gateway")

    def catalog(
        self, context: ExecutionContext, password: Callable[[], str]
    ) -> LakeSpaceCatalogProvider:
        del password
        return LakeSpaceCatalogProvider(self, context)

    @asynccontextmanager
    async def catalog_session(self, context: ExecutionContext) -> AsyncIterator[LakeSpaceSession]:
        held = context.connection
        if isinstance(held, LakeSpaceSession):
            from app.core.metadata_scope import acting_actor

            caller = held._caller
            if (caller is None or caller != acting_actor()
                    or caller.principal != context.username or caller.active_role != context.role
                    or caller.session_id != context.session_id
                    or caller.security_context_version != context.security_context_version):
                raise StarRocksError("The held catalog session does not match the caller")
            yield held
            return
        async with self.connect_as_caller(context.username, "") as session:
            yield session

    async def describe_table_projection(
        self, table: BoundTable, columns: tuple[str, ...], context: ExecutionContext
    ) -> tuple[BoundColumn, ...]:
        from app.sql_frontend.errors import SemanticError

        name = table.name
        if (not name.database or not columns or name.catalog != "default_catalog"
                or not set(columns) <= {c.name for c in table.columns}):
            raise SemanticError("Invalid catalog projection")

        def quoted(part: str) -> str:
            return '"' + part.replace('"', '""') + '"'

        relation = ".".join(map(quoted, (name.database, name.schema, name.table)))
        projection = ", ".join(map(quoted, columns))
        sql = f"SELECT {projection} FROM {relation} LIMIT 0"
        async with self.catalog_session(context) as session:
            schema = await session.describe(sql)
        projected = _bound_columns(schema)
        expected = {col.name: (col.data_type, col.nullable) for col in table.columns}
        if (tuple(c.name for c in projected) != columns
                or any((c.data_type, c.nullable) != expected[c.name] for c in projected)):
            raise SemanticError("Source projection changed during inspection")
        return projected
