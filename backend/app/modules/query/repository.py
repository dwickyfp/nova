"""Query execution as the caller on the LakeSpace engine, and its result type.

``executed_sql`` is the one field that carries the statement LakeSpace actually ran —
post ``@stage`` → ``FILES()`` translation, with real storage credentials
injected because the engine needs them. Every such statement leaves the process
twice (API JSON body, ``LAKESPACE_SYSTEM.AUDIT_LOG``) and both destinations are on
the never-store-credentials list in AGENTS.md §2.

Redaction therefore lives here, on the constructor: this is the single point at
which ``executed_sql`` can enter a ``QueryResult``, so no future code path —
method, router or helper — can forget it.
"""

from __future__ import annotations

import asyncio
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Protocol

from app.common.sql_guard import redact_sql_credentials
from app.core.exceptions import StarRocksError
from app.modules.query.provenance import current_dataset_query
from app.sql_frontend.parameters import BoundParameters

if TYPE_CHECKING:
    from app.sql_frontend.engine.port import EngineSession


def _text_value(value):
    """A binary cell as text: UTF-8 when it is, else ``0x`` hex like the MySQL client."""
    if not isinstance(value, (bytes, bytearray)):
        return value
    try:
        return bytes(value).decode("utf-8")
    except UnicodeDecodeError:
        return "0x" + bytes(value).hex().upper()


def _text_rows(raw_rows) -> list[list]:
    """Rows for a JSON response: ``VARBINARY`` values become text, never raw bytes."""
    return [
        [_text_value(value) for value in (row.values() if isinstance(row, Mapping) else row)]
        for row in raw_rows
    ]


class RowSink(Protocol):
    """Receives a result set as it arrives instead of after it is complete."""

    async def begin(self, columns: list[str], column_types: tuple[str, ...]) -> None: ...

    async def rows(self, rows: list[list]) -> None: ...


ER_UNKNOWN_ERROR = 1064
_OVERLOAD = re.compile(
    r"planner use long time|exceeded time limit|query timeout|timeout by txn manager"
    r"|memory of process exceed limit|mem usage has exceed|exceed mem limit"
    r"|backend node not found|no scannode backend available",
    re.IGNORECASE,
)


@dataclass
class QueryResult:
    """Standardized query result.

    ``executed_sql`` is always the *redacted* form; pass the statement verbatim
    and it comes back with credential values replaced by ``***``.

    ``error`` is the explicit failure marker and the single source of the
    ``success`` contract (``x-request-id`` aside, ``POST /query/execute``
    serialises this object). It is ``None`` on success and carries the failure
    message otherwise. Before it existed the router *inferred* failure from the
    shape of the result — ``warnings`` non-empty and no columns and no rows —
    which misreported every successful ``@stage`` DML statement, because
    ``translate_stage_query`` always appends a warning on the success path
    (``dialect/translator.py``) while DML returns no ``description``
    (``columns=[]``, ``row_count=0``).

    The failure sites set it explicitly:

    - repository execution errors — raised as ``StarRocksError``, so no result
      object reaches the caller;
    - ``execute_statements`` — the statement that raised becomes
      ``error=str(exc)``;
    - ``translate_stage_query`` — the statement LakeSpace refused to run becomes
      ``error=str(exc)``.

    ``warnings`` stays an informational channel for *non-fatal* notices and
    never decides failure.
    """

    columns: list[str] = field(default_factory=list)
    rows: list[list] = field(default_factory=list)
    row_count: int = 0
    affected_rows: int = 0
    elapsed_ms: float = 0.0
    original_sql: str = ""
    executed_sql: str = ""
    warnings: list[str] = field(default_factory=list)
    error: str | None = None
    destructive: bool | None = None
    needs_confirmation: bool = False
    error_code: str | None = None
    #: The LakeSpace engine's own error, when it refused or failed the
    #: statement: ``code``, ``sqlstate``, ``message``, ``hint``, ``line`` and
    #: ``column``. The engine never puts literals or secrets in its message.
    engine_error: dict | None = None
    statement_kind: str | None = None
    effects: dict[str, bool] | None = None
    execution_failure: dict | None = None
    lakespace_execution_id: str | None = None
    engine_query_ids: list[str] = field(default_factory=list)
    correlation_status: str = "unavailable"
    column_types: tuple[str, ...] = ()
    truncated: bool = False
    #: Rows were handed to a row sink as they arrived instead of kept in ``rows``.
    streamed: bool = False
    engine_error_code: int | None = None
    fetch_ms: float | None = None
    engine_roundtrip_ms: float | None = None
    engine_ms: float | None = None
    lakespace_ms: float | None = None
    total_ms: float | None = None
    #: The statement ended with ``\G``: the worksheet shows one record per block.
    vertical: bool = False

    def __post_init__(self) -> None:
        self.original_sql = redact_sql_credentials(self.original_sql)
        self.executed_sql = redact_sql_credentials(self.executed_sql)
        if self.error:
            self.error = redact_sql_credentials(self.error)
        if self.engine_error:
            self.engine_error = {
                key: redact_sql_credentials(value) if isinstance(value, str) else value
                for key, value in self.engine_error.items()
            }
        self.redact_metadata()

    def redact_metadata(self) -> None:
        if {"Signature", "Function Type", "Properties"}.issubset(self.columns):
            index = self.columns.index("Properties")
            self.rows = [
                [
                    redact_sql_credentials(value)
                    if position == index and isinstance(value, str)
                    else value
                    for position, value in enumerate(row)
                ]
                for row in self.rows
            ]

    @property
    def success(self) -> bool:
        """Whether the statement executed.

        Derived from the explicit marker only — never from the shape of the
        result. See the class docstring for why that inference was wrong.
        """
        return self.error is None


def _runs_its_own_statements(session: Any) -> bool:
    """A LakeSpace engine session, which executes statements itself.

    The marker is compared with ``is True`` because a test double answers
    every attribute.
    """
    return getattr(session, "is_engine_session", False) is True


def _require_engine_session(session: Any) -> None:
    if not _runs_its_own_statements(session):
        raise StarRocksError("This session cannot run statements on the LakeSpace engine")


def _worker_session(connected: Any, username: str) -> bool:
    from app.modules.query.service import delegated_connection_for

    return delegated_connection_for(username) is connected


class QueryRepository:
    """Execute SQL against the engine as an authenticated user (RBAC-respecting).

    Engine administration goes through ``current_engine().admin(purpose)``.
    """

    async def execute_as_user(
        self,
        sql: str,
        username: str,
        password: str,
        database: str | None = None,
        role: str | None = None,
        max_rows: int | None = None,
        connected: EngineSession | None = None,
        session_prepared: bool = False,
        row_sink: RowSink | None = None,
        parameters: BoundParameters | None = None,
    ) -> QueryResult:
        """Execute SQL as an authenticated user (RBAC-respecting).

        ``connected`` lets a caller supply an engine session that is **already
        authenticated** instead of one this method opens for ``username``. The
        MySQL proxy holds the client's gateway session this way. The statement
        still runs as the user that session signed in, under ``role``.

        ``database`` is selected after ``SET ROLE`` on either connection path.
        A user may have access through a non-default role, so selecting the
        database during connection setup would reject an authorized query.
        """
        if not role:
            raise StarRocksError("User-data execution requires exactly one explicit active role")
        # A client's connection carries its own session state, so private dataset
        # SQL and bound values never run on it. The one exception is the task
        # worker's delegated session: opened for a single scheduled run, as
        # exactly this account and role, and shared with no client.
        client_socket = connected is not None and not _worker_session(connected, username)
        if parameters is not None and client_socket:
            raise StarRocksError("Bound queries require a managed session")
        if current_dataset_query() is not None and client_socket:
            raise StarRocksError("Dataset queries require a managed session")
        if connected is not None:
            # Suspend before touching the shared socket. Planning first drives
            # its coroutine without an event loop and abandons it at the first
            # suspension (``run_without_awaiting``); a request already written
            # by then would leave its reply unread on the client's engine
            # session, and every later statement would read the wrong packets.
            await asyncio.sleep(0)
            _require_engine_session(connected)
            return await connected.execute(
                sql, role=role, database=database, max_rows=max_rows,
                row_sink=row_sink, parameters=parameters,
            )
        from app.sql_frontend.engine import current_engine

        async with current_engine().connect_as_caller(username, password) as session:
            _require_engine_session(session)
            return await session.execute(
                sql, role=role, database=database, max_rows=max_rows,
                row_sink=row_sink, parameters=parameters,
            )


query_repo = QueryRepository()
