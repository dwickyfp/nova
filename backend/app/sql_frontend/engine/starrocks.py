"""The StarRocks implementation of the Engine Port, the default engine.

Every method delegates to the code that already owned the behavior: caller
sessions to ``StarRocksConnectionFactory.user_conn``, statement execution to
``QueryRepository._execute_on`` (which drives the session through its port
methods), catalog reads to ``StarRocksCatalogProvider``,
output schemas to ``query_output_schema``, capabilities to
``resolve_engine_capabilities`` and transactions to ``TransactionRunner``.
Routing callers through this module changes no SQL, session setup, error or
timing behavior.
"""

from __future__ import annotations

import asyncio
import re
import time
from collections.abc import AsyncIterator, Callable, Iterator, Mapping, Sequence
from contextlib import AbstractAsyncContextManager, asynccontextmanager, contextmanager
from functools import partial
from typing import TYPE_CHECKING, Any

from app import mysql_driver_guard  # noqa: F401 - refuse mapping parameters
from app.common.identifiers import check_identifier
from app.sql_frontend.engine.autopilot import AutopilotStructure
from app.sql_frontend.engine.dataset import DatasetQuery
from app.sql_frontend.engine.port import ActingAs, AnalysisUnavailable, ServicePrincipalRefused

if TYPE_CHECKING:
    from app.modules.access_control.role_activation import RoleAssignments
    from app.modules.access_control.security_context import SecurityContext
    from app.modules.query.repository import QueryResult, RowSink
    from app.sql_frontend.binding.models import BoundColumn, BoundTable
    from app.sql_frontend.binding.starrocks import StarRocksCatalogProvider
    from app.sql_frontend.capabilities.starrocks import EngineCapabilities
    from app.sql_frontend.context import ExecutionContext
    from app.sql_frontend.engine.admin import StarRocksAdmin
    from app.sql_frontend.engine.analysis import StatementAnalysis
    from app.sql_frontend.engine.expressions import AnalyzedExpressions
    from app.sql_frontend.engine.joins import AnalyzedJoins
    from app.sql_frontend.execution.transactions import AuditCallback, TransactionRunner
    from app.sql_frontend.parameters import BoundParameters, ParameterSpec


#: SERVER_STATUS_AUTOCOMMIT. An adopted session must report the server's
#: autocommit status or ``Cursor`` sends spurious COMMITs.
SERVER_STATUS_AUTOCOMMIT = 1 << 1


#: A StarRocks account a task may run as: never quoted unchecked.
_ACCOUNT = re.compile(r"[A-Za-z_][A-Za-z0-9_.-]{0,127}")


async def _set_service_role(cur: Any, role: str) -> None:
    try:
        await cur.execute(f"SET ROLE {role}")
        await cur.execute("SELECT CURRENT_ROLE() AS nova_active_role")
        row = await cur.fetchone()
    except Exception as exc:
        raise ServicePrincipalRefused(
            f"the service role is unavailable ({type(exc).__name__})"
        ) from None
    actual = str(row.get("nova_active_role", "") if isinstance(row, dict) else "")
    if actual.strip("[]`' ") != role:
        raise ServicePrincipalRefused("StarRocks did not confirm the service role")


async def _execute_as(cur: Any, owner: str) -> None:
    try:
        await cur.execute(f"EXECUTE AS '{owner}'@'%' WITH NO REVERT")
        await cur.execute("SELECT CURRENT_USER() AS nova_effective_user")
        row = await cur.fetchone()
    except Exception:
        raise ServicePrincipalRefused(
            f"Task worker is not authorized to execute as user {owner!r}"
        ) from None
    actual = str(row.get("nova_effective_user", "") if isinstance(row, dict) else "")
    if actual.replace("'", "") != f"{owner}@%":
        raise ServicePrincipalRefused(f"StarRocks did not confirm execution user {owner!r}")


#: The service principals Nova runs engine work as, by purpose.
SERVICE_PURPOSES = frozenset({"task_worker_impersonation", "stream_writer"})


def _convert_ascii(converter: Any, value: Any) -> Any:
    return converter(value.decode("ascii") if isinstance(value, bytes) else value)


class StarRocksSession:
    """A caller's own StarRocks connection (MySQL protocol, autocommit)."""

    __slots__ = ("_handle", "_principal")

    #: Tells a port session from a raw driver connection without ``isinstance``
    #: on the protocol, which every ``MagicMock`` would satisfy.
    is_engine_session = True

    def __init__(self, principal: str, handle: Any) -> None:
        self._principal = principal
        self._handle = handle

    @property
    def principal(self) -> str:
        return self._principal

    @property
    def handle(self) -> Any:
        return self._handle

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
        from app.modules.query.repository import QueryRepository, StarRocksError

        if not role:
            raise StarRocksError("User-data execution requires exactly one explicit active role")
        return await QueryRepository._execute_on(
            self,
            sql,
            role=role,
            database=database,
            max_rows=max_rows,
            start=time.monotonic(),
            row_sink=row_sink,
            parameters=parameters,
        )

    def cursor(self, *, streaming: bool = False, dicts: bool = False) -> Any:
        if not streaming and not dicts:
            return self._handle.cursor()
        import asyncmy.cursors  # type: ignore[import-untyped]

        if streaming:
            kind = asyncmy.cursors.SSDictCursor if dicts else asyncmy.cursors.SSCursor
        else:
            kind = asyncmy.cursors.DictCursor
        return self._handle.cursor(kind)

    async def select_database(self, name: str) -> None:
        await self._handle.select_db(name)

    async def catalog_lineage(self, request: dict[str, Any]) -> dict[str, Any]:
        raise AnalysisUnavailable("The legacy engine harvests lineage from its audit log")

    async def prepare_dataset(self, sql: str, specs: tuple[ParameterSpec, ...],
                              bound: BoundParameters | None = None) -> DatasetQuery:
        raise AnalysisUnavailable("Dataset query binding requires the LakeSpace gateway")

    async def autopilot_structure(self, sql: str, *, mapping: Mapping[str, str] | None = None,
                                  sandbox: str | None = None) -> AutopilotStructure:
        raise AnalysisUnavailable("Autopilot structural analysis requires the LakeSpace engine")

    async def verify_semantic_query(self, expected: str, supplied: str) -> bool:
        raise AnalysisUnavailable("Semantic verification requires the LakeSpace engine")

    async def prepare_worksheet(self, sql: str, schema: str | None) -> StatementAnalysis:
        raise AnalysisUnavailable("Worksheet admission requires the LakeSpace gateway")

    async def execute_worksheet(
        self, sql: str, *, role: str, affected_rows: bool, max_rows: int | None,
    ) -> QueryResult:
        raise AnalysisUnavailable("Worksheet admission requires the LakeSpace gateway")

    async def analyze(
        self, sql: str, *, bind: bool = False, names: Mapping[str, str] | None = None,
        references: bool = False,
    ) -> StatementAnalysis:
        raise AnalysisUnavailable("Statement analysis runs on the LakeSpace engine only")

    async def analyze_expressions(self, expressions: Sequence[str]) -> AnalyzedExpressions:
        raise AnalysisUnavailable("Expression analysis runs on the LakeSpace engine only")

    async def analyze_joins(self, statements: Sequence[tuple[str, str | None]]) -> AnalyzedJoins:
        raise AnalysisUnavailable("Join analysis runs on the LakeSpace engine only")

    async def analyze_audit_text(self, statements: Sequence[str]) -> tuple[str | None, ...]:
        raise AnalysisUnavailable("Audit text analysis runs on the LakeSpace engine only")

    @contextmanager
    def wire_values(self, enabled: bool) -> Iterator[bool]:
        """Keep text values as the engine sent them, for a MySQL-wire client.

        StarRocks carries geometry as opaque binary in a VARCHAR column, so
        decoding it as UTF-8 would corrupt it. Converters for numbers, dates
        and binary types still run on the ASCII text. Yields whether the mode
        applies; it never does on anything but a live driver connection.
        """
        import asyncmy  # type: ignore[import-untyped]
        from asyncmy.converters import through  # type: ignore[import-untyped]

        conn = self._handle
        if not enabled or not isinstance(conn, asyncmy.Connection):
            yield False
            return
        unicode_mode, decoders = conn._use_unicode, conn._decoders
        try:
            conn._use_unicode = False
            conn._decoders = {
                code: partial(_convert_ascii, converter)
                if converter is not None and converter is not through
                else converter
                for code, converter in decoders.items()
            }
            yield True
        finally:
            conn._use_unicode, conn._decoders = unicode_mode, decoders

    def pin_to_client(self) -> None:
        """The adopted MySQL socket already names exactly one server session."""

    def discard(self) -> None:
        self._handle.close()

    async def activate_role(
        self, requested_role: str | None, *, known_default_role: str | None = None
    ) -> tuple[str, RoleAssignments]:
        from app.modules.access_control.role_activation import role_activation_service

        return await role_activation_service.activate(
            self._handle,
            principal=self._principal,
            requested_role=requested_role,
            known_default_role=known_default_role,
        )

    def __repr__(self) -> str:  # never the handle: it can carry connection state
        return f"StarRocksSession(principal={self._principal!r})"


class StarRocksEngine:
    """StarRocks behind the Engine Port."""

    name = "starrocks"
    signs_in_by_identity = False
    #: Statement analysis is the gateway's (W5 R11); StarRocks has none.
    records_catalog_lineage = False
    binds_dataset_queries = False
    analyzes_autopilot = False

    verifies_semantic_queries = False
    guards_worksheets = False
    analyzes_statements = False
    serves_ai_functions = False

    @asynccontextmanager
    async def _connect(
        self, username: str, password: str, database: str | None
    ) -> AsyncIterator[StarRocksSession]:
        # Looked up per call so the process singleton (and a test's patch of
        # it) stays the one owner of connection setup.
        from app.common.identifiers import check_identifier
        from app.core.console_query_session import while_signed_in
        from app.core.database import db

        selected = {} if database is None else {"database": database}
        async with db.user_conn(username=username, password=password, **selected) as conn:
            async def stop(role: str) -> None:
                try:
                    async with (
                        db.user_conn(username=username, password=password) as control,
                        control.cursor() as cursor,
                    ):
                        await cursor.execute(f"SET ROLE {check_identifier(role, field='role')}")
                        await cursor.execute(f"KILL QUERY {int(conn.thread_id())}")
                finally:
                    conn.close()

            async with while_signed_in(username, stop):
                yield StarRocksSession(username, conn)

    def connect_as_caller(
        self,
        username: str,
        password: str,
        *,
        database: str | None = None,
        identity: SecurityContext | None = None,
    ) -> AbstractAsyncContextManager[StarRocksSession]:
        """Open a session with the caller's own login; the role is set per statement.

        ``identity`` is not used: StarRocks signs in with the login.
        """
        del identity
        return self._connect(username, password, database)

    @asynccontextmanager
    async def _connect_service(
        self, principal: str, password: str, purpose: str, role: str | None,
        acting_as: ActingAs | None,
    ) -> AsyncIterator[StarRocksSession]:
        from app.core.database import db

        if purpose not in SERVICE_PURPOSES:
            raise ValueError(f"Unknown service-principal purpose: {purpose!r}")
        if acting_as is not None:
            if purpose != "task_worker_impersonation":
                raise ValueError("Only the task worker acts as an owner")
            # A stored owner is never interpolated into EXECUTE AS unchecked.
            if not _ACCOUNT.fullmatch(acting_as.owner):
                raise ServicePrincipalRefused("invalid task execution account")
        role = check_identifier(role, field="service role") if role else None
        async with db.user_conn(principal, password) as conn:
            session = StarRocksSession(principal, conn)
            if role or acting_as is not None:
                async with session.cursor(dicts=True) as cur:
                    if role:
                        await _set_service_role(cur, role)
                    if acting_as is not None:
                        await _execute_as(cur, acting_as.owner)
            yield session

    def connect_as_service_principal(
        self,
        principal: str,
        password: str,
        *,
        purpose: str,
        role: str | None = None,
        acting_as: ActingAs | None = None,
    ) -> AbstractAsyncContextManager[StarRocksSession]:
        """Open a session as one of Nova's own engine accounts, never for a caller's data.

        Only the purposes in ``SERVICE_PURPOSES`` exist. Each keeps its own
        identity and authorization checks. ``role`` is activated and confirmed
        first. With ``acting_as`` the task worker impersonates the owner with
        ``EXECUTE AS`` and the engine confirms the effective user; StarRocks
        checks its ``IMPERSONATE`` grant. The owner's role and the work
        reference are the caller's to apply: StarRocks sets the role on the
        session afterwards. The stream writer journals stream changes in the
        same engine transaction as the data. A caller's data access uses
        ``connect_as_caller``.

        A stream trigger check (W5 R7) is refused: StarRocks cannot confine a
        session to ``SHOW STREAMS``, and its streams are the app's own.
        """
        if acting_as is not None and acting_as.stream_trigger_check:
            raise ServicePrincipalRefused("A stream trigger check runs on the LakeSpace engine")
        return self._connect_service(principal, password, purpose, role, acting_as)

    def adopt_authenticated(
        self, principal: str, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> StarRocksSession:
        """Adopt a socket the caller authenticated through the engine's own handshake.

        The MySQL proxy relays StarRocks' challenge to the client and the
        client's response back, so it holds a live session authenticated as the
        client and never a password. ``asyncmy.Cursor`` parses StarRocks'
        responses, so the socket is adopted by an ``asyncmy.Connection`` whose
        connect step is skipped: every attribute ``Cursor`` touches is set to
        the state a successful ``connect()`` leaves behind, and ``autocommit``
        matches the server, since a StarRocks session is autocommit.
        """
        import asyncmy  # type: ignore[import-untyped]

        from app.core.config import settings

        conn = asyncmy.Connection(
            host=settings.STARROCKS_HOST,
            port=settings.STARROCKS_FE_MYSQL_PORT,
            user="",
            password="",
            autocommit=True,
        )
        conn._reader = reader
        conn._writer = writer
        conn._connected = True
        conn._next_seq_id = 0
        conn.server_status = SERVER_STATUS_AUTOCOMMIT
        conn.autocommit_mode = True
        return StarRocksSession(principal, conn)

    def admin(self, purpose: str) -> StarRocksAdmin:
        """The privileged administration interface, for one stated purpose."""
        from app.sql_frontend.engine.admin import StarRocksAdmin

        return StarRocksAdmin(purpose)

    async def capabilities(self) -> EngineCapabilities:
        from app.sql_frontend.capabilities.starrocks import resolve_engine_capabilities

        return await resolve_engine_capabilities()

    def catalog(
        self, context: ExecutionContext, password: Callable[[], str]
    ) -> StarRocksCatalogProvider:
        from app.modules.query.repository import query_repo
        from app.sql_frontend.binding.starrocks import StarRocksCatalogProvider

        return StarRocksCatalogProvider(query_repo, context, password)

    async def describe_table_projection(
        self, table: BoundTable, columns: tuple[str, ...], context: ExecutionContext
    ) -> tuple[BoundColumn, ...]:
        from app.modules.query.service import query_service
        from app.sql_frontend.binding.starrocks import source_projection
        from app.sql_frontend.parser import parse_statement_async, run_sql_cpu
        from app.sql_frontend.read_queries import schema_query

        projection = source_projection(table, columns, limit=0)
        parsed = await parse_statement_async(projection)
        sql = await run_sql_cpu(len(projection), schema_query, parsed)
        result = await query_service.execute(
            sql=sql,
            username=context.username,
            encrypted_password=context.encrypted_password,
            database=context.database,
            schema=context.schema,
            role=context.role,
            max_rows=512,
            session_id=context.session_id,
            security_context_version=context.security_context_version,
        )
        return self.output_schema(result)

    def output_schema(self, result: QueryResult) -> tuple[BoundColumn, ...]:
        from app.sql_frontend.binding.starrocks import query_output_schema

        return query_output_schema(result)

    def transaction_runner(
        self,
        open_session: Callable[[ExecutionContext], AbstractAsyncContextManager[Any]],
        audit: AuditCallback,
    ) -> TransactionRunner:
        from app.sql_frontend.execution.transactions import TransactionRunner

        return TransactionRunner(open_session, audit)
