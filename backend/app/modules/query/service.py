"""Query lifecycle, history, metrics and responses around the SQL frontend."""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import logging
import re
import time
from collections.abc import Awaitable, Callable, Iterator
from dataclasses import asdict
from functools import wraps
from inspect import signature
from typing import TYPE_CHECKING, Any, ParamSpec

import asyncmy

from app.common.audit import write_audit_log
from app.common.metadata_audit import AuditReader, audit_filter
from app.common.sql_guard import (
    CredentialsRedactionError,
    split_sql_statements,
)
from app.common.user_flags import set_must_change_password
from app.core.config import require_storage_connection
from app.core.exceptions import ForbiddenSQLError
from app.core.metadata_scope import scoped_transaction
from app.core.security import session_can_connect, session_password
from app.modules.access_control.security_context import (
    SecurityContextError,
    require_security_context,
)
from app.modules.access_control.service import AccessControlError
from app.modules.query.dialect.injector import resolve_storage_credentials
from app.modules.query.provenance import current_dataset_query
from app.modules.query.repository import QueryRepository, QueryResult
from app.modules.query.sql_pipeline import (
    guard_user_statement,
    redact_for_output,
)
from app.modules.stages.access import check_stage_access
from app.modules.task_orchestration.repository import task_orchestration_repository
from app.observability.metrics import SQL_QUERIES, SQL_QUERY_DURATION, SQL_SOURCE
from app.sql_frontend.analysis.analyzer import Analysis
from app.sql_frontend.analysis.validation import (
    SESSION_SETTINGS_UNAVAILABLE,
    TRANSACTIONS_UNAVAILABLE,
)
from app.sql_frontend.ast.builder import AstBuilderRegistry, ast_builders
from app.sql_frontend.binding.catalog import Binder, CatalogProvider
from app.sql_frontend.binding.starrocks import StarRocksCatalogProvider
from app.sql_frontend.capabilities.starrocks import EngineCapabilities
from app.sql_frontend.context import ExecutionContext, PlanningContext
from app.sql_frontend.errors import (
    CapabilityUnsupportedError,
    ConfirmationRequiredError,
    SemanticError,
)
from app.sql_frontend.execution.adapters import FeatureAdapters
from app.sql_frontend.parameters import BoundParameters
from app.sql_frontend.parser import (
    NeedsEventLoop,
    parse_statement_async,
    parsing_scope,
    run_sql_cpu,
    run_without_awaiting,
)
from app.sql_frontend.planning.planner import SQLPlanner
from app.sql_frontend.session import (
    SessionStatement,
    redact_user_variable_text,
    session_statement,
)
from app.sql_frontend.vertical import split_vertical_script
from app.storage.secrets import (
    drain_secret_resolution_facts,
)

if TYPE_CHECKING:
    from app.sql_frontend.engine.port import EngineSession


logger = logging.getLogger(__name__)
_P = ParamSpec("_P")


def _observe_sql_execution(
    execute: Callable[_P, Awaitable[QueryResult]],
) -> Callable[_P, Awaitable[QueryResult]]:
    parameters = signature(execute)

    @wraps(execute)
    async def observed(*args: _P.args, **kwargs: _P.kwargs) -> QueryResult:
        from app.modules.query_autopilot.telemetry import EXECUTION, ExecutionIdentity, collector

        bound = dict(parameters.bind(*args, **kwargs).arguments)
        has_parameters = bound.pop("parameters", None) is not None
        provenance = current_dataset_query()
        started = time.perf_counter()
        status = "error"
        source = SQL_SOURCE.get()
        identity = ExecutionIdentity()
        parent = EXECUTION.get()
        token = EXECUTION.set(identity if parent is None else parent)
        result = None
        try:
            with parsing_scope():
                from app.sql_frontend.engine import current_engine

                gateway_shape = current_engine().analyzes_autopilot
                if parent is None:
                    identity.policy_revision = collector.policy_revision
                    if (gateway_shape and provenance is None and not has_parameters
                            and collector.observes(str(bound.get("sql", "")))):
                        from hashlib import sha256

                        identity.workload_digest = sha256(
                            str(bound.get("sql", "")).encode()
                        ).hexdigest()
                    identity.capture_profile = (
                        not gateway_shape and provenance is None and not has_parameters
                        and collector.request_profile(identity, str(bound.get("sql", "")), bound)
                    )
                try:
                    result = await execute(*args, **kwargs)
                    if provenance is not None:
                        result.original_sql = provenance.label
                        result.executed_sql = ""
                        if result.error:
                            result.error = "Dataset query failed or was refused"
                        if result.warnings:
                            result.warnings = ["Dataset query returned an execution notice"]
                        result.execution_failure = None
                    status = "error" if result.error else "success"
                    return result
                except asyncio.CancelledError:
                    status = "cancelled"
                    raise
                finally:
                    elapsed = (time.perf_counter() - started) * 1000
                    if parent is None:
                        if result is not None:
                            result.nova_execution_id = identity.id
                            result.engine_query_ids = list(identity.query_ids)
                            result.total_ms = elapsed
                            if identity.engine_roundtrip_ms:
                                result.engine_roundtrip_ms = identity.engine_roundtrip_ms
                                result.fetch_ms = identity.fetch_ms
                            result.nova_ms = max(0, elapsed - (result.engine_roundtrip_ms or 0))
                        observed_sql = str(bound.get("sql", ""))
                        if (provenance is None and collector.observes(observed_sql)
                                and (not gateway_shape or identity.gateway_shape is not None)):
                            from app.sql_frontend.fingerprint import fingerprint

                            shape = identity.gateway_shape if gateway_shape else await run_sql_cpu(
                                len(observed_sql), fingerprint, observed_sql
                            )
                            collector.observe(
                                identity=identity,
                                sql=observed_sql,
                                source=source,
                                status=status,
                                elapsed_ms=elapsed,
                                kwargs=bound,
                                result=result,
                                shape=shape,
                            )
        finally:
            EXECUTION.reset(token)
            SQL_QUERIES.labels(source=source, status=status).inc()
            SQL_QUERY_DURATION.labels(source=source, status=status).observe(
                time.perf_counter() - started
            )

    return observed


def _redact_error_message(message: str) -> str:
    """The credential-free form of an engine error message, for the audit row.

    An engine failure message can echo the rejected statement, and a statement
    that carried resolved storage credentials would put the keys in
    ``NOVA_SYSTEM.AUDIT_LOG``. ``redact_for_output`` fails closed on a
    credential value it cannot rewrite; this runs on the exception path, so a
    refusal must not replace the original error with a redaction error — the
    row gets a fixed placeholder instead, never the raw string.
    """
    try:
        return redact_for_output(message)
    except CredentialsRedactionError:
        return "[redacted: unredactable error message]"


#: A table reference whose schema segment is the UI's ``default`` placeholder:
#: ``<db>.default.<table>`` preceded by a table-introducing keyword.
#:
#: The positional anchor is what makes this safe. Without it,
#: ``config.default.value`` (a catalogue path) and ``mydb.default.orders`` (a
#: table reference) are the same token shape and cannot be told apart; with it,
#: only a position the engine would read as a table is rewritten.
#:
#: Identifier quoting is accepted on the database and table segments.
_SEGMENT = r"`?[A-Za-z_][\w$]*`?"

#: A position the engine reads as a table: after ``FROM``/``JOIN``/``INTO``/
#: ``UPDATE``/``TABLE``, or after a comma separating entries in a table list.
#:
#: The middle segment must be exactly an *unquoted* ``default`` — that
#: placeholder is the whole point, and requiring it keeps the routine from
#: touching ordinary three-part names such as ``mydb.bronze.orders``. ``DEFAULT``
#: is reserved in StarRocks, so the bare spelling can only be the placeholder.
#: A backquoted ``\`default\``` is a real database name — Hive, Iceberg and Paimon
#: catalogs expose one, addressed as ``catalog.\`default\`.table`` — and is passed
#: to the engine unchanged.
#:
#: The comma alternative is intentionally *not* anchored to a FROM clause: doing
#: so needs real clause tracking, which is the parser's job, not this routine's.
#: A comma-separated list inside a function call (``f(a.default.b, c.default.d)``)
#: would therefore also be collapsed. That shape is not valid as a table position
#: and the placeholder is a UI-only affordance, so the exposure is a rewrite that
#: the user asked for elsewhere, not corruption of a legal name — and it is
#: recorded here rather than hidden.
_DEFAULT_SCHEMA_TABLE_REF = re.compile(
    rf"""(?:\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\s+|,\s*)
         (?P<db>{_SEGMENT})\s*\.\s*default\s*\.\s*(?P<table>{_SEGMENT})""",
    re.IGNORECASE | re.VERBOSE,
)

#: A ``DESCRIBE``/``DESC`` target carrying the UI's ``default`` placeholder.
#:
#: ``DESCRIBE`` is its own statement shape, not a table position after a
#: keyword: the target starts immediately after ``DESCRIBE``/``DESC`` (with an
#: optional ``EXTENDED``/``FORMATTED`` modifier the engine rejects but the UI
#: can still emit). The table-reference anchor above does not cover it, so
#: ``DESCRIBE NOVA_ANALYTICS.default.channel_performance`` reached StarRocks
#: untranslated and the engine answered with a syntax error at the first dot —
#: ``DESCRIBE`` accepts ``[catalog.]db.table`` but has no ``default``
#: placeholder. This anchor collapses the middle segment the same way the table
#: anchor does.
#:
#: The optional leading ``catalog.`` is part of the match so a three-part
#: ``catalog.db.default.table`` collapses to ``catalog.db.table`` rather than
#: leaving a stray ``catalog.`` behind; only the ``db.default.table`` span is
#: replaced below.
_DESCRIBE_TABLE_REF = re.compile(
    rf"""\b(?:DESCRIBE|DESC)\s+
         (?:{_SEGMENT}\s*\.\s*)?
         (?P<db>{_SEGMENT})\s*\.\s*default\s*\.\s*(?P<table>{_SEGMENT})""",
    re.IGNORECASE | re.VERBOSE,
)


def _mask_literals_and_comments(sql: str) -> str:
    """Blank out string literals, comments and ``@stage`` paths, preserving offsets.

    Masked spans are replaced character-for-character with ``\\x00`` so
    :data:`_DEFAULT_SCHEMA_TABLE_REF` sees a string of identical length that
    cannot match inside them, while match spans still map onto the original
    text. ``\\x00`` cannot occur in SQL text and is not whitespace, so it can
    never create or destroy a word boundary around live SQL.

    Backtick-quoted *identifiers* are deliberately **not** masked: the database
    and table segments around the placeholder may be quoted. Single
    quotes are always a string literal. Double quotes are ambiguous in StarRocks
    (identifier or string depending on ``ANSI_QUOTES``), and masking them is the
    safe direction — a genuine string must never be rewritten, and an identifier
    whose *name* contains ``.default.`` is not the placeholder this routine
    looks for.
    """
    chars = list(sql)
    i = 0
    length = len(sql)
    while i < length:
        ch = sql[i]

        # ``$$ ... $$`` body (a function, script or Python task): opaque text.
        if (
            ch == "$"
            and sql.startswith("$$", i)
            and (i == 0 or not (sql[i - 1].isalnum() or sql[i - 1] in "_$"))
        ):
            close = sql.find("$$", i + 2)
            end = length if close == -1 else close + 2
            for k in range(i, end):
                chars[k] = "\x00"
            i = end
            continue

        # ``--`` line comment: to end of line.
        if ch == "-" and i + 1 < length and sql[i + 1] == "-":
            while i < length and sql[i] != "\n":
                chars[i] = "\x00"
                i += 1
            continue

        # ``/* ... */`` block comment; first ``*/`` closes it, as the engine does.
        if ch == "/" and i + 1 < length and sql[i + 1] == "*":
            chars[i] = "\x00"
            chars[i + 1] = "\x00"
            i += 2
            while i < length and not (sql[i] == "*" and i + 1 < length and sql[i + 1] == "/"):
                chars[i] = "\x00"
                i += 1
            if i < length:
                chars[i] = "\x00"
                chars[i + 1] = "\x00"
                i += 2
            continue

        # Single-quoted literal with ``''`` escaping.
        if ch == "'":
            chars[i] = "\x00"
            i += 1
            while i < length:
                if sql[i] == "'":
                    chars[i] = "\x00"
                    if i + 1 < length and sql[i + 1] == "'":
                        chars[i + 1] = "\x00"
                        i += 2
                        continue
                    i += 1
                    break
                chars[i] = "\x00"
                i += 1
            continue

        # Double-quoted spans: masked as a string (see the docstring on the
        # ANSI_QUOTES ambiguity).
        if ch == '"':
            chars[i] = "\x00"
            i += 1
            while i < length and sql[i] != '"':
                chars[i] = "\x00"
                i += 1
            if i < length:
                chars[i] = "\x00"
                i += 1
            continue

        # ``@stage`` reference: ``@name`` plus its ``.part.part`` path, which may
        # itself contain a ``default`` segment. Masked whole so no part of a stage
        # path is ever treated as a table reference.
        if ch == "@":
            chars[i] = "\x00"
            i += 1
            while i < length and (sql[i].isalnum() or sql[i] in "_-."):
                chars[i] = "\x00"
                i += 1
            continue

        i += 1

    return "".join(chars)


#: Owner-bound connection for a scheduled automation run, which has no session.
#: Set by the automation runner for one run; used only for the matching username.
_DELEGATED: contextvars.ContextVar[tuple[str, Any] | None] = contextvars.ContextVar(
    "nova_delegated_connection", default=None
)


@contextlib.contextmanager
def delegated_connection(username: str, connection: Any) -> Iterator[None]:
    token = _DELEGATED.set((username, connection))
    try:
        yield
    finally:
        _DELEGATED.reset(token)


def delegated_connection_for(username: str) -> Any | None:
    current = _DELEGATED.get()
    if current is None or current[0] != username:
        return None
    return current[1]


def delegated_username() -> str | None:
    current = _DELEGATED.get()
    return current[0] if current else None


def _mark_vertical(results: list[QueryResult], vertical: list[bool]) -> list[QueryResult]:
    """Mark the results of statements that ended with ``\\G``."""
    for result, is_vertical in zip(results, vertical, strict=False):
        result.vertical = is_vertical
    return results


def _refusal_status(exc: BaseException) -> str:
    """Audit status of a statement stopped before the engine.

    A statement waiting for the person to confirm it did not fail; history shows
    it as asked, not as an error.
    """
    return "CONFIRMATION_REQUIRED" if isinstance(exc, ConfirmationRequiredError) else "ERROR"



def _engine_catalog(repo: QueryRepository, context: ExecutionContext, password) -> CatalogProvider:
    """The binder's catalog from the engine this process runs governed SQL on."""
    from app.sql_frontend.engine import current_engine
    from app.sql_frontend.engine.starrocks import StarRocksEngine

    engine = current_engine()
    if isinstance(engine, StarRocksEngine):
        # Reads through this service's repository, as before the port existed.
        return StarRocksCatalogProvider(repo, context, password)
    return engine.catalog(context, password)


async def _engine_capabilities() -> EngineCapabilities:
    from app.sql_frontend.engine import current_engine

    return await current_engine().capabilities()


def _object_kind(table_type: object) -> str | None:
    """`SHOW FULL TABLES` names a view "VIEW" and a table "BASE TABLE"."""
    if not table_type:
        return None
    text = str(table_type).upper()
    if "MATERIALIZED" in text:
        return "materialized view"
    if "VIEW" in text:
        return "view"
    return "table"


class QueryService:
    """Orchestrates SQL execution with @stage dialect support."""

    def __init__(
        self,
        *,
        builders: AstBuilderRegistry | None = None,
        planner: SQLPlanner | None = None,
        catalog_provider_factory: Callable[..., CatalogProvider] | None = None,
        capability_resolver: Callable[[], Awaitable[EngineCapabilities]] | None = None,
    ) -> None:
        self._repo = QueryRepository()
        self._frontend = parse_statement_async
        self._builders = builders if builders is not None else ast_builders
        self._planner = planner if planner is not None else SQLPlanner()
        self._catalog_provider_factory = catalog_provider_factory or _engine_catalog
        self._capability_resolver = capability_resolver or _engine_capabilities

    @_observe_sql_execution
    async def execute(
        self,
        sql: str,
        username: str,
        encrypted_password: str,
        database: str | None = None,
        schema: str | None = None,
        role: str | None = None,
        max_rows: int | None = None,
        session_id: str | None = None,
        confirm_destructive: bool = False,
        file_id: str | None = None,
        connection: asyncmy.Connection | None = None,
        tenant: str = "default",
        security_context_version: int = 1,
        allow_stage_export: bool = False,
        row_sink: Any = None,
        client_transaction: bool = False,
        parameters: BoundParameters | None = None,
    ) -> QueryResult:
        """Execute SQL with full @stage dialect pipeline.

        Args:
            sql: The SQL statement to execute
            username: Authenticated username
            encrypted_password: Fernet-encrypted DB password from session
            database: Optional database context
            schema: Optional schema context

        Returns:
            QueryResult with columns, rows, metadata
        """
        worker_session = False
        if connection is None:
            delegated = delegated_connection_for(username)
            if delegated is not None:
                connection, encrypted_password = delegated, ""
                worker_session = True
        from app.sql_frontend.engine import current_engine

        provenance = current_dataset_query()
        native_dataset = provenance is not None and current_engine().binds_dataset_queries is True
        # Normalize LakeSpace's editor-friendly db.default.table notation to the
        # StarRocks-compatible db.table form before validation/execution.
        normalized_sql = sql if native_dataset else await run_sql_cpu(
            len(sql), self._normalize_default_schema_qualification, sql
        )

        try:
            await run_sql_cpu(
                len(normalized_sql),
                guard_user_statement,
                normalized_sql,
                confirm_destructive=confirm_destructive,
                allow_stage_export=allow_stage_export,
                check_confirmation=False,
            )
        except ForbiddenSQLError as exc:
            await self._audit_engine_result(
                status="ERROR",
                sql=sql,
                username=username,
                role=role,
                database=database,
                schema=schema,
                session_id=session_id,
                file_id=file_id,
                error_message=str(exc),
            )
            raise
        try:
            security = require_security_context(
                principal=username,
                active_role=role,
                database=database,
                session_id=session_id,
                security_context_version=security_context_version,
            )
        except SecurityContextError as exc:
            await self._audit_engine_result(
                status="ERROR",
                sql=sql,
                username=username,
                role=role,
                database=database,
                schema=schema,
                session_id=session_id,
                file_id=file_id,
                error_message=str(exc),
            )
            raise
        from app.core.metadata_scope import acting_as_sync

        with acting_as_sync(security):
            if native_dataset:
                assert provenance is not None
                status = "ERROR"
                try:
                    if (not worker_session or client_transaction or connection is None
                            or not role or type(max_rows) is not int
                            or not 1 <= max_rows <= 100_000):
                        raise SemanticError("Dataset execution requires a bounded caller session")
                    result = await self._repo.execute_as_user(
                        sql, username, "", database=database, role=role, max_rows=max_rows,
                        connected=connection, parameters=parameters, row_sink=row_sink,
                    )
                    if not result.error:
                        status = "SUCCESS"
                    return result
                finally:
                    await write_audit_log(
                        event_type="query", action="execute", status=status, object_type="dataset",
                        object_name=str(provenance.dataset_id), user_name=username,
                        active_role=role,
                        session_id=session_id, security_context_version=security_context_version,
                        database_name=database, schema_name=schema, sql_text=provenance.label,
                    )
            from app.modules.query import native
            from app.sql_frontend.engine import current_engine as _engine

            async def app_pipeline() -> QueryResult:
                return await self._execute_planned(
                    sql=sql, normalized_sql=normalized_sql, username=username,
                    encrypted_password=encrypted_password, database=database, schema=schema,
                    role=role, max_rows=max_rows, session_id=session_id, file_id=file_id,
                    tenant=tenant, security_context_version=security_context_version,
                    connection=connection, confirm_destructive=confirm_destructive,
                    allow_stage_export=allow_stage_export, row_sink=row_sink,
                    client_transaction=client_transaction, parameters=parameters,
                    worker_session=worker_session,
                )

            if _engine().analyzes_statements and native.is_ml_statement(normalized_sql):
                return await native.refuse_ml_syntax(
                    sql, username=username, role=role, database=database,
                    session_id=session_id, file_id=file_id,
                )
            if _engine().analyzes_statements:
                # W5 R11: the gateway parses; the app runs only what it owns.
                async with native.caller_session(
                    username, security, database, connection,
                ) as session:
                    return await native.run_statement(
                        normalized_sql, session=session, security=security,
                        database=database, schema=schema, role=role, max_rows=max_rows,
                        session_id=session_id, file_id=file_id,
                        confirm_destructive=confirm_destructive,
                        allow_stage_export=allow_stage_export, row_sink=row_sink,
                        parameters=parameters, transaction_active=client_transaction, tenant=tenant,
                    )
            return await app_pipeline()



    async def _execute_planned(
        self,
        *,
        sql: str,
        normalized_sql: str,
        username: str,
        encrypted_password: str,
        database: str | None,
        schema: str | None,
        role: str | None,
        max_rows: int | None,
        session_id: str | None,
        file_id: str | None,
        tenant: str,
        security_context_version: int,
        connection: Any,
        confirm_destructive: bool,
        allow_stage_export: bool,
        row_sink: Any,
        client_transaction: bool,
        parameters: BoundParameters | None,
        worker_session: bool,
    ) -> QueryResult:
        """Parse, bind, plan and run one statement with the app's SQL frontend.

        StarRocks runs every statement here until W5 step 11. On LakeSpace only
        the statements the app still owns come here (``app.modules.query.native``).
        """
        context = ExecutionContext(
            username=username,
            encrypted_password=encrypted_password,
            database=database,
            schema=schema,
            role=role,
            max_rows=max_rows,
            session_id=session_id,
            file_id=file_id,
            tenant=tenant,
            security_context_version=security_context_version,
            connection=connection,
            confirm_destructive=confirm_destructive,
            allow_stage_export=allow_stage_export,
            row_sink=row_sink,
            # Inside a client's explicit engine transaction the session already
            # holds its role and database (the engine refuses SET ROLE there),
            # and statements are audited as executed, not yet committed.
            engine_session_prepared=client_transaction,
            transaction_active=client_transaction,
            parameters=parameters,
        )
        try:
            size = len(normalized_sql)
            parts = await run_sql_cpu(size, split_sql_statements, normalized_sql)
            if len(parts) > 1:
                # Direct single-result callers still receive a confirmation refusal.
                for item in parts:
                    candidate = self._builders.build(await self._frontend(item))
                    analysis = self._planner.preflight(candidate)
                    if analysis.requires_confirmation and not confirm_destructive:
                        raise ConfirmationRequiredError(
                            analysis.effects, analysis.statement_kind
                        )
            parsed = await self._frontend(normalized_sql, original_sql=sql)
            statement = await run_sql_cpu(size, self._builders.build, parsed)
            context.statements[0] = statement
            if type(parsed.statement_context).__name__ == "SetStatementContext":
                # Profile capture toggles enable_profile around a statement;
                # around a SET it would undo the caller's own setting.
                from app.modules.query_autopilot.telemetry import EXECUTION

                current = EXECUTION.get()
                if current is not None:
                    current.capture_profile = False
            if parameters is not None:
                from app.sql_frontend.parameters import parameter_slots

                if client_transaction or (connection is not None and not worker_session):
                    raise SemanticError("Bound queries require a managed session")
                if type(max_rows) is not int or not 1 <= max_rows <= 100_000:
                    raise SemanticError("Bound queries require a bounded result limit")
                await run_sql_cpu(size, parameter_slots, parsed, parameters.specs)
            binder = Binder(
                self._catalog_provider_factory(
                    self._repo, context, lambda: session_password(encrypted_password)
                )
            )
            planning = PlanningContext(
                database=database,
                schema=schema,
                binder=binder,
                capabilities=await self._capability_resolver(),
                confirm_destructive=confirm_destructive,
                parameter_specs=parameters.specs if parameters is not None else (),
            )
            from app.sql_frontend.binding.relations import RelationBinder

            context.capabilities = planning.capabilities
            context.binder = binder
            planning.relation_binder = RelationBinder(
                binder,
                database=database,
                stage_schema=self._adapters().stage_schema_provider(context),
            )
            try:
                analysis, plan, bound = await run_sql_cpu(
                    size, self._plan_without_awaiting, statement, planning
                )
            except NeedsEventLoop:
                analysis = self._planner.preflight(statement)
                plan = await self._planner.plan(statement, planning)
                bound = self._planner.preflight(statement)
            if not bound.effects.includes(plan.effects) or (
                plan.requires_confirmation and not bound.requires_confirmation
            ):
                raise SemanticError("Execution plan exceeds declared semantic effects")
            if plan.requires_confirmation and not confirm_destructive:
                raise ConfirmationRequiredError(plan.effects, type(statement).__name__)
            context.validated = planning.validated
        except (ValueError, AccessControlError, ForbiddenSQLError) as exc:
            await self._audit_engine_result(
                status=_refusal_status(exc),
                sql=sql,
                username=username,
                role=role,
                database=database,
                schema=schema,
                session_id=session_id,
                file_id=file_id,
                error_message=_redact_error_message(str(exc)),
            )
            if isinstance(exc, (AccessControlError, ForbiddenSQLError)):
                raise
            failure = QueryResult(
                original_sql=sql,
                executed_sql=normalized_sql,
                error=_redact_error_message(str(exc)),
                error_code=getattr(exc, "code", "semantic_error"),
            )
            if context.statements:
                statement = context.statements[0]
                analysis = self._planner.preflight(statement)
                failure.statement_kind = analysis.statement_kind
                failure.effects = asdict(analysis.effects)
                failure.destructive = analysis.requires_confirmation
            return failure
        try:
            result = await self._adapters().executor().execute(plan, context)
        except SemanticError as exc:
            await self._audit_engine_result(
                status="ERROR",
                sql=sql,
                username=username,
                role=role,
                database=database,
                schema=schema,
                session_id=session_id,
                file_id=file_id,
                error_message=_redact_error_message(str(exc)),
            )
            raise
        result.destructive = plan.requires_confirmation
        result.statement_kind = type(statement).__name__
        result.effects = asdict(plan.effects)
        if result.error and not result.error_code:
            # Every failure carries a stable code; a handler that did not
            # name a more specific one reports a failure while running.
            result.error_code = "execution_error"
        return result

    def _adapters(self):
        return FeatureAdapters(
            self,
            audit=write_audit_log,
            decrypt=session_password,
            task_repository=task_orchestration_repository,
            set_flag=set_must_change_password,
            check_stage_access=check_stage_access,
            get_storage_connection=require_storage_connection,
            resolve_storage_credentials=resolve_storage_credentials,
        )

    async def _audit_secret_resolutions(self, *, username: str) -> None:
        """Persist the auditable *facts* of any secret reference resolved above.

        ``resolve_secret_reference`` is synchronous and runs during SQL
        preparation, so it buffers one ``SecretResolutionRecord`` per attempt
        (provider + reference + success) instead of awaiting the audit writer.
        This drains that buffer and records each fact.

        A row is written for the **fact**, never the value: ``object_name`` is
        the reference and ``error_message`` (on failure) the exception type.
        Best-effort, like the pre-engine refusal audit: an audit outage must not
        turn a resolvable stage query into an error.

        No-op when no reference was configured, so the ``lakespace.yaml``-only path
        writes exactly the rows it wrote before.
        """
        facts = drain_secret_resolution_facts()
        for fact in facts:
            try:
                await write_audit_log(
                    event_type="secret_fetch",
                    user_name=username,
                    action="resolve",
                    object_type="secret_reference",
                    object_name=fact.reference,
                    status="SUCCESS" if fact.succeeded else "ERROR",
                    error_message=fact.error_type or None,
                )
            except Exception:
                logger.exception("failed to audit a secret reference resolution; continuing")

    async def _audit_engine_result(
        self,
        *,
        status: str,
        sql: str,
        username: str,
        role: str | None,
        database: str | None,
        schema: str | None,
        session_id: str | None,
        file_id: str | None,
        error_message: str,
    ) -> None:
        """Record a statement that never reached the engine.

        The two paths that use this — the guard refusing a statement and the
        ``@stage`` translation failing — both return or raise *before* the
        repository call, so the success/exception audit pair further down
        ``execute`` never runs for them. Without this, a refused
        ``DROP ROLE ACCOUNTADMIN`` left no row at all: audit showed engine
        failures as ``status=ERROR`` and pre-engine refusals as nothing, so the
        absence of an ERROR row did not mean the absence of a failed attempt.

        ``rewritten_sql`` is passed explicitly as ``None``: nothing was
        executed, so there is no rewritten form to report. Passing it rather
        than omitting it keeps the row's shape identical to every other query
        row, which is what a consumer selecting the column expects.

        The write is **best-effort**. It runs on the failure path, so a failure
        to *record* a refusal must not replace the refusal: without the guard a
        broken audit sink would turn a precise "ACCOUNTADMIN role cannot be
        dropped" into an unrelated pool error, and the client would lose the
        reason its statement was rejected. The caller re-raises the original
        exception regardless.
        """
        try:
            await write_audit_log(
                event_type="query",
                user_name=username,
                action="execute",
                object_type="sql",
                object_name=(database or "") if database else "workspace",
                status=status,
                sql_text=_redact_error_message(redact_user_variable_text(sql)),
                rewritten_sql=None,
                error_message=_redact_error_message(error_message),
                session_id=session_id,
                file_id=file_id,
                database_name=database,
                schema_name=schema,
                active_role=role,
            )
        except Exception:
            logger.exception(
                "Could not write the audit row for a pre-engine rejection (user=%r)", username
            )

    def _plan_without_awaiting(self, statement, planning: PlanningContext):
        """Analyse and plan one statement as plain CPU work.

        Returns the analysis before planning, the plan, and the analysis after
        it. Raises ``NeedsEventLoop`` if a planner has to wait for something.
        """
        analysis = self._planner.preflight(statement)
        plan = run_without_awaiting(lambda: self._planner.plan(statement, planning))
        return analysis, plan, self._planner.preflight(statement)

    def _preflight_parsed(self, parsed):
        """Build one parsed statement and analyse it before anything executes."""
        statement = self._builders.build(parsed)
        return statement, self._planner.preflight(statement)

    @staticmethod
    def _guarded(stmt_sql: str, normalize, allow_stage_export: bool) -> str:
        """Normalise one statement and run it past the SQL guard."""
        normalized = normalize(stmt_sql)
        guard_user_statement(
            normalized, allow_stage_export=allow_stage_export, check_confirmation=False
        )
        return normalized

    async def preflight_script(
        self,
        statements: list[str],
        *,
        username: str,
        database: str | None = None,
        schema: str | None = None,
        role: str | None = None,
        session_id: str | None = None,
        allow_stage_export: bool = False,
        gateway_session: EngineSession | None = None,
    ) -> QueryResult | None:
        """Refuse a script before any of its statements runs.

        Applies the guard, syntax, semantic and pure validation checks of
        ``execute_statements`` to every statement and returns the first
        refusal (audited), or ``None``. Callers that run statements one at a
        time (the MySQL proxy, which applies session changes between them) use
        this so a later invalid statement still stops the script before effects.
        """
        stmt_sql = ""
        analysis = None
        # A USE earlier in the script is the context of the statements after
        # it, exactly as it will be when they run.
        context_database, context_schema = database, schema
        with parsing_scope():
            try:
                for stmt_sql in statements:
                    analysis = None
                    if gateway_session is not None:
                        from app.common.sql_guard import guard_sql
                        from app.sql_frontend.analysis.semantics import confirmation_policy

                        await run_sql_cpu(
                            len(stmt_sql), guard_sql, stmt_sql,
                            allow_stage_export=allow_stage_export,
                        )
                        try:
                            checked = await gateway_session.analyze(stmt_sql)
                        except Exception:
                            raise SemanticError("Engine preflight is unavailable") from None
                        if checked.error or len(checked.statements) != 1:
                            raise SemanticError("The engine refused the SQL statement")
                        item = checked.statements[0]
                        analysis = Analysis(
                            item.effects, confirmation_policy(item.effects), item.kind
                        )
                        if item.error:
                            raise SemanticError("The engine refused the SQL statement")
                        continue
                    normalized = await run_sql_cpu(
                        len(stmt_sql),
                        self._guarded,
                        stmt_sql,
                        self._normalize_default_schema_qualification,
                        allow_stage_export,
                    )
                    parsed = await self._frontend(normalized, original_sql=stmt_sql)
                    # Recorded before validation, so a statement refused by it
                    # still reports its own kind and effects.
                    statement, analysis = await run_sql_cpu(
                        len(stmt_sql), self._preflight_parsed, parsed
                    )
                    await run_sql_cpu(
                        len(stmt_sql),
                        self._planner.semantics.validate_preflight,
                        statement,
                        PlanningContext(database=context_database, schema=context_schema),
                    )
                    context_database, context_schema = _context_after(
                        stmt_sql, context_database, context_schema
                    )
            except (ValueError, AccessControlError, ForbiddenSQLError) as exc:
                await self._audit_engine_result(
                    status=_refusal_status(exc),
                    sql=stmt_sql,
                    username=username,
                    role=role,
                    database=database,
                    schema=schema,
                    session_id=session_id,
                    file_id=None,
                    error_message=_redact_error_message(str(exc)),
                )
                return self._error_result(stmt_sql, exc, analysis)
        return None

    async def execute_statements(
        self,
        sql: str,
        username: str,
        encrypted_password: str,
        database: str | None = None,
        schema: str | None = None,
        role: str | None = None,
        max_rows: int | None = None,
        session_id: str | None = None,
        confirm_destructive: bool = False,
        file_id: str | None = None,
        connection: asyncmy.Connection | None = None,
        tenant: str = "default",
        security_context_version: int = 1,
        allow_stage_export: bool = False,
        source: str = "internal",
        row_sink: Any = None,
        client_transaction: bool = False,
    ) -> list[QueryResult]:
        """Split SQL into statements and execute each sequentially.

        Stops on first error — returns results collected so far plus an error result.
        """
        statements = await run_sql_cpu(len(sql), split_sql_statements, sql)
        # A ``\G`` (the MySQL client's vertical terminator) ends a statement;
        # the engine never sees it and the worksheet shows that result vertically.
        statements, vertical = split_vertical_script(statements)
        if not statements:
            return [
                QueryResult(
                    original_sql=sql,
                    warnings=["Empty SQL"],
                    error="Empty SQL",
                    error_code="syntax_error",
                )
            ]

        from app.sql_frontend.engine import current_engine

        if current_engine().analyzes_statements:
            return _mark_vertical(await self._execute_script_natively(
                statements, username=username, encrypted_password=encrypted_password,
                database=database, schema=schema, role=role, max_rows=max_rows,
                session_id=session_id, confirm_destructive=confirm_destructive,
                file_id=file_id, connection=connection, tenant=tenant,
                security_context_version=security_context_version,
                allow_stage_export=allow_stage_export, source=source, row_sink=row_sink,
                client_transaction=client_transaction,
            ), vertical)
        # Without a held connection each statement gets its own connection, so a
        # transaction or session setting would not reach the statements after it.
        # A worksheet script that needs one holds a connection for the whole run.
        per_statement_session = connection is None and delegated_connection_for(username) is None
        with parsing_scope():
            analyses: list[Analysis] = []
            sessions: list[SessionStatement] = []
            analysis = None
            try:
                from app.sql_frontend.analysis.effects import PlanEffects

                script_effects = PlanEffects()
                confirmation_statement = None
                # A USE earlier in the script is the context of the statements
                # after it, exactly as it will be when they run.
                context_database, context_schema = database, schema
                for stmt_sql in statements:
                    analysis = None
                    normalized = await run_sql_cpu(
                        len(stmt_sql),
                        self._guarded,
                        stmt_sql,
                        self._normalize_default_schema_qualification,
                        allow_stage_export,
                    )
                    parsed = await self._frontend(normalized, original_sql=stmt_sql)
                    # Recorded before validation, so a statement refused by it
                    # still reports its own kind and effects.
                    statement, analysis = await run_sql_cpu(
                        len(stmt_sql), self._preflight_parsed, parsed
                    )
                    analyses.append(analysis)
                    await run_sql_cpu(
                        len(stmt_sql),
                        self._planner.semantics.validate_preflight,
                        statement,
                        PlanningContext(database=context_database, schema=context_schema),
                    )
                    context_database, context_schema = _context_after(
                        stmt_sql, context_database, context_schema
                    )
                    if per_statement_session:
                        sessions.append(session_statement(statement))
                    script_effects |= analysis.effects
                    if analysis.requires_confirmation and confirmation_statement is None:
                        confirmation_statement = (stmt_sql, analysis.statement_kind)
                if confirmation_statement and not confirm_destructive:
                    stmt_sql, kind = confirmation_statement
                    raise ConfirmationRequiredError(
                        script_effects, "script" if len(statements) > 1 else kind
                    )
            except (ValueError, AccessControlError, ForbiddenSQLError) as exc:
                await self._audit_engine_result(
                    status=_refusal_status(exc),
                    sql=stmt_sql,
                    username=username,
                    role=role,
                    database=database,
                    schema=schema,
                    session_id=session_id,
                    file_id=file_id,
                    error_message=_redact_error_message(str(exc)),
                )
                return [self._error_result(stmt_sql, exc, analysis)]

            metric_source = source if source in {"web", "mysql_proxy", "internal"} else "internal"
            notices: list[str] = []
            if per_statement_session:
                held, notices = await self._held_run(
                    statements,
                    sessions,
                    username=username,
                    encrypted_password=encrypted_password,
                    database=database,
                    schema=schema,
                    role=role,
                    max_rows=max_rows,
                    session_id=session_id,
                    confirm_destructive=confirm_destructive,
                    file_id=file_id,
                    tenant=tenant,
                    security_context_version=security_context_version,
                    allow_stage_export=allow_stage_export,
                    metric_source=metric_source,
                )
                if held is not None:
                    return _mark_vertical(held, vertical)
            results: list[QueryResult] = []
            for stmt_sql, analysis in zip(statements, analyses, strict=True):
                metric_token = SQL_SOURCE.set(metric_source)
                try:
                    result = await self.execute(
                        tenant=tenant,
                        security_context_version=security_context_version,
                        sql=stmt_sql,
                        username=username,
                        encrypted_password=encrypted_password,
                        database=database,
                        schema=schema,
                        role=role,
                        max_rows=max_rows,
                        session_id=session_id,
                        confirm_destructive=confirm_destructive,
                        allow_stage_export=allow_stage_export,
                        file_id=file_id,
                        connection=connection,
                        **({"row_sink": row_sink} if row_sink is not None else {}),
                        client_transaction=client_transaction,
                    )
                    results.append(result)
                    if result.error:
                        break
                    if connection is None:
                        # Each statement here gets its own pooled connection, so
                        # a script's USE / SET CATALOG is carried forward as the
                        # context of the statements after it, as the proxy does
                        # on its session.
                        database, schema = _context_after(stmt_sql, database, schema)
                except Exception as exc:
                    # Return error result for this statement and stop.
                    #
                    # ``error`` is the explicit failure marker the router reads;
                    # ``warnings`` keeps carrying the message for the operator.
                    # Setting only ``warnings`` is what made this path depend on a
                    # shape-based guess downstream.
                    error_result = self._error_result(stmt_sql, exc, analysis)
                    results.append(error_result)
                    break
                finally:
                    SQL_SOURCE.reset(metric_token)
            if results and notices:
                results[0].warnings[:0] = notices
            return _mark_vertical(results, vertical)

    async def _execute_script_natively(
        self,
        statements: list[str],
        *,
        username: str,
        encrypted_password: str,
        database: str | None,
        schema: str | None,
        role: str | None,
        max_rows: int | None,
        session_id: str | None,
        confirm_destructive: bool,
        file_id: str | None,
        connection: Any,
        tenant: str,
        security_context_version: int,
        allow_stage_export: bool,
        source: str,
        row_sink: Any,
        client_transaction: bool,
    ) -> list[QueryResult]:
        """A script on LakeSpace (W5 R11): one caller session holds it.

        Every statement passes the guard and the gateway's analysis before any
        runs, and a destructive one asks for confirmation for the whole script.
        The statements then run in order on the same session, so a ``USE``,
        ``ALTER SESSION`` or transaction reaches the statements after it. The
        first failure stops the script.
        """
        from app.common.sql_guard import guard_sql
        from app.modules.query import native

        security = require_security_context(
            principal=username, active_role=role, database=database,
            session_id=session_id, security_context_version=security_context_version,
        )
        stmt_sql = statements[0]
        async with native.caller_session(username, security, database, connection) as session:
            try:
                for stmt_sql in statements:
                    await run_sql_cpu(
                        len(stmt_sql), guard_sql, stmt_sql, allow_stage_export=allow_stage_export,
                    )
                effects, confirmation, refusal = await native.script_effects(statements, session)
                if refusal is not None:
                    stmt_sql, error = refusal
                    raise SemanticError(error if isinstance(error, str) else error.message)
                if confirmation is not None and not confirm_destructive:
                    stmt_sql, kind = confirmation
                    raise ConfirmationRequiredError(
                        effects, "script" if len(statements) > 1 else kind
                    )
            except (ValueError, AccessControlError, ForbiddenSQLError) as exc:
                await self._audit_engine_result(
                    status=_refusal_status(exc), sql=stmt_sql, username=username, role=role,
                    database=database, schema=schema, session_id=session_id, file_id=file_id,
                    error_message=_redact_error_message(str(exc)),
                )
                return [self._error_result(stmt_sql, exc)]
            metric_source = source if source in {"web", "mysql_proxy", "internal"} else "internal"
            results: list[QueryResult] = []
            for stmt_sql in statements:
                metric_token = SQL_SOURCE.set(metric_source)
                try:
                    result = await self.execute(
                        tenant=tenant, security_context_version=security_context_version,
                        sql=stmt_sql, username=username, encrypted_password=encrypted_password,
                        database=database, schema=schema, role=role, max_rows=max_rows,
                        session_id=session_id, confirm_destructive=confirm_destructive,
                        allow_stage_export=allow_stage_export, file_id=file_id,
                        connection=session,
                        **({"row_sink": row_sink} if row_sink is not None else {}),
                        client_transaction=client_transaction,
                    )
                    results.append(result)
                    if result.error:
                        break
                except Exception as exc:
                    results.append(self._error_result(stmt_sql, exc))
                    break
                finally:
                    SQL_SOURCE.reset(metric_token)
            if results and file_id:
                from app.modules.query.worksheet_session import discard_state

                notices = await discard_state(session_id=session_id, file_id=file_id)
                results[0].warnings[:0] = notices
            return results

    async def _held_run(
        self,
        statements: list[str],
        sessions: list[SessionStatement],
        *,
        username: str,
        encrypted_password: str,
        session_id: str | None,
        file_id: str | None,
        role: str | None,
        security_context_version: int,
        **request: Any,
    ) -> tuple[list[QueryResult] | None, list[str]]:
        """Run a worksheet script on one held connection when it needs a session.

        Returns ``None`` results when the script runs statement by statement as
        before: it has no session statement and the worksheet remembers no
        settings. The notices are for the first result of that run.
        """
        from app.modules.query.worksheet_session import HeldRun, load_state

        state, notices = await load_state(
            session_id=session_id,
            file_id=file_id,
            principal=username,
            role=role,
            security_context_version=security_context_version,
        )
        if state is None and not any(session.needs_session for session in sessions):
            return None, notices
        if not session_can_connect(encrypted_password):
            # No credentials to open a connection as the caller: refuse rather
            # than report a setting or transaction that would not hold.
            for stmt_sql, session in zip(statements, sessions, strict=True):
                if session.needs_session:
                    message = (
                        SESSION_SETTINGS_UNAVAILABLE
                        if session.kind == "set"
                        else TRANSACTIONS_UNAVAILABLE
                    )
                    error = CapabilityUnsupportedError(message)
                    await self._audit_engine_result(
                        status="ERROR", sql=stmt_sql, username=username, role=role,
                        database=request.get("database"), schema=request.get("schema"),
                        session_id=session_id, file_id=file_id, error_message=message,
                    )
                    return [self._error_result(stmt_sql, error)], []
            return None, notices
        results = await HeldRun(
            service=self,
            statements=statements,
            sessions=sessions,
            username=username,
            encrypted_password=encrypted_password,
            session_id=session_id,
            file_id=file_id,
            role=role,
            security_context_version=security_context_version,
            context_after=_context_after,
            error_result=self._error_result,
            audit=write_audit_log,
            state=state,
            notices=notices,
            **request,
        ).run()
        return results, []

    @staticmethod
    def _error_result(sql: str, exc: Exception, analysis: Analysis | None = None) -> QueryResult:
        confirmation = isinstance(exc, ConfirmationRequiredError)
        return QueryResult(
            original_sql=sql,
            executed_sql="",
            error=_redact_error_message(str(exc)),
            warnings=[_redact_error_message(str(exc))],
            destructive=confirmation or bool(analysis and analysis.requires_confirmation),
            needs_confirmation=confirmation,
            error_code=getattr(
                exc,
                "code",
                "security_rejection" if isinstance(exc, ForbiddenSQLError) else "execution_error",
            ),
            statement_kind=getattr(exc, "statement_kind", None)
            or (analysis.statement_kind if analysis else None),
            effects=asdict(exc.effects)
            if isinstance(exc, ConfirmationRequiredError)
            else asdict(analysis.effects)
            if analysis
            else None,
            execution_failure=getattr(exc, "execution_failure", None),
            engine_error_code=getattr(exc, "engine_code", None),
        )

    async def get_history(
        self,
        *,
        username: str,
        file_id: str | None = None,
        status: str | None = None,
        limit: int = 50,
        offset: int = 0,
        search: str | None = None,
        database_name: str | None = None,
        date_from: str | None = None,
        date_to: str | None = None,
        min_duration_ms: int | None = None,
        files_only: bool = False,
    ) -> dict:
        """Retrieve query execution history from AUDIT_LOG."""
        selection = audit_filter(
            event_type="query", user_name=username, file_id=file_id or None,
            status=status.upper() if status else None, sql_contains=search or None,
            database_name=database_name or None, since=date_from or None,
            through=date_to or None, min_duration_ms=min_duration_ms,
            file_present=files_only,
        )
        columns = (
            "log_id", "query_id", "event_time", "user_name", "object_name", "action",
            "sql_text", "status", "duration_ms", "rows_affected", "error_message",
            "file_id", "database_name", "schema_name", "session_id", "active_role",
        )
        async with scoped_transaction(read_only=True) as scope:
            reader = AuditReader(scope.connection)
            total = await reader.count(selection)
            items = await reader.events(selection, columns, limit=limit, offset=offset)
        for item in items:
            for field in ("log_id", "event_time"):
                item[field] = str(item[field]) if item[field] is not None else ""
            for field in ("query_id", "user_name", "object_name", "action", "sql_text", "status"):
                item[field] = item[field] or ""
        return {"items": items, "total": total}

    async def get_history_stats(
        self,
        *,
        username: str,
        file_id: str | None = None,
        status: str | None = None,
        search: str | None = None,
        database_name: str | None = None,
        date_from: str | None = None,
        date_to: str | None = None,
        min_duration_ms: int | None = None,
    ) -> dict:
        """Return aggregate statistics for query execution history."""
        selection = audit_filter(
            event_type="query", user_name=username, file_id=file_id or None,
            status=status.upper() if status else None, sql_contains=search or None,
            database_name=database_name or None, since=date_from or None,
            through=date_to or None, min_duration_ms=min_duration_ms,
        )
        async with scoped_transaction(read_only=True) as scope:
            summary = await AuditReader(scope.connection).summary(selection)
        total = int(summary["total"])
        errors = int(summary["error_count"])
        return {
            "total": total,
            "avg_duration_ms": summary["avg_duration_ms"],
            "error_count": errors,
            "success_count": int(summary["success_count"]),
            "error_rate": errors / total if total else 0.0,
        }

    async def explain(
        self,
        sql: str,
        username: str,
        encrypted_password: str,
        database: str | None = None,
        role: str | None = None,
        schema: str | None = None,
    ) -> QueryResult:
        """Get EXPLAIN plan for a SQL statement.

        Translates @stage references first, then runs EXPLAIN.

        The signal path is the mirror of ``execute()``'s and leaks the same way:
        the translation injects real storage credentials. The statement handed
        to the engine therefore keeps them (EXPLAIN has to plan against a real
        path and real credentials), while ``QueryResult`` replaces the values
        with ``***`` before the result — the only object the router serialises
        into the HTTP body — can leave this method.
        """
        from app.sql_frontend.engine import current_engine

        # On the LakeSpace engine the gateway's analysis of the EXPLAIN decides
        # (W5 R11); only StarRocks preflights the statement with the app grammar.
        guard_user_statement(
            self._normalize_default_schema_qualification(sql),
            check_confirmation=not current_engine().analyzes_statements,
        )
        result = await self.execute(
            sql=sql if re.match(r"^\s*EXPLAIN\b", sql, re.IGNORECASE) else "EXPLAIN " + sql,
            username=username,
            encrypted_password=encrypted_password,
            database=database,
            schema=schema,
            role=role,
        )
        result.original_sql = redact_for_output(sql)
        if not result.error:
            result.warnings = []
        return result

    async def get_context(
        self,
        username: str,
        encrypted_password: str,
        active_role: str | None = None,
        *,
        session_id: str | None = None,
        security_context_version: int = 1,
    ) -> dict:
        from app.common.preference_store import read_values
        from app.modules.access_control.security_context import SecurityContext

        password = session_password(encrypted_password)
        if not active_role:
            raise ValueError("Query context requires an explicit active role")
        databases = await self._list_user_databases(username, password, active_role)
        actor = SecurityContext(
            principal=username,
            active_role=active_role,
            session_id=session_id,
            security_context_version=security_context_version,
        )
        pref_map = await read_values(
            actor,
            username,
            ["workspace.last_database", "workspace.last_schema", "workspace.last_role"],
        )
        roles = await self._get_roles(username, password)
        default_db = pref_map.get("workspace.last_database") or (
            databases[0] if databases else None
        )
        schemas = await self.list_schemas(
            database=default_db, username=username, password=password, role=active_role
        )
        # The session's active role wins over the persisted ``last_role`` pref:
        # the UI treats the bottom-left switcher as the one active role, and the
        # engine executes under exactly that role, so the context must not
        # advertise a different one. Missing role state fails at the request
        # boundary; role ordering never determines authorization.
        context_role = active_role
        return {
            "roles": roles,
            "databases": databases,
            "schemas": schemas,
            "defaults": {
                "database": default_db,
                "schema": pref_map.get("workspace.last_schema")
                or (schemas[0] if schemas else None),
                "role": context_role,
            },
        }

    async def get_completions(
        self,
        *,
        username: str,
        encrypted_password: str,
        kind: str,
        prefix: str = "",
        database: str | None = None,
        schema: str | None = None,
        role: str | None = None,
        table: str | None = None,
        stage: str | None = None,
        folder: str | None = None,
    ) -> dict:
        password = session_password(encrypted_password)
        if kind == "role":
            items = await self._get_roles(username, password)
            return {"items": self._filter_strings(items, prefix, "role")}
        if kind == "database":
            items = await self._list_user_databases(username, password, role)
            return {"items": self._filter_strings(items, prefix, "database")}
        if kind == "schema":
            items = await self.list_schemas(
                database, username=username, password=password, role=role
            )
            return {"items": self._filter_strings(items, prefix, "schema")}
        if kind == "column" and table and database:
            columns = await self._list_columns(username, password, database, table, role)
            return {"items": self._filter_described(columns, prefix, "column")}
        if kind == "stage":
            if not database:
                return {"items": []}
            stages = await self._list_stages(
                database, schema=schema, username=username, password=password, role=role
            )
            return {"items": self._stage_completion_items(stages, prefix)}
        if kind == "stage_file" and stage:
            if not database:
                return {"items": []}
            rows = await self._list_stage_files(
                stage,
                database,
                folder=folder,
                schema=schema,
                username=username,
                password=password,
                role=role,
            )
            return {"items": self._stage_file_completion_items(rows, prefix)}

        objects = await self._list_objects(username, password, database, role)
        return {"items": self._filter_described(objects, prefix, "object")}

    async def list_schemas(
        self,
        database: str | None,
        *,
        username: str,
        password: str,
        role: str | None = None,
    ) -> list[str]:
        if not database:
            return ["default"]
        stage_schemas = sorted(
            {
                row["schema_name"]
                for row in await _stage_identities(database, username, role)
                if row["schema_name"]
            }
        )
        schemas = []
        for schema_name in stage_schemas:
            try:
                await check_stage_access(
                    {"database_name": database, "schema_name": schema_name},
                    action="read",
                    username=username,
                    password=password,
                    active_role=role,
                )
            except ValueError:
                continue
            schemas.append(schema_name)
        return schemas or ["default"]

    async def _resolve_stage_refs(self, parsed, **kwargs):
        return await self._adapters()._resolve_stage_refs(parsed, **kwargs)

    async def _detect_csv_params(self, parsed, stage_configs):
        return await self._adapters()._detect_csv_params(parsed, stage_configs)

    async def _list_user_databases(
        self,
        username: str,
        password: str,
        role: str | None = None,
    ) -> list[str]:
        result = await self._repo.execute_as_user(
            sql="SHOW DATABASES",
            username=username,
            password=password,
            role=role,
        )
        return [
            row[0]
            for row in result.rows
            if row and row[0] not in ("_statistics_", "information_schema", "sys")
        ]

    async def _get_roles(self, username: str, password: str) -> list[str]:
        from app.modules.auth.service import auth_service

        return await auth_service.get_user_roles(username, password)

    async def _list_objects(
        self,
        username: str,
        password: str,
        database: str | None,
        role: str | None,
    ) -> list[tuple[str, str | None]]:
        """Each object the role can see, with "table" or "view" as its detail."""
        if not database:
            return []
        try:
            tables = await self._repo.execute_as_user(
                sql=f"SHOW FULL TABLES FROM `{database}`",
                username=username,
                password=password,
                role=role,
                database=database,
            )
        except Exception:
            # A catalog without the table type: names only, as before.
            tables = await self._repo.execute_as_user(
                sql=f"SHOW TABLES FROM `{database}`",
                username=username,
                password=password,
                role=role,
                database=database,
            )
        return [(row[0], _object_kind(row[1] if len(row) > 1 else None)) for row in tables.rows]

    async def _list_columns(
        self,
        username: str,
        password: str,
        database: str,
        table: str,
        role: str | None,
    ) -> list[tuple[str, str | None]]:
        """Each column with its SQL type (`DECIMAL(18,2)`) as its detail."""
        result = await self._repo.execute_as_user(
            sql=f"DESC `{database}`.`{table}`",
            username=username,
            password=password,
            role=role,
            database=database,
        )
        return [
            (row[0], str(row[1]).upper() if len(row) > 1 and row[1] else None)
            for row in result.rows
        ]

    async def _list_stages(
        self,
        database: str,
        *,
        schema: str | None,
        username: str,
        password: str,
        role: str | None,
    ) -> list[str]:
        rows = sorted(
            await _stage_identities(database, username, role),
            key=lambda row: (row["name"], row["id"]),
        )
        names = []
        for name, schema_name in ((row["name"], row["schema_name"]) for row in rows):
            if schema and schema_name != schema:
                continue
            try:
                await check_stage_access(
                    {"database_name": database, "schema_name": schema_name},
                    action="read",
                    username=username,
                    password=password,
                    active_role=role,
                )
            except ValueError:
                continue
            names.append(name)
        return list(dict.fromkeys(names))

    async def _list_stage_files(
        self,
        stage_name: str,
        database: str,
        folder: str | None = None,
        *,
        schema: str | None,
        username: str,
        password: str,
        role: str | None,
    ) -> list[dict]:
        from app.modules.stages.service import caller_actor, stage_service

        rows = await _stage_identities(database, username, role, name=stage_name, schema=schema)
        if len(rows) != 1:
            return []
        try:
            await check_stage_access(
                {"database_name": database, "schema_name": rows[0]["schema_name"]},
                action="read",
                username=username,
                password=password,
                active_role=role,
            )
            # The gateway allowed the schema; the registration's payload is read
            # under that scope before its storage connection is used.
            stage = await stage_service.get_stage(rows[0]["id"], caller_actor(username, role))
        except ValueError:
            return []
        if stage is None:
            return []
        storage_prefix = folder.replace(".", "/") if folder else ""
        return await stage_service.list_files(stage, prefix=storage_prefix)

    @staticmethod
    def _filter_strings(items: list[str], prefix: str, item_type: str) -> list[dict]:
        lowered = prefix.lower()
        filtered = [item for item in items if item.lower().startswith(lowered)]
        return [{"label": item, "type": item_type} for item in filtered[:50]]

    @staticmethod
    def _filter_described(
        items: list[tuple[str, str | None]], prefix: str, item_type: str
    ) -> list[dict]:
        lowered = prefix.lower()
        filtered = [item for item in items if item[0].lower().startswith(lowered)]
        return [
            {"label": label, "type": item_type, **({"detail": detail} if detail else {})}
            for label, detail in filtered[:50]
        ]

    @staticmethod
    def _stage_completion_items(items: list[str], prefix: str) -> list[dict]:
        lowered = prefix.lower()
        filtered = [item for item in items if item.lower().startswith(lowered)]
        return [
            {
                "label": item,
                "type": "stage",
                "insert_text": f"{item}.",
                "detail": "Stage",
            }
            for item in filtered[:50]
        ]

    @staticmethod
    def _stage_file_completion_items(items: list[dict], prefix: str) -> list[dict]:
        lowered = prefix.lower()
        filtered = sorted(
            [item for item in items if str(item.get("name", "")).lower().startswith(lowered)],
            key=lambda item: (
                not bool(item.get("is_dir")),
                str(item.get("name", "")).lower(),
            ),
        )
        completions = []
        for item in filtered[:50]:
            name = str(item.get("name", ""))
            is_dir = bool(item.get("is_dir"))
            completions.append(
                {
                    "label": name,
                    "type": "stage_folder" if is_dir else "stage_file",
                    "insert_text": f"{name}." if is_dir else name,
                    "detail": "Folder" if is_dir else "Stage file",
                    "size": item.get("size"),
                    "last_modified": item.get("last_modified"),
                }
            )
        return completions

    @staticmethod
    def _normalize_default_schema_qualification(sql: str) -> str:
        """Collapse the workspace UI's ``db.default.table`` to ``db.table``.

        ``default`` is a *placeholder* for the connection's default schema, so
        ``mydb.default.orders`` means "the ``orders`` table in mydb's default
        schema" and StarRocks, which has no such placeholder, must receive
        ``mydb.orders``.

        The previous implementation was a bare regex over the whole string and
        corrupted valid SQL in four distinct ways (all reproduced as regression
        fixtures in ``tests/unit/test_default_schema_normalization.py``):

        1. A ``.default.`` segment *inside an ``@stage`` path* was collapsed —
           ``@stage1.data.default.csv`` became ``@stage1.data.csv``, silently
           pointing the stage reference at a different file. The old
           ``(?<!@)`` only guarded the character immediately before the first
           identifier, so a ``.default.`` later in the path was unprotected.
        2. A three-part *object path* that is not a table reference was
           collapsed — ``config.default.value`` became ``config.value``. That
           is a well-formed ``catalog.schema.object`` reference, not a UI path.
           A bare dotted triple is syntactically identical whether it is a
           table reference or a column reference, so it cannot be resolved by
           regex; it has to be resolved by position.
        3. ``.default.`` inside a *string literal* was rewritten, changing
           user data (``SELECT 'a.default.b'`` returned ``'a.b'``).
        4. ``.default.`` inside a *comment* was rewritten, corrupting the
           statement text that is echoed back and audited.

        The fix is therefore positional, not textual: ``default`` is collapsed
        only when it is the middle segment of a *table reference*, meaning it
        is preceded by ``FROM``/``JOIN``/``INTO``/``UPDATE``/``TABLE`` and
        followed by a table name. A ``DESCRIBE``/``DESC`` target is a second
        position, because the target follows the statement keyword rather than
        a table-introducing one; see :data:`_DESCRIBE_TABLE_REF`. Strings,
        comments and ``@stage`` paths are masked out first so nothing inside
        them is considered, and mask characters preserve offsets so the rewrite
        is exact.

        This is deliberately the narrow fix, not the parser fix. NOVA-17 has
        accepted ANTLR4 with the official StarRocks grammar as the real
        solution for the whole dialect; this routine keeps its exact
        pre-parser role and the cases below become grammar-level assertions
        once that lands.
        """
        masked = _mask_literals_and_comments(sql)
        out = sql
        # Applied right-to-left so each replacement is expressed in the
        # original string's coordinates and earlier offsets stay valid.
        for match in reversed(list(_DEFAULT_SCHEMA_TABLE_REF.finditer(masked))):
            # Replace only the ``db.default.table`` span, keeping the leading
            # keyword and any whitespace exactly as the user wrote them. The
            # mask is offset-preserving, so spans map onto ``out`` directly.
            start = match.start("db")
            end = match.end("table")
            out = out[:start] + f"{match.group('db')}.{match.group('table')}" + out[end:]
        # ``DESCRIBE db.default.table`` is a separate anchor: the target is not
        # in a table-introducing-keyword position, so the pattern above misses
        # it. Same right-to-left, same span replacement.
        for match in reversed(list(_DESCRIBE_TABLE_REF.finditer(masked))):
            start = match.start("db")
            end = match.end("table")
            out = out[:start] + f"{match.group('db')}.{match.group('table')}" + out[end:]
        return out


query_service = QueryService()


def _context_after(
    statement: str, database: str | None, schema: str | None
) -> tuple[str | None, str | None]:
    """The database context a script statement leaves for the next one.

    ``USE db`` and ``USE catalog.db`` select that database; ``USE 'c'`` and
    ``SET CATALOG c`` select the catalog with no database (``c.``, the form a
    MySQL client sends), and ``default_catalog`` means no context at all.
    """
    from app.proxy.session import catalog_switch_target, connect_database, parse_use_statement

    target = parse_use_statement(statement)
    if target:
        return target, None
    catalog = catalog_switch_target(statement)
    if catalog:
        return connect_database(f"{catalog}."), None
    return database, schema


async def _stage_identities(
    database: str,
    username: str,
    role: str | None,
    *,
    name: str | None = None,
    schema: str | None = None,
) -> list[dict]:
    """Stage identities in ``database`` (no payload); none without an active role."""
    from app.modules.stages.access import StageAccessDenied
    from app.modules.stages.service import caller_actor, discover_stages

    try:
        actor = caller_actor(username, role)
    except StageAccessDenied:
        return []
    return await discover_stages(actor, database=database, schema=schema, name=name)

