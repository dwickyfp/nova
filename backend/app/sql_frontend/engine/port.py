"""The Engine Port: the boundary between Nova's Python app and its SQL engine.

ADR-001 (docs/architecture/native-engine/ADR-001-engine-strategy.md) keeps the
app, Studio and Dataviz in Python and moves the engine and SQL layer to Rust
later. This port is the call surface that move keeps stable: the app asks the
engine for a session *as the caller*, runs SQL that ``sql_frontend`` already
parsed, bound and authorized, reads catalog metadata and output schemas as the
caller, asks which capabilities the engine proves, and runs proven
transactions. It holds no parser, binder or planner logic; those stay in
``sql_frontend`` until an approved Rust frontend replaces it.

Identity rules from the root contract hold at this boundary:

* a session is opened with the caller's own engine login, never a root,
  system or service credential substituted for the caller;
* every statement names exactly one active role (``execute`` refuses none);
* credentials pass through and are never kept on the session or in results.

StarRocks (``app.sql_frontend.engine.starrocks``) is the only implementation.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from contextlib import AbstractAsyncContextManager
from typing import TYPE_CHECKING, Any, Protocol, runtime_checkable

if TYPE_CHECKING:
    from app.modules.access_control.role_activation import RoleAssignments
    from app.modules.query.repository import QueryResult, RowSink
    from app.sql_frontend.binding.models import BoundColumn
    from app.sql_frontend.capabilities.starrocks import EngineCapabilities
    from app.sql_frontend.context import ExecutionContext
    from app.sql_frontend.execution.transactions import AuditCallback, TransactionRunner
    from app.sql_frontend.parameters import BoundParameters


class EngineCursor(Protocol):
    """The narrow cursor surface owners use on a caller's session.

    DB-API shaped so existing owners keep their statement flow. A Nova engine
    implementation provides the same surface over its own protocol.
    """

    @property
    def description(self) -> Any: ...

    @property
    def rowcount(self) -> int: ...

    async def execute(self, sql: str, args: Any = None) -> Any: ...

    async def fetchone(self) -> Any: ...

    async def fetchmany(self, size: int | None = None) -> Any: ...

    async def fetchall(self) -> Any: ...


@runtime_checkable
class EngineSession(Protocol):
    """One authenticated engine session, held as one caller.

    ``handle`` is the implementation's live session. Only that implementation
    and the existing owners that still drive the session themselves (the
    worksheet state, the MySQL proxy and composite transactions) may use it;
    new code calls ``execute``, ``cursor`` or ``activate_role``.
    """

    @property
    def principal(self) -> str: ...

    @property
    def handle(self) -> Any: ...

    async def execute(
        self,
        sql: str,
        *,
        role: str,
        database: str | None = None,
        max_rows: int | None = None,
        row_sink: RowSink | None = None,
        parameters: BoundParameters | None = None,
    ) -> QueryResult: ...

    def cursor(
        self, *, streaming: bool = False, dicts: bool = False
    ) -> AbstractAsyncContextManager[EngineCursor]:
        """A cursor on this session.

        ``streaming`` reads rows without buffering them; ``dicts`` returns each
        row as a mapping of column name to value.
        """
        ...

    async def select_database(self, name: str) -> None:
        """Make ``name`` the session's current database."""
        ...

    def discard(self) -> None:
        """Close the session so it is never reused, for example after an unknown commit."""
        ...

    async def activate_role(
        self, requested_role: str | None, *, known_default_role: str | None = None
    ) -> tuple[str, RoleAssignments]:
        """Activate exactly one role for this session's principal and verify it.

        ``None`` activates the principal's explicit default role. Fails closed
        (``RoleActivationError``) on an ambiguous, missing or unconfirmed role.
        """
        ...


def driver_handle(connection: Any) -> Any:
    """The implementation's live connection behind ``connection``.

    Transitional: the query pipeline's held connections (``ExecutionContext.
    connection``) move to ``EngineSession`` one producer at a time. Until every
    producer yields a session, the StarRocks executor accepts either and
    unwraps here. Composite transactions already pass sessions.
    """
    # A class marker, not ``isinstance`` on the protocol: test doubles such as
    # ``MagicMock`` answer every attribute and would be unwrapped by mistake.
    if getattr(type(connection), "is_engine_session", False) is True:
        return connection.handle
    return connection


class EngineAdmin(Protocol):
    """Privileged engine administration for one stated purpose.

    Separate from caller and service-principal sessions; never used for a
    caller's data access. See ``app.sql_frontend.engine.admin``.
    """

    @property
    def purpose(self) -> str: ...

    def connection(self) -> AbstractAsyncContextManager[Any]: ...

    async def execute(self, sql: str, params: list | tuple | None = None) -> dict: ...

    async def change(
        self, sql: str, *, action: str, object_type: str, object_name: str,
        params: list | tuple | None = None,
    ) -> dict: ...

    async def open_root_connection(self, **options: Any) -> Any: ...

    async def start(self) -> None: ...

    async def apply_global_time_zone(self) -> None: ...

    async def stop(self) -> None: ...


class Engine(Protocol):
    """The SQL engine Nova runs governed user SQL on."""

    @property
    def name(self) -> str: ...

    def connect_as_caller(
        self, username: str, password: str, *, database: str | None = None
    ) -> AbstractAsyncContextManager[EngineSession]: ...

    def connect_as_service_principal(
        self, principal: str, password: str, *, purpose: str
    ) -> AbstractAsyncContextManager[EngineSession]: ...

    def adopt_authenticated(
        self, principal: str, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> EngineSession: ...

    def admin(self, purpose: str) -> EngineAdmin: ...

    async def capabilities(self) -> EngineCapabilities: ...

    def catalog(
        self, context: ExecutionContext, password: Callable[[], str]
    ) -> Any: ...

    def output_schema(self, result: QueryResult) -> tuple[BoundColumn, ...]: ...

    def transaction_runner(
        self,
        open_session: Callable[[ExecutionContext], AbstractAsyncContextManager[Any]],
        audit: AuditCallback,
    ) -> TransactionRunner: ...

