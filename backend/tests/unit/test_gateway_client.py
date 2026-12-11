"""The Flight SQL client for the LakeSpace gateway, against an in-process stand-in.

The stand-in follows lakespace-gateway's wire behavior (engine/crates/lakespace-gateway,
#316): the handshake answers ``authorization: Bearer <token>`` and the token as
its payload; a statement is a ``google.protobuf.Any``-wrapped
``CommandStatementQuery`` whose ``FlightInfo`` carries the query ID as
``app_metadata``; updates answer ``DoPutUpdateResult``; errors carry the
``lakespace-*`` fields as metadata. It takes an identity assertion instead of Basic
credentials, as the identity assertion contract requires.
"""

from __future__ import annotations

import itertools
import json
import os
import shutil
import tempfile
from concurrent.futures import ThreadPoolExecutor

import pyarrow as pa
import pyarrow.flight as flight
import pytest

from app.sql_frontend.engine import gateway
from app.sql_frontend.engine.gateway import (
    GatewayClient,
    GatewayFailure,
    GatewaySessionExpired,
    GatewaySignInRefused,
)

SQL = "type.googleapis.com/arrow.flight.protocol.sql."


def _read_field(data: bytes, position: int) -> tuple[int, bytes, int]:
    key, position = gateway._read_varint(data, position)
    length, position = gateway._read_varint(data, position)
    return key >> 3, data[position : position + length], position + length


def _unpack(command: bytes) -> tuple[str, str]:
    """(message type, query) from an Any-wrapped statement command."""
    fields: dict[int, bytes] = {}
    position = 0
    while position < len(command):
        number, value, position = _read_field(command, position)
        fields[number] = value
    type_url = fields[1].decode()
    _, query, _ = _read_field(fields[2], 0)
    return type_url.removeprefix(SQL), query.decode()


class _Call(flight.ServerMiddleware):
    def __init__(self, headers: dict[str, list], server: FakeGateway, method) -> None:
        self.headers = headers
        self.server = server
        self.method = method
        self.reply: dict[str, str] = {}

    def sending_headers(self) -> dict[str, str]:
        return self.reply


class _Calls(flight.ServerMiddlewareFactory):
    def __init__(self, server: FakeGateway) -> None:
        self.server = server

    def start_call(self, info, headers) -> _Call:
        authorization = (headers.get("authorization") or [""])[0]
        if info.method == flight.FlightMethod.HANDSHAKE:
            assertion = authorization.removeprefix("LakeSpace-Assertion ")
            if authorization == assertion or assertion != self.server.accepted_assertion:
                raise flight.FlightUnauthenticatedError("invalid identity assertion")
        elif not (info.method == flight.FlightMethod.DO_ACTION and not authorization):
            token = authorization.removeprefix("Bearer ")
            if token not in self.server.sessions:
                raise flight.FlightUnauthenticatedError("sign in first")
        # An action without a session: only Ready answers it (``do_action``).
        call = _Call(headers, self.server, info.method)
        if info.method == flight.FlightMethod.DO_ACTION:
            # An action streams its results, so its headers leave before the
            # handler runs: a refusal's LakeSpace fields are set up front.
            call.reply.update(self.server.action_reply)
        if info.method == flight.FlightMethod.HANDSHAKE:
            token = f"token-{next(self.server.numbers)}"
            self.server.sessions.add(token)
            call.reply["authorization"] = f"Bearer {token}"
        return call


class _NoAuth(flight.ServerAuthHandler):
    def authenticate(self, outgoing, incoming) -> None:
        incoming.read()
        outgoing.write(b"opaque")

    def is_valid(self, token) -> str:
        return ""


class FakeGateway(flight.FlightServerBase):
    def __init__(self) -> None:
        # A Unix socket of its own instead of a loopback TCP port, so no other
        # server or process in the run can ever be on this test's address.
        self._directory = tempfile.mkdtemp(prefix="lakespace-flight-")
        self.uri = "grpc+unix://" + os.path.join(self._directory, "gateway.sock")
        self.sessions: set[str] = set()
        # Session numbers; concurrent handshakes each take their own.
        self.numbers = itertools.count(1)
        # Every statement takes the next number; a query's handle is its
        # number, so handles stay unique when callers run at the same time.
        self.handles = itertools.count(1)
        self.accepted_assertion = "signed.assertion.value"
        self.statements: list[tuple[str, str]] = []
        self.closed: list[str] = []
        self.analyzed: list[dict] = []
        self.analysis: dict = {}
        self.results: dict[bytes, pa.Table] = {}
        # Why the gateway is not ready, or None when it serves (``Ready``).
        self.not_ready: str | None = None
        self.ready_asked: list[str] = []
        self.action_reply: dict[str, str] = {}
        # What each DoPut sent with its statement, batch by batch.
        self.put_tables: list[pa.Table] = []
        super().__init__(
            self.uri, auth_handler=_NoAuth(), middleware={"calls": _Calls(self)}
        )

    def _token(self, context) -> str:
        call = context.get_middleware("calls")
        return call.headers["authorization"][0].removeprefix("Bearer ")

    def get_flight_info(self, context, descriptor):
        kind, query = _unpack(descriptor.command)
        self.statements.append((kind, query))
        number = next(self.handles)
        if query.startswith("SELEC "):
            call = context.get_middleware("calls")
            call.reply.update({
                "lakespace-code": "LAKESPACE_SYNTAX_ERROR", "lakespace-sqlstate": "42601",
                "lakespace-line": "1", "lakespace-column": "1", "lakespace-query-id": "q-err",
                "lakespace-retryable": "no",
                # Non-ASCII goes as binary metadata (lakespace-gateway, NSQL-ERR-004).
                "lakespace-hint-bin": "did you mean café?".encode(),
            })
            raise flight.FlightServerError("syntax error: unexpected SELEC")
        if query.startswith("SHOW "):
            # Statuses such as UNIMPLEMENTED reach the client as Arrow errors.
            raise pa.ArrowNotImplementedError("the session does not run show statements yet")
        table = pa.table({"n": pa.array([1, 2, 3], pa.int64())})
        handle = f"q-{number}".encode()
        self.results[handle] = table
        return flight.FlightInfo(
            table.schema, descriptor, [flight.FlightEndpoint(handle, [])],
            total_records=table.num_rows, app_metadata=handle,
        )

    def do_get(self, context, ticket):
        table = self.results.pop(ticket.ticket)
        return flight.RecordBatchStream(pa.Table.from_batches(table.to_batches(max_chunksize=2)))

    def do_put(self, context, descriptor, reader, writer):
        kind, query = _unpack(descriptor.command)
        self.statements.append((kind, query))
        next(self.handles)
        self.put_tables.append(reader.read_all())
        writer.write(pa.py_buffer(bytes([0x08, 0x05])))  # DoPutUpdateResult{record_count: 5}

    def do_action(self, context, action):
        if action.type == "Ready":
            # lakespace-gateway's Ready: no session; Unavailable until it serves;
            # the canonical name of a known time zone, InvalidArgument else.
            zone = action.body.to_pybytes().decode()
            self.ready_asked.append(zone)
            if self.not_ready is not None:
                raise flight.FlightUnavailableError(f"the gateway is not ready: {self.not_ready}")
            if zone and zone not in {"UTC", "Asia/Jakarta", "Europe/Berlin"}:
                raise pa.ArrowInvalid("the gateway does not know this time zone")
            return [flight.Result(zone.encode())]
        if not context.get_middleware("calls").headers.get("authorization"):
            raise flight.FlightUnauthenticatedError("sign in first")
        if action.type == "CloseSession":
            token = self._token(context)
            self.closed.append(token)
            self.sessions.discard(token)
        if action.type == "AnalyzeStatements":
            self.analyzed.append(json.loads(action.body.to_pybytes()))
            return [flight.Result(json.dumps(self.analysis).encode())]
        return []


@pytest.fixture
def server():
    # A Flight server runs from construction; serve() is never called. Its
    # ServeWithSignals registers the server in Arrow's process-wide
    # ``running_instance_``, and the signal thread of a server shut down
    # without joining it then shuts down whichever server is registered: on a
    # busy runner, the next test's (Arrow 24 server.cc, WaitForSignals).
    fake = FakeGateway()
    try:
        yield fake
    finally:
        fake.shutdown()
        shutil.rmtree(fake._directory, ignore_errors=True)


@pytest.fixture
def client(server):
    connected = GatewayClient(server.uri, timeout_seconds=5)
    try:
        yield connected
    finally:
        connected.close()


def test_a_session_opens_with_the_assertion_and_streams_a_query(server, client) -> None:
    with client.open_session(server.accepted_assertion) as session:
        result = session.query("SELECT n FROM t")
        assert result.query_id == "q-1" and result.total_records == 3
        assert result.schema == pa.schema([("n", pa.int64())])
        batches = list(result.batches)
        assert [b.num_rows for b in batches] == [2, 1]  # batch by batch, never collected
        assert server.statements == [("CommandStatementQuery", "SELECT n FROM t")]
        assert "token" not in repr(session)
    assert server.closed == ["token-1"] and not server.sessions


class _Watched:
    """The statement client, recording whether anything signs in on it."""

    def __init__(self, inner: flight.FlightClient) -> None:
        self.inner = inner
        self.authenticated = 0

    def authenticate(self, *args, **kwargs):
        self.authenticated += 1
        return self.inner.authenticate(*args, **kwargs)

    def __getattr__(self, name: str):
        return getattr(self.inner, name)


def test_the_statement_client_never_holds_an_auth_handler(server, client) -> None:
    # Arrow's authenticate() replaces the client's auth handler, which every
    # call on that client reads; doing it while other threads call crashed
    # the web process (std::bad_alloc). Sign-ins use their own client.
    watched = _Watched(client._flight)
    client._flight = watched
    with client.open_session(server.accepted_assertion) as session:
        assert list(session.query("SELECT n FROM t").batches)
    assert watched.authenticated == 0


def test_concurrent_sign_ins_and_statements_each_keep_their_own_session(server, client) -> None:
    # The Access page opens one session per role at once, while other
    # requests run statements: every caller gets its own token and rows.
    def work(_: int) -> tuple[str, int]:
        with client.open_session(server.accepted_assertion) as session:
            rows = sum(batch.num_rows for batch in session.query("SELECT n FROM t").batches)
            return session._token, rows

    with ThreadPoolExecutor(max_workers=16) as pool:
        results = list(pool.map(work, range(64)))
    assert len({token for token, _ in results}) == 64
    assert all(rows == 3 for _, rows in results)
    assert sorted(server.closed) == sorted(token for token, _ in results)


def test_an_update_returns_its_row_count(server, client) -> None:
    session = client.open_session(server.accepted_assertion)
    assert session.update("USE sales") == 5
    assert server.statements == [("CommandStatementUpdate", "USE sales")]


def test_put_streams_the_file_with_its_statement_in_chunks(server, client, monkeypatch) -> None:
    from app.sql_frontend.engine import gateway as gateway_module

    monkeypatch.setattr(gateway_module, "PUT_CHUNK_BYTES", 4)
    session = client.open_session(server.accepted_assertion)
    sql = "PUT 'file://a.csv' @s.p.landing OVERWRITE = FALSE"
    assert session.put(sql, b"id\n1\n2\n") == 5
    assert server.statements == [("CommandStatementUpdate", sql)]
    sent = server.put_tables[0]
    assert sent.schema == pa.schema([("content", pa.binary())])
    assert [batch.num_rows for batch in sent.to_batches()] == [1, 1]
    assert b"".join(sent.column("content").to_pylist()) == b"id\n1\n2\n"


def test_put_sends_an_empty_file_as_one_empty_value(server, client) -> None:
    session = client.open_session(server.accepted_assertion)
    session.put("PUT 'file://e.csv' @s.p.landing OVERWRITE = FALSE", b"")
    assert server.put_tables[0].column("content").to_pylist() == [b""]


def test_a_refused_assertion_never_opens_a_session(server, client) -> None:
    with pytest.raises(GatewaySignInRefused) as refused:
        client.open_session("forged.assertion.value")
    assert str(refused.value) == "The gateway refused the identity assertion"
    assert "forged" not in repr(refused.value)
    assert not server.sessions


def test_a_lakespace_error_keeps_its_code_sqlstate_and_query_id(server, client) -> None:
    session = client.open_session(server.accepted_assertion)
    with pytest.raises(GatewayFailure) as failed:
        session.query("SELEC 1")
    error = failed.value
    assert not isinstance(error, GatewaySessionExpired)
    assert str(error) == "syntax error: unexpected SELEC"
    assert (error.code, error.sqlstate, error.query_id, error.retryable) == (
        "LAKESPACE_SYNTAX_ERROR", "42601", "q-err", "no"
    )
    assert error.fields["line"] == "1" and error.fields["column"] == "1"
    assert error.hint == "did you mean café?"  # read from lakespace-hint-bin, UTF-8


def test_a_status_without_lakespace_fields_is_still_a_gateway_failure(server, client) -> None:
    session = client.open_session(server.accepted_assertion)
    with pytest.raises(GatewayFailure) as failed:
        session.query("SHOW TABLES")
    assert str(failed.value) == "the session does not run show statements yet"
    assert failed.value.code is None and not isinstance(failed.value, GatewaySessionExpired)


def test_an_expired_session_asks_for_a_new_assertion(server, client) -> None:
    session = client.open_session(server.accepted_assertion)
    server.sessions.clear()  # the gateway's fixed session lifetime ran out
    with pytest.raises(GatewaySessionExpired):
        session.query("SELECT n FROM t")
    fresh = client.open_session(server.accepted_assertion)
    assert list(fresh.query("SELECT n FROM t").batches)


def test_close_is_idempotent_and_tolerates_a_gone_session(server, client) -> None:
    session = client.open_session(server.accepted_assertion)
    server.sessions.clear()
    session.close()
    session.close()
    assert server.closed == []


@pytest.mark.parametrize(
    "payload, expected",
    [(b"", 0), (bytes([0x08, 0x05]), 5), (bytes([0x08, 0xAC, 0x02]), 300),
     (bytes([0x12, 0x01, 0x00, 0x08, 0x07]), 7)],
)
def test_update_counts_decode_from_the_protobuf_wire_format(payload, expected) -> None:
    assert gateway._update_count(payload) == expected


def test_statements_are_any_wrapped_flight_sql_commands() -> None:
    command = gateway._statement("CommandStatementQuery", "SELECT 'é'")
    assert _unpack(command) == ("CommandStatementQuery", "SELECT 'é'")


@pytest.mark.parametrize(
    ("error", "unreachable"),
    [
        (flight.FlightUnavailableError("failed to connect to all addresses"), True),
        (flight.FlightTimedOutError("Deadline Exceeded"), True),
        (flight.FlightServerError("permission denied"), False),
        (flight.FlightInternalError("internal"), False),
    ],
)
def test_only_a_call_without_a_gateway_answer_is_unreachable(error, unreachable) -> None:
    failure = gateway._failure(error, {}, signing_in=False)
    assert type(failure) is gateway.GatewayFailure
    assert failure.unreachable is unreachable


def test_analyze_sends_the_request_and_reads_the_analysis(server, client) -> None:
    from tests.unit.test_gateway_analysis import golden

    sql, server.analysis = golden()
    with client.open_session(server.accepted_assertion) as session:
        analysis = session.analyze(sql, bind=True, names={"t": "s.t"})
    assert server.analyzed == [
        {
            "format": "lakespace-analyze-request/1",
            "sql": sql,
            "bind": True,
            "parameters": {"names": {"t": "s.t"}},
        }
    ]
    assert [s.kind for s in analysis.statements] == ["query", "delete"]
    assert server.statements == [], "nothing ran"
