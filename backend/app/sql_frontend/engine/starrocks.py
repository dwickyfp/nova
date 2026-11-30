"""The StarRocks implementation of the Engine Port, the only one Nova has.

Every method delegates to the code that already owned the behavior: caller
sessions to ``StarRocksConnectionFactory.user_conn``, statement execution to
``QueryRepository._execute_on``, catalog reads to ``StarRocksCatalogProvider``,
output schemas to ``query_output_schema``, capabilities to
``resolve_engine_capabilities`` and transactions to ``TransactionRunner``.
Routing callers through this module changes no SQL, session setup, error or
timing behavior.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import AsyncIterator, Callable
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from typing import TYPE_CHECKING, Any

from app import mysql_driver_guard  # noqa: F401 - refuse mapping parameters

if TYPE_CHECKING:
    from app.modules.query.repository import QueryResult, RowSink
    from app.sql_frontend.binding.models import BoundColumn
    from app.sql_frontend.binding.starrocks import StarRocksCatalogProvider
    from app.sql_frontend.capabilities.starrocks import EngineCapabilities
    from app.sql_frontend.context import ExecutionContext
    from app.sql_frontend.execution.transactions import AuditCallback, TransactionRunner
    from app.sql_frontend.parameters import BoundParameters


#: SERVER_STATUS_AUTOCOMMIT. An adopted session must report the server's
#: autocommit status or ``Cursor`` sends spurious COMMITs.
SERVER_STATUS_AUTOCOMMIT = 1 << 1


class StarRocksSession:
    """A caller's own StarRocks connection (MySQL protocol, autocommit)."""

    __slots__ = ("_handle", "_principal")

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
            self._handle,
            sql,
            role=role,
            database=database,
            max_rows=max_rows,
            start=time.monotonic(),
            row_sink=row_sink,
            parameters=parameters,
        )

    def __repr__(self) -> str:  # never the handle: it can carry connection state
        return f"StarRocksSession(principal={self._principal!r})"


class StarRocksEngine:
    """StarRocks behind the Engine Port."""

    name = "starrocks"

    @asynccontextmanager
    async def _connect(
        self, username: str, password: str, database: str | None
    ) -> AsyncIterator[StarRocksSession]:
        # Looked up per call so the process singleton (and a test's patch of
        # it) stays the one owner of connection setup.
        from app.core.database import db

        selected = {} if database is None else {"database": database}
        async with db.user_conn(username=username, password=password, **selected) as conn:
            yield StarRocksSession(username, conn)

    def connect_as_caller(
        self, username: str, password: str, *, database: str | None = None
    ) -> AbstractAsyncContextManager[StarRocksSession]:
        """Open a session with the caller's own login; the role is set per statement."""
        return self._connect(username, password, database)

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

    async def capabilities(self) -> EngineCapabilities:
        from app.sql_frontend.capabilities.starrocks import resolve_engine_capabilities

        return await resolve_engine_capabilities()

    def catalog(
        self, context: ExecutionContext, password: Callable[[], str]
    ) -> StarRocksCatalogProvider:
        from app.modules.query.repository import query_repo
        from app.sql_frontend.binding.starrocks import StarRocksCatalogProvider

        return StarRocksCatalogProvider(query_repo, context, password)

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


_ENGINE = StarRocksEngine()


def current_engine() -> StarRocksEngine:
    """The engine this process runs governed SQL on."""
    return _ENGINE
