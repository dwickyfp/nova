"""The Nova engine's ``EngineSession``: one gateway session behind the Engine Port.

A ``NovaSession`` wraps one Nova gateway session (``gateway.GatewaySession``),
opened with an identity assertion for exactly one principal and one active
role (docs/architecture/native-engine/IDENTITY_ASSERTION.md). It offers the
same port methods as ``StarRocksSession``, so owners that drive a session
through the port run unchanged on either engine.

The differences are Nova's rules, not gaps:

* the active role is the assertion's role. ``activate_role`` confirms it and
  refuses any other: a role switch goes through Nova, which raises the
  security context version and opens a new session with a new assertion;
* ``wire_values`` never applies; Arrow results carry typed values;
* bound parameters are refused until the gateway serves prepared statements.

Nothing in the product path opens a Nova session: StarRocks is the only
engine until the W5 cutover (ADR-001, ADR-003). The W2 end-to-end test sets
the Nova engine inside the test only.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Iterator
from contextlib import contextmanager
from typing import TYPE_CHECKING, Any

import pyarrow as pa

from app.common.identifiers import check_identifier
from app.common.sql_guard import strip_sql_comments
from app.core.exceptions import StarRocksError
from app.sql_frontend.engine.assertion import AssertionKey, Kind, sign_assertion
from app.sql_frontend.engine.gateway import (
    GatewayClient,
    GatewayFailure,
    GatewayResult,
    GatewaySession,
)

if TYPE_CHECKING:
    from app.modules.access_control.role_activation import RoleAssignments
    from app.modules.query.repository import QueryResult, RowSink
    from app.sql_frontend.parameters import BoundParameters

#: Statements that answer with rows; everything else is an update.
_ROW_STATEMENTS = frozenset(
    {"SELECT", "WITH", "SHOW", "DESCRIBE", "DESC", "EXPLAIN", "VALUES", "TABLE", "FROM"}
)
#: Rows handed to a row sink per call, as the StarRocks executor does.
_SINK_BATCH_ROWS = 1000


def _returns_rows(sql: str) -> bool:
    words = strip_sql_comments(sql).lstrip(" \t\r\n(").split(None, 1)
    return bool(words) and words[0].upper() in _ROW_STATEMENTS


def _engine_error(failure: GatewayFailure) -> StarRocksError:
    """A gateway failure in the executor's error type, code and SQLSTATE kept."""
    reference = ", ".join(
        part for part in (failure.code, failure.sqlstate and f"SQLSTATE {failure.sqlstate}") if part
    )
    message = f"SQL error: {failure.message}" + (f" ({reference})" if reference else "")
    return StarRocksError(message, overloaded=failure.retryable == "yes")


def _column_type(field: pa.Field) -> str:
    return str(field.type)


def _rows(batch: pa.RecordBatch) -> list[list]:
    columns = [column.to_pylist() for column in batch.columns]
    return [list(row) for row in zip(*columns, strict=True)] if columns else []


class NovaCursor:
    """A DB-API shaped cursor over one gateway session (``EngineCursor``)."""

    def __init__(self, session: NovaSession, *, dicts: bool) -> None:
        self._session = session
        self._dicts = dicts
        self._names: list[str] = []
        self._pending: Iterator[pa.RecordBatch] = iter(())
        self._buffer: list[list] = []
        self.description: tuple[tuple, ...] | None = None
        self.rowcount = -1

    async def __aenter__(self) -> NovaCursor:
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
                (field.name, _column_type(field), None, None, None, None, field.nullable)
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
            batch = await asyncio.to_thread(next, self._pending, None)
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


class NovaSession:
    """One gateway session as one principal with exactly one active role."""

    __slots__ = ("_gateway", "_principal", "_role")

    #: Tells a port session from a raw driver connection (see ``starrocks.py``).
    is_engine_session = True

    def __init__(self, principal: str, role: str, gateway: GatewaySession) -> None:
        self._principal = principal
        self._role = role
        self._gateway = gateway

    @property
    def principal(self) -> str:
        return self._principal

    @property
    def handle(self) -> GatewaySession:
        return self._gateway

    async def _query(self, sql: str) -> GatewayResult:
        try:
            return await asyncio.to_thread(self._gateway.query, sql)
        except GatewayFailure as failure:
            raise _engine_error(failure) from None

    async def _update(self, sql: str) -> int:
        try:
            return await asyncio.to_thread(self._gateway.update, sql)
        except GatewayFailure as failure:
            raise _engine_error(failure) from None

    def _require_role(self, role: str | None) -> None:
        if not role:
            raise StarRocksError("User-data execution requires exactly one explicit active role")
        if role != self._role:
            raise StarRocksError("This session's active role is fixed; switch roles through Nova")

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
        from app.modules.query.repository import QueryResult

        self._require_role(role)
        if parameters is not None:
            raise StarRocksError("Bound parameters need gateway prepared statements")
        start = time.monotonic()
        if database:
            await self.select_database(database)
        result = QueryResult(executed_sql=sql)
        if not _returns_rows(sql):
            result.affected_rows = await self._update(sql)
            result.elapsed_ms = round((time.monotonic() - start) * 1000, 2)
            return result
        answer = await self._query(sql)
        result.columns = list(answer.schema.names)
        result.column_types = tuple(_column_type(field) for field in answer.schema)
        if answer.query_id:
            result.engine_query_ids = [answer.query_id]
            result.correlation_status = "available"
        if row_sink is not None:
            await row_sink.begin(result.columns, result.column_types)
        rows: list[list] = []
        while True:
            batch = await asyncio.to_thread(next, answer.batches, None)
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

    def cursor(self, *, streaming: bool = False, dicts: bool = False) -> NovaCursor:
        # Arrow batches already arrive one at a time, so every cursor streams.
        del streaming
        return NovaCursor(self, dicts=dicts)

    async def select_database(self, name: str) -> None:
        # Nova names the kind: USE DATABASE, USE SCHEMA or USE ROLE.
        await self._update(f"USE DATABASE {check_identifier(name, field='database')}")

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
        if wanted != self._role:
            raise RoleActivationError(
                "This session's active role is fixed; switch roles through Nova"
            )
        return self._role, RoleAssignments((self._role,), self._role)

    def __repr__(self) -> str:  # never the gateway session: it holds a bearer token
        return f"NovaSession(principal={self._principal!r}, role={self._role!r})"


def open_nova_session(
    client: GatewayClient,
    key: AssertionKey,
    *,
    principal: str,
    role: str,
    security_context_version: int,
    session: str,
    kind: Kind = "user",
    purpose: str | None = None,
) -> NovaSession:
    """Sign an assertion for this identity and open its gateway session.

    Blocking (a Flight handshake); async callers use ``asyncio.to_thread``.
    """
    assertion = sign_assertion(
        key,
        principal=principal,
        role=role,
        security_context_version=security_context_version,
        session=session,
        kind=kind,
        purpose=purpose,
    )
    return NovaSession(principal, role, client.open_session(assertion))
