"""Flight SQL client for the LakeSpace gateway (ADR-003 D2.2 and its addendum).

The LakeSpace implementation of the Engine Port and the MySQL proxy reach the Rust
gateway (``engine/crates/lakespace-gateway``) through this client. It opens one
gateway session per identity with a signed identity assertion
(docs/architecture/native-engine/IDENTITY_ASSERTION.md) and runs statements
on that session:

* ``query``: ``GetFlightInfo`` with a statement, then ``DoGet`` with the
  returned ticket. Rows arrive as Arrow record batches, one at a time, and are
  never collected into one result here.
* ``update``: ``DoPut`` with a statement update, for statements without rows.
* ``analyze``: the ``AnalyzeStatements`` action (``lakespace-analysis/1``,
  ``app.sql_frontend.engine.analysis``): a script parsed, validated and
  classified without running it.
* ``close``: the ``CloseSession`` action.

A gateway error becomes ``GatewayFailure`` with the ``lakespace-*`` fields the
gateway sends (code, SQLSTATE, position, query ID, retry class, hint), read
from ``lakespace-<name>-bin`` (UTF-8) when a value is not ASCII. An
expired session raises ``GatewaySessionExpired``: the caller signs a fresh
assertion and opens a new session, and never replays a statement whose
outcome is unknown.

The LakeSpace engine uses it when ``LAKESPACE_ENGINE=lakespace``; StarRocks stays the default
until the W5 cutover. The Flight SQL messages are a handful of short protobuf
messages, encoded here by hand so no protobuf runtime is needed.
"""

from __future__ import annotations

import contextlib
import json
import re
import threading
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass
from functools import partial
from types import MappingProxyType
from typing import Any

import pyarrow as pa
import pyarrow.flight as flight

from app.sql_frontend.engine.analysis import (
    ACTION as ANALYZE_ACTION,
)
from app.sql_frontend.engine.analysis import (
    AnalysisError,
    AnalysisFormatError,
    StatementAnalysis,
    analysis_request,
    parse_analysis,
)
from app.sql_frontend.engine.assertion import authorization_header
from app.sql_frontend.engine.audit_text import ACTION as AUDIT_TEXT_ACTION
from app.sql_frontend.engine.audit_text import (
    MAX_BODY_BYTES as MAX_AUDIT_TEXT_BYTES,
)
from app.sql_frontend.engine.audit_text import (
    MAX_STATEMENTS as MAX_AUDIT_TEXTS,
)
from app.sql_frontend.engine.audit_text import audit_text_request, parse_audit_text
from app.sql_frontend.engine.autopilot import AutopilotStructure
from app.sql_frontend.engine.dataset import FORMAT as DATASET_FORMAT
from app.sql_frontend.engine.dataset import DatasetQuery
from app.sql_frontend.engine.expressions import (
    ACTION as EXPRESSIONS_ACTION,
)
from app.sql_frontend.engine.expressions import (
    MAX_EXPRESSIONS,
    AnalyzedExpressions,
    ExpressionAnalysis,
    expressions_request,
    parse_expressions,
)
from app.sql_frontend.engine.joins import ACTION as JOINS_ACTION
from app.sql_frontend.engine.joins import (
    MAX_REQUEST_BYTES as MAX_JOINS_BYTES,
)
from app.sql_frontend.engine.joins import (
    MAX_STATEMENTS as MAX_JOIN_STATEMENTS,
)
from app.sql_frontend.engine.joins import (
    AnalyzedJoins,
    StatementJoins,
    joins_request,
    parse_joins,
)

_SQL = "type.googleapis.com/arrow.flight.protocol.sql."
#: The ``lakespace-*`` metadata the gateway sets on an error status.
ERROR_FIELDS = (
    "code",
    "sqlstate",
    "line",
    "column",
    "statement-index",
    "query-id",
    "retryable",
    "commit-outcome",
    "hint",
)


# ── protobuf wire format (the few messages Flight SQL needs) ─────────────


#: The largest piece of a ``PUT`` file in one Flight message (gRPC's limit is 4 MiB).
PUT_CHUNK_BYTES = 1024 * 1024


def _varint(value: int) -> bytes:
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def _bytes_field(number: int, value: bytes) -> bytes:
    return _varint(number << 3 | 2) + _varint(len(value)) + value


def _any(type_name: str, message: bytes) -> bytes:
    """``google.protobuf.Any`` wrapping a Flight SQL command."""
    return _bytes_field(1, (_SQL + type_name).encode()) + _bytes_field(2, message)


def _statement(type_name: str, sql: str) -> bytes:
    # CommandStatementQuery and CommandStatementUpdate: field 1 is the query.
    return _any(type_name, _bytes_field(1, sql.encode("utf-8")))


def _get_tables(
    catalog: str | None, schema_pattern: str | None, table_pattern: str | None
) -> bytes:
    """``CommandGetTables`` with ``include_schema`` set."""
    message = b""
    for number, value in ((1, catalog), (2, schema_pattern), (3, table_pattern)):
        if value is not None:
            message += _bytes_field(number, value.encode("utf-8"))
    message += _varint(5 << 3) + _varint(1)  # include_schema = true
    return _any("CommandGetTables", message)


def _read_varint(data: bytes, position: int) -> tuple[int, int]:
    value = shift = 0
    while True:
        if position >= len(data) or shift > 63:
            raise ValueError("truncated varint")
        byte = data[position]
        position += 1
        value |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return value, position
        shift += 7


def _message_fields(data: bytes) -> dict[int, bytes]:
    """The bytes fields of a Flight SQL prepared statement response."""
    fields: dict[int, bytes] = {}
    pos = 0
    while pos < len(data):
        key, pos = _read_varint(data, pos)
        length, pos = _read_varint(data, pos)
        if key & 7 != 2 or length > len(data) - pos:
            raise ValueError("invalid Flight SQL message")
        fields[key >> 3] = data[pos:pos + length]
        pos += length
    return fields


def _update_count(data: bytes) -> int:
    """``DoPutUpdateResult.record_count`` (field 1, int64); 0 when absent."""
    position = 0
    while position < len(data):
        key, position = _read_varint(data, position)
        number, wire = key >> 3, key & 7
        if wire == 0:
            value, position = _read_varint(data, position)
            if number == 1:
                return value - (1 << 64) if value >= 1 << 63 else value
        elif wire == 2:
            length, position = _read_varint(data, position)
            position += length
        elif wire == 1:
            position += 8
        elif wire == 5:
            position += 4
        else:
            raise ValueError("unsupported protobuf wire type")
    return 0


# ── errors ─────────────────────────────────────────────────────────────


class GatewayFailure(Exception):
    """A statement or sign-in the gateway refused or failed.

    ``message`` is the LakeSpace message; ``fields`` holds the ``lakespace-*`` metadata
    by name without the prefix (``code``, ``sqlstate``, ``query-id``, …).
    A plain exception with read-only properties: Python sets
    ``__traceback__`` and ``__context__`` as an exception propagates, which a
    frozen dataclass would refuse.

    ``unreachable`` is true when the call never got a gateway answer (gRPC
    ``UNAVAILABLE`` or a deadline): an outage, not a refusal.
    """

    def __init__(
        self, message: str, fields: Mapping[str, str] | None = None, *, unreachable: bool = False
    ) -> None:
        super().__init__(message)
        self._message = message
        self._fields: Mapping[str, str] = MappingProxyType(dict(fields or {}))
        self.unreachable = unreachable

    def __str__(self) -> str:
        return self._message

    def __repr__(self) -> str:
        return f"{type(self).__name__}(message={self._message!r}, fields={dict(self._fields)!r})"

    @property
    def message(self) -> str:
        return self._message

    @property
    def fields(self) -> Mapping[str, str]:
        return self._fields

    @property
    def code(self) -> str | None:
        return self._fields.get("code")

    @property
    def sqlstate(self) -> str | None:
        return self._fields.get("sqlstate")

    @property
    def query_id(self) -> str | None:
        return self._fields.get("query-id")

    @property
    def retryable(self) -> str | None:
        return self._fields.get("retryable")

    @property
    def hint(self) -> str | None:
        return self._fields.get("hint")



_TOO_LONG_STATEMENT = StatementJoins(error=AnalysisError(
    code="LAKESPACE_SYNTAX_ERROR", sqlstate="42601",
    message="the statement is too long to analyse",
))

class GatewaySessionExpired(GatewayFailure):
    """The gateway session is gone; sign a new assertion and open another.

    ``before_statement`` is true when the gateway refused the session on the
    statement's first call: it checks the session before it runs anything, so
    the statement never ran and may run once on a new session. Otherwise the
    statement's outcome is unknown and it is never replayed.
    """

    def __init__(
        self,
        message: str,
        fields: Mapping[str, str] | None = None,
        *,
        before_statement: bool = False,
    ) -> None:
        super().__init__(message, fields)
        self._before_statement = before_statement

    @property
    def before_statement(self) -> bool:
        return self._before_statement


class GatewaySignInRefused(GatewayFailure):
    """The gateway refused the identity assertion. The reason is only in its audit."""


class _Received(flight.ClientMiddleware):
    def __init__(self, sink: dict[str, list]) -> None:
        self._sink = sink

    def received_headers(self, headers: Mapping[str, list]) -> None:
        # Called with the response headers and, on an error, its trailers.
        for key, values in headers.items():
            self._sink.setdefault(key.lower(), []).extend(values)


class _Recorder(flight.ClientMiddlewareFactory):
    """Keeps each thread's latest call metadata so its error can read ``lakespace-*``.

    Flight calls block their thread, so a thread's latest call is the one
    whose error it is handling.
    """

    def __init__(self) -> None:
        self._local = threading.local()

    @property
    def latest(self) -> dict[str, list]:
        return getattr(self._local, "latest", {})

    def start_call(self, info: Any) -> flight.ClientMiddleware:
        self._local.latest = {}
        return _Received(self._local.latest)


def _text(value: Any) -> str:
    return value.decode("utf-8", "replace") if isinstance(value, bytes) else str(value)


#: What a failed Flight call raises: gRPC ``INVALID_ARGUMENT``,
#: ``UNIMPLEMENTED`` and the like arrive as Arrow errors, not ``FlightError``.
_CALL_ERRORS = (flight.FlightError, pa.ArrowException)

#: How the Flight client wraps a plain gRPC status message.
_GRPC_MESSAGE = re.compile(r"with message: (.*?)(?:\. gRPC client debug context:|$)", re.S)


def _message(error: Exception, metadata: Mapping[str, list]) -> str:
    """The server's own message, without the client library's wrapping."""
    arrow = metadata.get("x-arrow-status-message-bin")
    if arrow:
        return _text(arrow[0])
    text = str(error)
    found = _GRPC_MESSAGE.search(text)
    if found:
        return found.group(1).strip()
    return text.split(". Detail:", 1)[0]


def _failure(
    error: Exception,
    metadata: Mapping[str, list],
    *,
    signing_in: bool,
    before_statement: bool = False,
) -> GatewayFailure:
    fields: dict[str, str] = {}
    for name in ERROR_FIELDS:
        # A non-ASCII value (a hint quoting a name such as ``café``) travels as
        # gRPC binary metadata under ``lakespace-<name>-bin``, UTF-8 encoded.
        binary = metadata.get(f"lakespace-{name}-bin")
        text = metadata.get(f"lakespace-{name}")
        if binary:
            fields[name] = _text(binary[0])
        elif text:
            fields[name] = _text(text[0])
    message = _message(error, metadata)
    if isinstance(error, flight.FlightUnauthenticatedError):
        if signing_in:
            return GatewaySignInRefused("The gateway refused the identity assertion", fields)
        return GatewaySessionExpired(message, fields, before_statement=before_statement)
    unreachable = isinstance(error, flight.FlightUnavailableError | flight.FlightTimedOutError)
    return GatewayFailure(message, fields, unreachable=unreachable)


# ── client and sessions ───────────────────────────────────────────────


class _HandshakeOnly(flight.ClientAuthHandler):
    """Sends nothing in the handshake body; the assertion travels as a header."""

    def __init__(self) -> None:
        super().__init__()
        self.token = b""

    def authenticate(self, outgoing: Any, incoming: Any) -> None:
        outgoing.write(b"")
        self.token = incoming.read() or b""

    def get_token(self) -> bytes:
        return b""


@dataclass
class GatewayResult:
    """A query result: its schema, query ID, row count and a one-pass batch stream."""

    schema: pa.Schema
    query_id: str
    total_records: int
    batches: Iterator[pa.RecordBatch]


@dataclass(frozen=True)
class GatewayTable:
    """One table the session's active role may read, from ``GetTables``.

    ``columns`` is the Arrow schema a ``SELECT *`` returns under the role's
    policy, so a masked column may be nullable.
    """

    database: str
    schema: str
    name: str
    table_type: str
    columns: pa.Schema


class GatewaySession:
    """One gateway session: one principal with exactly one active role.

    Statements run one at a time, in order, like a MySQL connection. The
    bearer token never appears in ``repr``, logs or errors.
    """

    def __init__(self, client: GatewayClient, token: str) -> None:
        self._client = client
        self._token = token
        self._closed = False

    def __repr__(self) -> str:
        return f"GatewaySession(closed={self._closed})"

    def _options(self) -> flight.FlightCallOptions:
        return self._client._options([(b"authorization", f"Bearer {self._token}".encode())])

    def query(self, sql: str) -> GatewayResult:
        """Run a statement with rows and stream its batches."""
        descriptor = flight.FlightDescriptor.for_command(_statement("CommandStatementQuery", sql))
        return self._query_result(descriptor, first=True)

    def _query_result(self, descriptor: flight.FlightDescriptor, *, first: bool) -> GatewayResult:
        info = self._client._call(
            lambda: self._client._flight.get_flight_info(descriptor, self._options()), first=first
        )
        query_id = _text(info.app_metadata or b"")
        if not info.endpoints:
            return GatewayResult(info.schema, query_id, max(info.total_records, 0), iter(()))
        ticket = info.endpoints[0].ticket
        reader = self._client._call(lambda: self._client._flight.do_get(ticket, self._options()))
        return GatewayResult(
            reader.schema, query_id, max(info.total_records, 0), self._batches(reader)
        )

    def _batches(self, reader: flight.FlightStreamReader) -> Iterator[pa.RecordBatch]:
        while True:
            try:
                chunk = self._client._call(reader.read_chunk)
            except StopIteration:
                return
            if chunk.data is not None:
                yield chunk.data

    def dataset_query(self, sql: str, parameters: list[dict]) -> DatasetQuery:
        body = json.dumps({"format": DATASET_FORMAT, "sql": sql, "parameters": parameters}).encode()
        action = flight.Action("PrepareDatasetQuery", body)
        replies = self._client._call(
            lambda: list(self._client._flight.do_action(action, self._options())), first=True
        )
        try:
            [reply] = replies
            return DatasetQuery.read(json.loads(bytes(reply.body)))
        except (TypeError, ValueError):
            raise GatewayFailure("Invalid dataset query description") from None

    def _prepared_action(self, name: str, body: bytes) -> list:
        request = flight.Action(name, _any("Action" + name + "Request", body))
        return self._client._call(
            lambda: list(self._client._flight.do_action(request, self._options()))
        )

    @contextlib.contextmanager
    def _prepared(self, sql: str) -> Iterator[tuple[bytes, dict[int, bytes]]]:
        replies = self._prepared_action("CreatePreparedStatement", _bytes_field(1, sql.encode()))
        try:
            [reply] = replies
            envelope = _message_fields(bytes(reply.body))
            if envelope[1] != (_SQL + "ActionCreatePreparedStatementResult").encode():
                raise ValueError
            prepared = _message_fields(envelope[2])
            handle = prepared[1]
            if not handle:
                raise ValueError
        except (KeyError, ValueError):
            raise GatewayFailure("Invalid projection description") from None
        try:
            yield handle, prepared
        finally:
            self._prepared_action("ClosePreparedStatement", _bytes_field(1, handle))

    def describe(self, sql: str) -> pa.Schema:
        """Ask the session's policy-aware planner for a projection's Arrow schema."""
        with self._prepared(sql) as (_, prepared):
            try:
                return pa.ipc.read_schema(pa.py_buffer(prepared[2]))
            except (KeyError, pa.ArrowException):
                raise GatewayFailure("Invalid projection schema") from None

    def bound_query(self, sql: str, batch: pa.RecordBatch) -> GatewayResult:
        with self._prepared(sql) as (handle, _):
            descriptor = flight.FlightDescriptor.for_command(
                _any("CommandPreparedStatementQuery", _bytes_field(1, handle))
            )

            def bind() -> None:
                writer, response = self._client._flight.do_put(
                    descriptor, batch.schema, self._options()
                )
                try:
                    writer.write_batch(batch)
                    writer.done_writing()
                    metadata = response.read()
                    if metadata is None or _message_fields(bytes(metadata)).get(1) != handle:
                        raise GatewayFailure("Gateway did not confirm the parameter binding")
                finally:
                    writer.close()

            self._client._call(bind)
            return self._query_result(descriptor, first=False)

    def metrics(self) -> str:
        """The gateway's Prometheus exposition; only ``accountadmin`` may read it."""
        request = flight.Action("Metrics", b"")
        replies = self._client._call(
            lambda: list(self._client._flight.do_action(request, self._options())), first=True
        )
        return b"".join(reply.body.to_pybytes() for reply in replies).decode("utf-8", "replace")

    def capabilities(self) -> dict[str, Any]:
        """The gateway's ``Capabilities`` answer for this session (``lakespace-capabilities/1``).

        It says whether ``GET @stage/path`` is served (``stage_get``) and its
        size limit (``stage_get_max_bytes``). A gateway without the action fails
        the call, which callers read as "not served".
        """
        request = flight.Action("Capabilities", b"")
        replies = self._client._call(
            lambda: list(self._client._flight.do_action(request, self._options())), first=True
        )
        body = b"".join(reply.body.to_pybytes() for reply in replies)
        answer = json.loads(body) if body else {}
        return answer if isinstance(answer, dict) else {}

    def tables(
        self,
        *,
        database: str | None = None,
        schema_pattern: str | None = None,
        table_pattern: str | None = None,
    ) -> list[GatewayTable]:
        """The tables this session's role may read (Flight SQL ``GetTables``).

        Patterns are Flight SQL patterns (``%`` and ``_`` match); callers that
        need one name compare names exactly. The gateway fails the whole
        listing rather than return part of it.
        """
        descriptor = flight.FlightDescriptor.for_command(
            _get_tables(database, schema_pattern, table_pattern)
        )
        info = self._client._call(
            lambda: self._client._flight.get_flight_info(descriptor, self._options()),
            first=True,
        )
        listed: list[GatewayTable] = []
        for endpoint in info.endpoints:
            reader = self._client._call(
                partial(self._client._flight.do_get, endpoint.ticket, self._options())
            )
            for row in self._client._call(reader.read_all).to_pylist():
                listed.append(GatewayTable(
                    database=row["catalog_name"] or "",
                    schema=row["db_schema_name"] or "",
                    name=row["table_name"],
                    table_type=row["table_type"],
                    columns=pa.ipc.read_schema(pa.py_buffer(row["table_schema"])),
                ))
        return listed

    def update(self, sql: str) -> int:
        """Run a statement without rows; returns its affected row count."""
        descriptor = flight.FlightDescriptor.for_command(_statement("CommandStatementUpdate", sql))

        def put() -> bytes:
            writer, metadata = self._client._flight.do_put(
                descriptor, pa.schema([]), self._options()
            )
            writer.done_writing()
            answer = metadata.read()
            writer.close()
            return answer.to_pybytes() if answer is not None else b""

        # The gateway checks the session before it reads the statement.
        return _update_count(self._client._call(put, first=True))

    def put(self, sql: str, content: bytes) -> int:
        """Run ``PUT 'file://<name>' @stage`` with the file's bytes.

        The bytes follow the statement on the same DoPut stream as batches of
        one binary column, in order and below gRPC's message size; an empty
        file is one empty value. The gateway checks the session, the size
        and the role's ``WRITE`` on the stage before anything is stored.
        """
        descriptor = flight.FlightDescriptor.for_command(_statement("CommandStatementUpdate", sql))
        schema = pa.schema([("content", pa.binary())])
        chunks = [
            content[start:start + PUT_CHUNK_BYTES]
            for start in range(0, len(content), PUT_CHUNK_BYTES)
        ] or [b""]

        def put() -> bytes:
            writer, metadata = self._client._flight.do_put(descriptor, schema, self._options())
            for chunk in chunks:
                writer.write_batch(
                    pa.record_batch([pa.array([chunk], pa.binary())], schema=schema)
                )
            writer.done_writing()
            answer = metadata.read()
            writer.close()
            return answer.to_pybytes() if answer is not None else b""

        return _update_count(self._client._call(put, first=True))

    def check_autopilot_sandbox(self, principal: str, role: str, database: str) -> None:
        body = json.dumps({"principal": principal, "role": role, "database": database}).encode()
        def check():
            return list(self._client._flight.do_action(
                flight.Action("CheckAutopilotSandbox", body), self._options(),
            ))
        result = self._client._call(check, first=True)
        if len(result) != 1 or result[0].body.to_pybytes() != b"{}":
            raise AnalysisFormatError("the gateway did not confirm the sandbox scope")

    def authorize_create_model(self) -> None:
        """Ask whether the active role may create an ML model in the current schema.

        The gateway's policy engine decides (``CREATE MODEL`` on the schema,
        granted or through its ownership) and audits the answer; a refusal is
        a ``GatewayFailure`` with ``LAKESPACE_PERMISSION_DENIED``.
        """

        def ask() -> list:
            return list(
                self._client._flight.do_action(
                    flight.Action("AuthorizeCreateModel", b""), self._options()
                )
            )

        self._client._call(ask, first=True)

    def authorize_create_semantic_view(self) -> None:
        """Ask whether the active role may create a semantic view in the current schema.

        The gateway's policy engine decides (``CREATE SEMANTIC VIEW`` on the
        schema, granted or through its ownership) and audits the answer; a
        refusal is a ``GatewayFailure`` with ``LAKESPACE_PERMISSION_DENIED``.
        """

        def ask() -> list:
            return list(
                self._client._flight.do_action(
                    flight.Action("AuthorizeCreateSemanticView", b""), self._options()
                )
            )

        self._client._call(ask, first=True)

    def catalog_lineage(self, request: dict[str, Any]) -> dict[str, Any]:
        action = flight.Action("CatalogLineage", json.dumps(request).encode())
        results = self._client._call(
            lambda: list(self._client._flight.do_action(action, self._options())), first=True
        )
        if len(results) != 1:
            raise ValueError("Missing catalog lineage response")
        result = json.loads(results[0].body.to_pybytes())
        if not isinstance(result, dict):
            raise ValueError("Invalid catalog lineage response")
        return result

    def autopilot_structure(self, sql: str, *, mapping: Mapping[str, str] | None = None,
                                  sandbox: str | None = None) -> AutopilotStructure:
        body = json.dumps({"format": "lakespace-autopilot-request/1", "sql": sql,
                           "mapping": dict(mapping or {}), "sandbox": sandbox}).encode()

        def ask() -> list:
            return list(self._client._flight.do_action(
                flight.Action("AnalyzeAutopilotQuery", body), self._options()
            ))

        results = self._client._call(ask, first=True)
        if len(results) != 1:
            raise AnalysisFormatError("The gateway returned no workload structure")
        return AutopilotStructure.model_validate_json(results[0].body.to_pybytes())

    def verify_semantic_query(self, expected: str, supplied: str) -> bool:
        body = json.dumps({"format": "lakespace-verify-semantic/1",
                           "expected": expected, "supplied": supplied}).encode()

        def ask() -> list:
            return list(self._client._flight.do_action(
                flight.Action("VerifySemanticQuery", body), self._options(),
            ))

        results = self._client._call(ask, first=True)
        if len(results) != 1:
            raise AnalysisFormatError("Missing semantic verification")
        result = json.loads(results[0].body.to_pybytes())
        if (not isinstance(result, dict) or result.get("format") !=
                "lakespace-semantic-verification/1" or type(result.get("equivalent")) is not bool):
            raise AnalysisFormatError("Invalid semantic verification")
        return result["equivalent"]

    def analyze(
        self, sql: str, *, bind: bool = False, names: Mapping[str, str] | None = None,
        references: bool = False,
    ) -> StatementAnalysis:
        """Parse, validate and classify ``sql`` on the gateway without running it.

        The analysis is the session's own: names resolve in its current
        database and schema, and ``bind`` reads a query's output columns
        through its catalog and its active role's policies. ``names`` binds
        ``IDENTIFIER(:name)``. With ``bind``, ``references`` adds each query's
        column references per table. SQL errors are part of the result; a
        malformed request or a lost session is a ``GatewayFailure``.
        """
        body = json.dumps(
            analysis_request(sql, bind=bind, names=names, references=references)
        ).encode()

        def ask() -> list:
            return list(
                self._client._flight.do_action(flight.Action(ANALYZE_ACTION, body), self._options())
            )

        results = self._client._call(ask, first=True)
        if len(results) != 1:
            raise AnalysisFormatError("the gateway answered no analysis")
        try:
            payload = json.loads(results[0].body.to_pybytes())
        except ValueError as exc:
            raise AnalysisFormatError("the gateway's analysis is not JSON") from exc
        return parse_analysis(payload)

    def analyze_expressions(self, expressions: Sequence[str]) -> AnalyzedExpressions:
        """Semantic expressions read by the gateway's grammar, one analysis each.

        Nothing is read and the answer is the same under any role; requests
        go in batches of the gateway's limit. A malformed request or a lost
        session is a ``GatewayFailure``.
        """
        dialect = ""
        analyses: list[ExpressionAnalysis] = []
        for start in range(0, len(expressions), MAX_EXPRESSIONS):
            batch = list(expressions[start : start + MAX_EXPRESSIONS])
            body = json.dumps(expressions_request(batch)).encode()

            def ask(body: bytes = body) -> list:
                return list(self._client._flight.do_action(
                    flight.Action(EXPRESSIONS_ACTION, body), self._options(),
                ))

            results = self._client._call(ask, first=True)
            if len(results) != 1:
                raise AnalysisFormatError("the gateway answered no expression analysis")
            try:
                payload = json.loads(results[0].body.to_pybytes())
            except ValueError as exc:
                raise AnalysisFormatError("the gateway's expression analysis is not JSON") from exc
            answered = parse_expressions(payload, len(batch))
            if dialect and answered.dialect != dialect:
                raise AnalysisFormatError("the gateway changed its dialect between batches")
            dialect = answered.dialect
            analyses.extend(answered.analyses)
        return AnalyzedExpressions(dialect=dialect, analyses=tuple(analyses))

    def analyze_joins(self, statements: Sequence[tuple[str, str | None]]) -> AnalyzedJoins:
        """Column equalities between named tables, one answer per ``(sql, database)``.

        Syntax only: nothing is bound or read. Requests go in batches under
        the gateway's statement and size limits; a statement that alone
        exceeds the size limit is answered here as a statement error.
        """
        dialect = ""
        answers: list[StatementJoins | None] = [None] * len(statements)
        batches: list[list[int]] = []
        size = 0
        for index, (sql, database) in enumerate(statements):
            cost = len(json.dumps({"sql": sql, "database": database}).encode()) + 2
            if cost > MAX_JOINS_BYTES - 256:
                answers[index] = _TOO_LONG_STATEMENT
                continue
            if not batches or len(batches[-1]) >= MAX_JOIN_STATEMENTS or size + cost > (
                MAX_JOINS_BYTES - 256
            ):
                batches.append([])
                size = 0
            batches[-1].append(index)
            size += cost
        for batch in batches:
            body = json.dumps(joins_request([statements[i] for i in batch])).encode()

            def ask(body: bytes = body) -> list:
                return list(self._client._flight.do_action(
                    flight.Action(JOINS_ACTION, body), self._options(),
                ))

            results = self._client._call(ask, first=True)
            if len(results) != 1:
                raise AnalysisFormatError("the gateway answered no join analysis")
            try:
                payload = json.loads(results[0].body.to_pybytes())
            except ValueError as exc:
                raise AnalysisFormatError("the gateway's join analysis is not JSON") from exc
            answered = parse_joins(payload, len(batch))
            if dialect and answered.dialect != dialect:
                raise AnalysisFormatError("the gateway changed its dialect between batches")
            dialect = answered.dialect
            for index, joins in zip(batch, answered.statements, strict=True):
                answers[index] = joins
        return AnalyzedJoins(
            dialect=dialect,
            statements=tuple(a if a is not None else _TOO_LONG_STATEMENT for a in answers),
        )

    def analyze_audit_text(self, statements: Sequence[str]) -> tuple[str | None, ...]:
        """Each stored statement's literal-free text, or ``None`` for "Statement hidden".

        Syntax only. Requests go in batches under the gateway's statement and
        size limits; a statement that alone exceeds the size limit is hidden
        here unasked.
        """
        answers: list[str | None] = [None] * len(statements)
        batches: list[list[int]] = []
        size = 0
        for index, sql in enumerate(statements):
            cost = len(json.dumps(sql).encode()) + 2
            if cost > MAX_AUDIT_TEXT_BYTES:
                continue
            if not batches or len(batches[-1]) >= MAX_AUDIT_TEXTS or (
                size + cost > MAX_AUDIT_TEXT_BYTES
            ):
                batches.append([])
                size = 0
            batches[-1].append(index)
            size += cost
        for batch in batches:
            body = json.dumps(audit_text_request([statements[i] for i in batch])).encode()

            def ask(body: bytes = body) -> list:
                return list(self._client._flight.do_action(
                    flight.Action(AUDIT_TEXT_ACTION, body), self._options(),
                ))

            results = self._client._call(ask, first=True)
            if len(results) != 1:
                raise AnalysisFormatError("the gateway answered no audit text")
            try:
                payload = json.loads(results[0].body.to_pybytes())
            except ValueError as exc:
                raise AnalysisFormatError("the gateway's audit text is not JSON") from exc
            for index, text in zip(batch, parse_audit_text(payload, len(batch)), strict=True):
                answers[index] = text
        return tuple(answers)

    def close(self) -> None:
        """End the session on the gateway; an open transaction rolls back there."""
        if self._closed:
            return
        self._closed = True
        # Already gone is fine: the gateway expires idle sessions itself.
        with contextlib.suppress(*_CALL_ERRORS):
            list(
                self._client._flight.do_action(
                    flight.Action("CloseSession", b""), self._options()
                )
            )

    def __enter__(self) -> GatewaySession:
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()


class GatewayClient:
    """A Flight SQL connection to the gateway on the internal network.

    ``location`` is ``grpc+tls://host:port`` in a deployment; plain ``grpc://``
    is for tests on loopback only. Calls block their thread; async callers run
    them with ``asyncio.to_thread``.
    """

    def __init__(
        self,
        location: str,
        *,
        tls_root_certs: bytes | None = None,
        timeout_seconds: float = 30.0,
    ) -> None:
        self._recorder = _Recorder()
        options: dict[str, Any] = {"middleware": [self._recorder]}
        if tls_root_certs is not None:
            options["tls_root_certs"] = tls_root_certs
        self._flight = flight.FlightClient(location, **options)
        # Sign-ins use a client of their own, one at a time. Arrow's
        # ``authenticate`` replaces the client's auth handler, which every
        # later call on that client reads from its own thread; replacing it
        # while other threads call freed it under them and crashed the
        # process (std::bad_alloc, signal 11). The client that serves
        # statements never holds an auth handler.
        self._sign_in = flight.FlightClient(location, **options)
        self._sign_in_lock = threading.Lock()
        self._timeout = timeout_seconds

    def _options(self, headers: list[tuple[bytes, bytes]]) -> flight.FlightCallOptions:
        return flight.FlightCallOptions(timeout=self._timeout, headers=headers)

    def _call(self, call: Any, *, signing_in: bool = False, first: bool = False) -> Any:
        """Run one Flight call; ``first`` marks a statement's first call."""
        try:
            return call()
        except _CALL_ERRORS as error:
            raise _failure(
                error, self._recorder.latest, signing_in=signing_in, before_statement=first
            ) from None

    def open_session(self, assertion: str) -> GatewaySession:
        """Sign in with an identity assertion and open one session."""
        name, value = authorization_header(assertion)
        handler = _HandshakeOnly()
        options = self._options([(name.encode(), value.encode())])
        with self._sign_in_lock:
            self._call(lambda: self._sign_in.authenticate(handler, options), signing_in=True)
            bearer = self._recorder.latest.get("authorization") or []
        token = _text(bearer[0]).removeprefix("Bearer ") if bearer else _text(handler.token)
        if not token:
            raise GatewaySignInRefused("The gateway opened no session")
        return GatewaySession(self, token)

    def ready(self, time_zone: str = "") -> str:
        """Whether the gateway serves, asked without a session.

        Returns the name gateway sessions take for ``time_zone`` with
        ``ALTER SESSION SET TIMEZONE`` (empty when none is given). Raises
        ``GatewayFailure``: ``unreachable`` when the gateway is not ready or
        cannot be reached, otherwise for a time zone it does not know.
        """
        action = flight.Action("Ready", time_zone.encode())
        results = self._call(lambda: list(self._flight.do_action(action, self._options([]))))
        return _text(results[0].body.to_pybytes()) if results else ""

    def close(self) -> None:
        self._sign_in.close()
        self._flight.close()
