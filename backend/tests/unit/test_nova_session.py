"""The Nova engine's ``EngineSession`` over the gateway's Flight SQL.

Runs against the in-process gateway stand-in from ``test_gateway_client``
(nova-gateway's wire behavior, #316) until the gateway binary and its
``AssertionVerifier`` are buildable here; the W2 end-to-end test then drives
the same session through the real binary.
"""

from __future__ import annotations

import base64
import json
import threading

import pyarrow as pa
import pyarrow.flight as flight
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from app.common.identifiers import InvalidIdentifierError
from app.core.exceptions import StarRocksError
from app.modules.access_control.role_activation import RoleActivationError, RoleAssignments
from app.sql_frontend.engine import nova
from app.sql_frontend.engine.assertion import AssertionKey
from app.sql_frontend.engine.gateway import GatewayClient
from app.sql_frontend.engine.nova import NovaSession, open_nova_session
from app.sql_frontend.engine.port import EngineSession
from tests.unit.test_gateway_client import FakeGateway, _unpack


class Gateway(FakeGateway):
    """The stand-in, answering every query with ``table`` in batches of two."""

    def __init__(self) -> None:
        super().__init__()
        self.table = pa.table(
            {
                "region": pa.array(["north", "south", "east", "west", "central"]),
                "amount": pa.array([10, 20, 30, 40, 50], pa.int64()),
            }
        )

    def get_flight_info(self, context, descriptor):
        _, query = _unpack(descriptor.command)
        if "missing" in query:
            self.statements.append(("CommandStatementQuery", query))
            context.get_middleware("calls").reply.update(
                {
                    "nova-code": "NOVA_OBJECT_NOT_FOUND",
                    "nova-sqlstate": "42P01",
                    "nova-query-id": "q-err",
                    "nova-retryable": "yes",
                }
            )
            raise flight.FlightServerError("table missing does not exist")
        info = super().get_flight_info(context, descriptor)
        self.results[info.endpoints[0].ticket.ticket] = self.table
        return type(info)(
            self.table.schema,
            descriptor,
            info.endpoints,
            total_records=self.table.num_rows,
            app_metadata=info.app_metadata,
        )


@pytest.fixture
def server():
    fake = Gateway()
    thread = threading.Thread(target=fake.serve, daemon=True)
    thread.start()
    try:
        yield fake
    finally:
        fake.shutdown()


@pytest.fixture
def client(server):
    connected = GatewayClient(f"grpc://127.0.0.1:{server.port}", timeout_seconds=5)
    try:
        yield connected
    finally:
        connected.close()


@pytest.fixture
def session(server, client) -> NovaSession:
    return NovaSession("alice", "ANALYST", client.open_session(server.accepted_assertion))


class Sink:
    def __init__(self) -> None:
        self.header: tuple | None = None
        self.received: list[list] = []

    async def begin(self, columns, column_types) -> None:
        self.header = (columns, column_types)

    async def rows(self, rows) -> None:
        self.received.extend(rows)


async def test_a_select_returns_rows_types_and_the_engine_query_id(server, session) -> None:
    result = await session.execute(
        "SELECT region, amount FROM orders", role="ANALYST", database="sales"
    )
    assert result.columns == ["region", "amount"]
    assert result.column_types == ("string", "int64")
    assert result.rows[0] == ["north", 10] and result.row_count == 5
    assert not result.truncated and not result.streamed
    assert result.engine_query_ids == ["q-2"] and result.correlation_status == "available"
    assert server.statements == [
        ("CommandStatementUpdate", "USE DATABASE sales"),
        ("CommandStatementQuery", "SELECT region, amount FROM orders"),
    ]


async def test_max_rows_truncates_without_reading_the_rest(session) -> None:
    result = await session.execute("SELECT * FROM orders", role="ANALYST", max_rows=3)
    assert [row[0] for row in result.rows] == ["north", "south", "east"]
    assert result.truncated and result.row_count == 3


async def test_a_row_sink_receives_the_rows_as_they_arrive(session) -> None:
    sink = Sink()
    result = await session.execute("SELECT * FROM orders", role="ANALYST", row_sink=sink)
    assert sink.header == (["region", "amount"], ("string", "int64"))
    assert len(sink.received) == 5 and sink.received[-1] == ["central", 50]
    assert result.streamed and result.rows == [] and result.row_count == 5


async def test_an_update_returns_affected_rows(server, session) -> None:
    result = await session.execute("INSERT INTO t VALUES (1)", role="ANALYST")
    assert result.affected_rows == 5 and result.columns == []
    assert server.statements == [("CommandStatementUpdate", "INSERT INTO t VALUES (1)")]


@pytest.mark.parametrize("role", ["", "ADMIN"])
async def test_execution_runs_only_as_the_asserted_role(server, session, role) -> None:
    with pytest.raises(StarRocksError):
        await session.execute("SELECT 1", role=role)
    assert server.statements == []


async def test_bound_parameters_are_refused_until_prepared_statements(server, session) -> None:
    with pytest.raises(StarRocksError, match="prepared statements"):
        await session.execute("SELECT ?", role="ANALYST", parameters=object())  # type: ignore[arg-type]
    async with session.cursor() as cur:
        with pytest.raises(StarRocksError, match="prepared statements"):
            await cur.execute("SELECT %s", (1,))
    assert server.statements == []


async def test_a_gateway_error_keeps_its_nova_code_and_sqlstate(session) -> None:
    with pytest.raises(StarRocksError) as failed:
        await session.execute("SELECT * FROM missing", role="ANALYST")
    assert failed.value.message == (
        "SQL error: table missing does not exist (NOVA_OBJECT_NOT_FOUND, SQLSTATE 42P01)"
    )
    assert failed.value.overloaded is True  # nova-retryable: yes


async def test_cursors_fetch_tuples_or_dicts_batch_by_batch(session) -> None:
    async with session.cursor(streaming=True) as cur:
        assert await cur.execute("SELECT * FROM orders") == 5
        assert [d[0] for d in cur.description] == ["region", "amount"]
        assert await cur.fetchone() == ("north", 10)
        assert await cur.fetchmany(2) == [("south", 20), ("east", 30)]
        assert await cur.fetchall() == [("west", 40), ("central", 50)]
        assert await cur.fetchone() is None
    async with session.cursor(dicts=True) as cur:
        await cur.execute("/* note */ SELECT * FROM orders")
        assert (await cur.fetchall())[0] == {"region": "north", "amount": 10}
        assert await cur.execute("DELETE FROM t") == 5
        assert cur.description is None and await cur.fetchall() == []


async def test_the_active_role_is_fixed_for_the_session(session) -> None:
    assert await session.activate_role(None) == (
        "ANALYST",
        RoleAssignments(("ANALYST",), "ANALYST"),
    )
    assert (await session.activate_role("ANALYST"))[0] == "ANALYST"
    with pytest.raises(RoleActivationError):
        await session.activate_role("ADMIN")


async def test_select_database_validates_the_name(server, session) -> None:
    await session.select_database("sales")
    with pytest.raises(InvalidIdentifierError):
        await session.select_database("sales; DROP TABLE t")
    assert server.statements == [("CommandStatementUpdate", "USE DATABASE sales")]


def test_discard_closes_the_gateway_session_and_repr_hides_it(server, session) -> None:
    assert session.principal == "alice" and session.is_engine_session
    assert repr(session) == "NovaSession(principal='alice', role='ANALYST')"
    with session.wire_values(True) as applied:
        assert applied is False
    session.discard()
    assert server.closed == ["token-1"] and not server.sessions


def _claims(jws: str) -> tuple[dict, dict]:
    header, payload, _ = jws.split(".")

    def decode(part: str) -> dict:
        return json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))

    return decode(header), decode(payload)


async def test_open_nova_session_signs_one_identity_and_opens_its_session(
    server, client, monkeypatch
) -> None:
    signed: list[str] = []
    real = nova.sign_assertion

    def sign(*args, **kwargs) -> str:
        assertion = real(*args, **kwargs)
        signed.append(assertion)
        server.accepted_assertion = assertion  # the stand-in accepts exactly this one
        return assertion

    monkeypatch.setattr(nova, "sign_assertion", sign)
    key = AssertionKey("k1", Ed25519PrivateKey.generate())
    opened = open_nova_session(
        client,
        key,
        principal="alice",
        role="ANALYST",
        security_context_version=7,
        session="sid-1",
    )
    header, claims = _claims(signed[0])
    assert header["kid"] == "k1" and header["typ"] == "nova-assertion+jwt"
    assert (claims["sub"], claims["role"], claims["scv"], claims["sid"], claims["kind"]) == (
        "alice",
        "ANALYST",
        7,
        "sid-1",
        "user",
    )
    assert "purpose" not in claims
    result = await opened.execute("SELECT * FROM orders", role="ANALYST")
    assert result.row_count == 5


@pytest.mark.parametrize(
    "sql, rows",
    [
        ("SELECT 1", True),
        ("  with x as (select 1) select * from x", True),
        ("-- c\nSHOW TABLES", True),
        ("(SELECT 1)", True),
        ("DESC t", True),
        ("INSERT INTO t VALUES (1)", False),
        ("USE sales", False),
        ("", False),
    ],
)
def test_statements_that_answer_with_rows(sql: str, rows: bool) -> None:
    assert nova._returns_rows(sql) is rows


def _as_port(session: NovaSession) -> EngineSession:
    return session  # mypy checks NovaSession against the port's shape here


def test_a_nova_session_is_an_engine_session(session) -> None:
    assert _as_port(session).principal == "alice"
