"""The LakeSpace engine's ``EngineSession`` over the gateway's Flight SQL.

Runs against the in-process gateway stand-in from ``test_gateway_client``
(lakespace-gateway's wire behavior, #316) until the gateway binary and its
``AssertionVerifier`` are buildable here; the W2 end-to-end test then drives
the same session through the real binary.
"""

from __future__ import annotations

import base64
import json
import re
import shutil

import pyarrow as pa
import pyarrow.flight as flight
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from app.common.identifiers import InvalidIdentifierError
from app.core.exceptions import StarRocksError
from app.modules.access_control.role_activation import RoleActivationError, RoleAssignments
from app.sql_frontend.engine import gateway, lakespace
from app.sql_frontend.engine.assertion import AssertionKey
from app.sql_frontend.engine.gateway import GatewayClient
from app.sql_frontend.engine.lakespace import LakeSpaceSession, open_lakespace_session
from app.sql_frontend.engine.port import ActingAs, EngineSession, ServicePrincipalRefused
from tests.unit.test_gateway_client import FakeGateway, _read_field, _unpack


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

    #: What the role may read: (database, schema, table), each with ``table``'s schema.
    listed = (("sales", "public", "orders"), ("sales", "public", "order_x"))
    #: Listed names that are views.
    views: tuple[str, ...] = ()
    #: The notice the gateway leaves on a ``CREATE DATABASE``, if any.
    notice: str | None = None

    def _listing(self, command: bytes) -> pa.Table:
        """``GetTables`` for the stand-in: filters, then the role's tables."""
        fields: dict[int, str] = {}
        _, message, _ = _read_field(command, _read_field(command, 0)[2])
        position = 0
        while position < len(message):
            key, position = gateway._read_varint(message, position)
            if key & 7 == 0:  # include_schema
                _, position = gateway._read_varint(message, position)
                continue
            length, position = gateway._read_varint(message, position)
            fields[key >> 3] = message[position : position + length].decode()
            position += length
        self.statements.append(("CommandGetTables", (fields.get(1), fields.get(2), fields.get(3))))
        rows = [
            (database, schema, name)
            for database, schema, name in self.listed
            if fields.get(1) in (None, database)
            and fields.get(2) in (None, schema)
            # A Flight SQL pattern: ``_`` matches any one character.
            and re.fullmatch((fields.get(3) or "%").replace("%", ".*").replace("_", "."), name)
        ]
        encoded = self.table.schema.serialize().to_pybytes()
        return pa.table({
            "catalog_name": pa.array([r[0] for r in rows], pa.string()),
            "db_schema_name": pa.array([r[1] for r in rows], pa.string()),
            "table_name": pa.array([r[2] for r in rows], pa.string()),
            "table_type": pa.array(
                ["VIEW" if r[2] in self.views else "TABLE" for r in rows], pa.string()
            ),
            "table_schema": pa.array([encoded] * len(rows), pa.binary()),
        })

    def do_action(self, context, action):
        if action.type == "AuthorizeCreateModel":
            self.statements.append(("AuthorizeCreateModel", action.body.to_pybytes().decode()))
            if self.action_reply:
                raise flight.FlightServerError("role analyst lacks CREATE MODEL")
            return []
        return super().do_action(context, action)

    def do_get(self, context, ticket):
        if ticket.ticket.startswith(b"listing-"):
            return flight.RecordBatchStream(self.results.pop(ticket.ticket))
        return super().do_get(context, ticket)

    def get_flight_info(self, context, descriptor):
        if b"CommandGetTables" in descriptor.command:
            handle = b"listing-" + descriptor.command
            self.results[handle] = self._listing(descriptor.command)
            return flight.FlightInfo(
                self.results[handle].schema, descriptor, [flight.FlightEndpoint(handle, [])]
            )
        _, query = _unpack(descriptor.command)
        if query.startswith("CREATE DATABASE"):
            # A statement without rows on the query path: no endpoint, and
            # the gateway's notice in the schema's metadata.
            self.statements.append(("CommandStatementQuery", query))
            schema = pa.schema([])
            if self.notice:
                schema = schema.with_metadata({b"lakespace.warning": self.notice.encode()})
            return flight.FlightInfo(schema, descriptor, [], total_records=0)
        if "missing" in query:
            self.statements.append(("CommandStatementQuery", query))
            context.get_middleware("calls").reply.update(
                {
                    "lakespace-code": "LAKESPACE_OBJECT_NOT_FOUND",
                    "lakespace-sqlstate": "42P01",
                    "lakespace-query-id": "q-err",
                    "lakespace-retryable": "yes",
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
    fake = Gateway()  # runs from construction; see test_gateway_client.server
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


@pytest.fixture
def session(server, client) -> LakeSpaceSession:
    return LakeSpaceSession("alice", "ANALYST", client.open_session(server.accepted_assertion))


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
    assert result.column_types == ("VARCHAR", "BIGINT")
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
    assert sink.header == (["region", "amount"], ("VARCHAR", "BIGINT"))
    assert len(sink.received) == 5 and sink.received[-1] == ["central", 50]
    assert result.streamed and result.rows == [] and result.row_count == 5


async def test_an_update_returns_affected_rows(server, session) -> None:
    result = await session.execute("INSERT INTO t VALUES (1)", role="ANALYST")
    assert result.affected_rows == 5 and result.columns == []
    assert server.statements == [("CommandStatementUpdate", "INSERT INTO t VALUES (1)")]


@pytest.mark.parametrize(
    "notice", [None, "database sales was created, but USAGE could not be granted"]
)
async def test_a_statement_returns_the_notice_the_gateway_left(server, session, notice) -> None:
    server.notice = notice
    assert await session.run_with_notice('CREATE DATABASE "sales"') == notice
    assert server.statements == [("CommandStatementQuery", 'CREATE DATABASE "sales"')]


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


async def test_a_gateway_error_keeps_its_lakespace_code_and_sqlstate(session) -> None:
    with pytest.raises(StarRocksError) as failed:
        await session.execute("SELECT * FROM missing", role="ANALYST")
    assert failed.value.message == (
        "SQL error: table missing does not exist (LAKESPACE_OBJECT_NOT_FOUND, SQLSTATE 42P01)"
    )
    assert failed.value.overloaded is True  # lakespace-retryable: yes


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
    # Role names are folded to lowercase, as LakeSpace stores them (ADR-002 Q1).
    assert await session.activate_role(None) == (
        "analyst",
        RoleAssignments(("analyst",), "analyst"),
    )
    assert (await session.activate_role("ANALYST"))[0] == "analyst"
    assert (await session.activate_role("analyst"))[0] == "analyst"
    with pytest.raises(RoleActivationError):
        await session.activate_role("ADMIN")


async def test_select_database_validates_the_name(server, session) -> None:
    await session.select_database("sales")
    with pytest.raises(InvalidIdentifierError):
        await session.select_database("sales; DROP TABLE t")
    assert server.statements == [("CommandStatementUpdate", "USE DATABASE sales")]


async def test_create_model_is_asked_on_the_named_schema(server, session) -> None:
    await session.authorize_create_model("sales", "public")
    assert server.statements == [
        ("CommandStatementUpdate", "USE DATABASE sales"),
        ("CommandStatementUpdate", "USE SCHEMA public"),
        ("AuthorizeCreateModel", ""),
    ]


async def test_create_model_without_a_schema_asks_about_the_current_one(server, session) -> None:
    await session.authorize_create_model(None, None)
    assert server.statements == [("AuthorizeCreateModel", "")]


async def test_a_refused_create_model_keeps_the_permission_code(server, session) -> None:
    server.action_reply = {
        "lakespace-code": "LAKESPACE_PERMISSION_DENIED",
        "lakespace-sqlstate": "42501",
    }
    with pytest.raises(StarRocksError) as refused:
        await session.authorize_create_model("sales", None)
    assert "LAKESPACE_PERMISSION_DENIED" in refused.value.message


async def test_create_model_refuses_a_schema_that_is_not_a_name(server, session) -> None:
    with pytest.raises(InvalidIdentifierError):
        await session.authorize_create_model(None, "public; DROP SCHEMA x")
    assert server.statements == []


def test_discard_closes_the_gateway_session_and_repr_hides_it(server, session) -> None:
    assert session.principal == "alice" and session.is_engine_session
    assert repr(session) == "LakeSpaceSession(principal='alice', role='analyst')"
    with session.wire_values(True) as applied:
        assert applied is False
    session.discard()
    assert server.closed == ["token-1"] and not server.sessions


def _claims(jws: str) -> tuple[dict, dict]:
    header, payload, _ = jws.split(".")

    def decode(part: str) -> dict:
        return json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))

    return decode(header), decode(payload)


async def test_open_lakespace_session_signs_one_identity_and_opens_its_session(
    server, client, monkeypatch
) -> None:
    signed: list[str] = []
    real = lakespace.sign_assertion

    def sign(*args, **kwargs) -> str:
        assertion = real(*args, **kwargs)
        signed.append(assertion)
        server.accepted_assertion = assertion  # the stand-in accepts exactly this one
        return assertion

    monkeypatch.setattr(lakespace, "sign_assertion", sign)
    key = AssertionKey("k1", Ed25519PrivateKey.generate())
    opened = open_lakespace_session(
        client,
        key,
        principal="alice",
        role="ANALYST",
        security_context_version=7,
        session="sid-1",
    )
    header, claims = _claims(signed[0])
    assert header["kid"] == "k1" and header["typ"] == "lakespace-assertion+jwt"
    # The asserted role is folded to lowercase, as LakeSpace stores role names.
    assert (claims["sub"], claims["role"], claims["scv"], claims["sid"], claims["kind"]) == (
        "alice",
        "analyst",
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
        ("LIST @sales.public.landing/orders", True),
        ("INSERT INTO t VALUES (1)", False),
        ("USE sales", False),
        ("", False),
    ],
)
def test_statements_that_answer_with_rows(sql: str, rows: bool) -> None:
    assert lakespace._returns_rows(sql) is rows


def _as_port(session: LakeSpaceSession) -> EngineSession:
    return session  # mypy checks LakeSpaceSession against the port's shape here


def test_a_lakespace_session_is_an_engine_session(session) -> None:
    assert _as_port(session).principal == "alice"


# ── the engine ────────────────────────────────────────────────────────


class StandInEngine(lakespace.LakeSpaceEngine):
    """The LakeSpace engine on the stand-in, which accepts one fixed assertion."""

    def __init__(self, server, client, system=None) -> None:
        super().__init__(client, AssertionKey("k1", Ed25519PrivateKey.generate()))
        if system is not None:
            self._system_admin = system.admin  # type: ignore[method-assign]
        self.server = server
        self.identities: list = []

    def _open(self, identity) -> LakeSpaceSession:
        self.identities.append(identity)
        gateway = self._client.open_session(self.server.accepted_assertion)
        return LakeSpaceSession(identity.principal, identity.active_role, gateway)


def _actor(principal: str = "alice", **fields):
    from app.modules.access_control.security_context import SecurityContext

    return SecurityContext(principal=principal, active_role="ANALYST", session_id="sid-1",
                           security_context_version=4, **fields)


async def test_a_caller_session_opens_for_the_bound_identity_and_closes(server, client) -> None:
    from app.core.metadata_scope import acting_as

    engine = StandInEngine(server, client)
    async with (
        acting_as(_actor()),
        engine.connect_as_caller("alice", "never-used", database="sales") as session,
    ):
        result = await session.execute("SELECT * FROM orders", role="ANALYST")
    assert result.row_count == 5
    assert [(i.principal, i.active_role, i.security_context_version) for i in engine.identities] \
        == [("alice", "ANALYST", 4)]
    assert server.statements[0] == ("CommandStatementUpdate", "USE DATABASE sales")
    assert server.closed == ["token-1"]


@pytest.mark.parametrize(
    "bound",
    [None, _actor("bob"), _actor(principal_type="SERVICE")],
    ids=["no-identity", "another-principal", "service-principal"],
)
async def test_a_caller_session_fails_closed_without_the_callers_identity(
    server, client, bound
) -> None:
    from app.core.metadata_scope import acting_as

    engine = StandInEngine(server, client)
    with pytest.raises(StarRocksError, match="security context"):
        if bound is None:
            async with engine.connect_as_caller("alice", ""):
                pass
        else:
            async with acting_as(bound), engine.connect_as_caller("alice", ""):
                pass
    assert engine.identities == [] and not server.sessions


async def test_an_explicit_identity_needs_no_bound_actor(server, client) -> None:
    engine = StandInEngine(server, client)
    async with engine.connect_as_caller("alice", "", identity=_actor()) as session:
        assert session.principal == "alice"


async def test_the_catalog_reads_columns_the_role_can_see(server, client) -> None:
    from app.core.metadata_scope import acting_as
    from app.sql_frontend.binding.models import TableName
    from app.sql_frontend.context import ExecutionContext
    from app.sql_frontend.errors import BindingError

    engine = StandInEngine(server, client)
    catalog = engine.catalog(ExecutionContext(username="alice", database="sales"), lambda: "")
    async with acting_as(_actor()):
        table = await catalog.resolve_table(TableName("orders"))
        assert table is not None
        assert [(c.name, c.data_type, c.sql_type.kind) for c in table.columns] == [
            ("region", "VARCHAR", "VARCHAR"), ("amount", "BIGINT", "INTEGER")
        ]
        assert await catalog.resolve_table(TableName("missing")) is None  # not listed
        with pytest.raises(BindingError):
            await catalog.get_details(TableName("missing"))
        # ``order_x`` matches the pattern ``order_x`` and so does nothing else;
        # ``order_`` would match it by pattern, but only an exact name binds.
        assert await catalog.resolve_table(TableName("order_")) is None
        three = await catalog.resolve_table(
            TableName("orders", database="public", catalog="sales")
        )
        assert three is not None
    assert server.statements[:2] == [
        ("CommandGetTables", ("sales", None, "orders")),
        ("CommandGetTables", ("sales", None, "missing")),
    ]
    assert server.statements[-1] == ("CommandGetTables", ("sales", "public", "orders"))


async def test_the_binder_names_gateway_tables_and_views_as_the_catalog_does(
    server, client
) -> None:
    from app.core.metadata_scope import acting_as
    from app.sql_frontend.binding.models import TableName
    from app.sql_frontend.context import ExecutionContext

    server.views = ("order_x",)
    engine = StandInEngine(server, client)
    catalog = engine.catalog(ExecutionContext(username="alice", database="sales"), lambda: "")
    async with acting_as(_actor()):
        table = await catalog.resolve_table(TableName("orders"))
        view = await catalog.resolve_table(TableName("order_x"))
        details = await catalog.get_details(TableName("order_x"))
    assert table is not None and table.table_type == "BASE TABLE"
    assert view is not None and view.table_type == "VIEW"
    assert details.table_type == "VIEW"
    assert [c.name for c in view.columns] == ["region", "amount"]


async def test_the_binder_refuses_a_gateway_kind_it_does_not_know(server, client) -> None:
    from app.core.metadata_scope import acting_as
    from app.sql_frontend.binding.models import TableName
    from app.sql_frontend.context import ExecutionContext
    from app.sql_frontend.engine import lakespace
    from app.sql_frontend.errors import BindingError

    engine = StandInEngine(server, client)
    catalog = engine.catalog(ExecutionContext(username="alice", database="sales"), lambda: "")
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(lakespace, "_BOUND_KINDS", {"VIEW": "VIEW"})
        async with acting_as(_actor()):
            with pytest.raises(BindingError, match="Unsupported object kind"):
                await catalog.resolve_table(TableName("orders"))


def test_engine_surface_outside_user_data(server, client) -> None:
    from unittest.mock import MagicMock

    system = MagicMock()
    engine = StandInEngine(server, client, system)
    assert engine.admin("system_metadata") is system.admin.return_value
    system.admin.assert_called_once_with("system_metadata")
    with pytest.raises(StarRocksError):
        engine.adopt_authenticated("alice", None, None)  # type: ignore[arg-type]


async def test_capabilities_keep_every_optional_feature_off(server, client) -> None:
    capabilities = await StandInEngine(server, client).capabilities()
    assert capabilities.engine == "lakespace"
    assert not (capabilities.sql_transactions or capabilities.native_merge
                or capabilities.describe_files)


@pytest.mark.parametrize(
    "arrow, sql",
    [(pa.string_view(), "VARCHAR"), (pa.large_string(), "VARCHAR"), (pa.int32(), "INT"),
     (pa.decimal128(12, 2), "DECIMAL(12,2)"), (pa.timestamp("us"), "DATETIME"),
     (pa.date32(), "DATE"), (pa.bool_(), "BOOLEAN"), (pa.float64(), "DOUBLE"),
     (pa.list_(pa.int64()), "list<item: int64>")],
)
def test_arrow_types_read_as_sql_types(arrow, sql) -> None:
    assert lakespace._sql_type(arrow) == sql


async def test_a_refused_assertion_reads_as_an_engine_refusal(server, client) -> None:
    from app.sql_frontend.engine.gateway import GatewaySignInRefused

    class Refused(StandInEngine):
        def _open(self, identity) -> LakeSpaceSession:
            raise GatewaySignInRefused("The gateway refused the identity assertion")

    with pytest.raises(StarRocksError, match="refused the caller's identity"):
        async with Refused(server, client).connect_as_caller("alice", "", identity=_actor()):
            pass


# ── an expired gateway session ────────────────────────────────────────


class Signer:
    """Signs real assertions; the stand-in accepts the latest one it signed."""

    def __init__(self, server: Gateway, monkeypatch) -> None:
        self.server = server
        self.signed: list[str] = []
        self.refuse = False
        real = lakespace.sign_assertion

        def sign(*args, **kwargs) -> str:
            assertion = real(*args, **kwargs)
            self.signed.append(assertion)
            if not self.refuse:
                server.accepted_assertion = assertion
            return assertion

        monkeypatch.setattr(lakespace, "sign_assertion", sign)

    def open(self, client) -> LakeSpaceSession:
        return open_lakespace_session(
            client, AssertionKey("k1", Ed25519PrivateKey.generate()),
            principal="alice", role="ANALYST", security_context_version=7, session="sid-1",
        )


def _ran(server: Gateway, sql: str) -> int:
    return sum(1 for _, statement in server.statements if statement == sql)


async def test_a_statement_refused_by_an_expired_session_runs_once_on_a_new_one(
    server, client, monkeypatch
) -> None:
    signer = Signer(server, monkeypatch)
    session = signer.open(client)
    await session.select_database("sales")
    server.sessions.clear()  # the gateway expired the session

    result = await session.execute("SELECT * FROM orders", role="ANALYST")

    assert result.row_count == 5
    assert _ran(server, "SELECT * FROM orders") == 1
    # The new session selects the same database before the statement runs.
    assert server.statements[-2:] == [
        ("CommandStatementUpdate", "USE DATABASE sales"),
        ("CommandStatementQuery", "SELECT * FROM orders"),
    ]
    first, second = (_claims(assertion)[1] for assertion in signer.signed)
    assert first["jti"] != second["jti"]  # a fresh assertion, never a replayed one
    same = ("sub", "role", "scv", "sid", "kind")
    assert [first[c] for c in same] == [second[c] for c in same]


async def test_an_update_refused_by_an_expired_session_runs_once_on_a_new_one(
    server, client, monkeypatch
) -> None:
    session = Signer(server, monkeypatch).open(client)
    server.sessions.clear()
    result = await session.execute("INSERT INTO t VALUES (1)", role="ANALYST")
    assert result.affected_rows == 5
    assert _ran(server, "INSERT INTO t VALUES (1)") == 1


async def test_the_catalog_listing_renews_an_expired_session(server, client, monkeypatch) -> None:
    session = Signer(server, monkeypatch).open(client)
    server.sessions.clear()
    listed = await session._tables("sales", "public", "orders")
    assert [table.name for table in listed] == ["orders"]


async def test_a_session_that_expires_after_the_statement_started_is_not_replayed(
    server, client, monkeypatch
) -> None:
    signer = Signer(server, monkeypatch)
    session = signer.open(client)
    planned = server.get_flight_info

    def plan_then_expire(context, descriptor):
        info = planned(context, descriptor)
        server.sessions.clear()  # gone before the rows are read
        return info

    monkeypatch.setattr(server, "get_flight_info", plan_then_expire)
    with pytest.raises(StarRocksError, match="sign in first"):
        await session.execute("SELECT * FROM orders", role="ANALYST")
    assert _ran(server, "SELECT * FROM orders") == 1
    assert len(signer.signed) == 1  # no renewal, no second run


async def test_a_session_without_a_signer_reports_its_expiry(server, session) -> None:
    server.sessions.clear()
    with pytest.raises(StarRocksError, match="sign in first"):
        await session.execute("SELECT * FROM orders", role="ANALYST")
    assert _ran(server, "SELECT * FROM orders") == 0


async def test_a_refused_renewal_reads_as_an_engine_refusal(server, client, monkeypatch) -> None:
    signer = Signer(server, monkeypatch)
    session = signer.open(client)
    signer.refuse = True  # e.g. the role was revoked meanwhile
    server.sessions.clear()
    with pytest.raises(StarRocksError, match="refused the caller's identity"):
        await session.execute("SELECT * FROM orders", role="ANALYST")
    assert _ran(server, "SELECT * FROM orders") == 0


def test_a_gateway_failure_leaves_a_with_block_intact() -> None:
    """Python sets ``__traceback__`` on an exception leaving a ``with`` block
    of a ``contextmanager``; a frozen failure used to refuse it and turn the
    error into ``FrozenInstanceError``."""
    from contextlib import contextmanager

    from app.sql_frontend.engine.gateway import GatewayFailure, GatewaySessionExpired

    @contextmanager
    def block():
        yield

    for failure in (GatewayFailure("engine unavailable"), GatewaySessionExpired("gone")):
        with pytest.raises(type(failure)) as raised, block():
            raise failure
        assert raised.value is failure and raised.value.__traceback__ is not None
        assert failure in {failure}  # hashable by identity


@pytest.mark.parametrize(
    ("failure", "unavailable"),
    [
        (gateway.GatewayFailure("failed to connect", unreachable=True), True),
        (gateway.GatewayFailure("busy", {"retryable": "yes"}), True),
        (gateway.GatewayFailure("denied", {"code": "LAKESPACE_PERMISSION_DENIED"}), False),
    ],
)
def test_an_outage_is_unavailable_and_a_refusal_is_not(failure, unavailable) -> None:
    # Callers answer 503 for an unavailable engine and 403 for a refusal.
    assert lakespace._engine_error(failure).engine_unavailable is unavailable


def test_a_gateway_error_keeps_its_code_message_hint_and_position() -> None:
    failure = gateway.GatewayFailure(
        "unknown property file_format",
        {"code": "LAKESPACE_INVALID_PROPERTY", "sqlstate": "22023", "hint": "use FORMAT",
         "line": "2", "column": "7"},
    )
    assert lakespace._engine_error(failure).engine_error == {
        "code": "LAKESPACE_INVALID_PROPERTY", "sqlstate": "22023",
        "message": "unknown property file_format", "hint": "use FORMAT", "line": 2, "column": 7,
    }
    # An outage or an error without a code has no engine error to show.
    outage = gateway.GatewayFailure("x", unreachable=True)
    assert lakespace._engine_error(outage).engine_error is None
    assert lakespace._engine_error(gateway.GatewayFailure("x")).engine_error is None


# ── service principals (W5 R7) ─────────────────────────────────────────


async def test_the_stream_writer_signs_in_as_itself_under_its_role(
    server, client, monkeypatch
) -> None:
    signer = Signer(server, monkeypatch)
    engine = StandInEngine(server, client)
    async with engine.connect_as_service_principal(
        "lakespace_stream_writer", "never-sent", purpose="stream_writer", role="STREAM_WRITER"
    ) as session:
        assert (session.principal, session._role) == ("lakespace_stream_writer", "stream_writer")
    (claims,) = (_claims(assertion)[1] for assertion in signer.signed)
    assert (claims["sub"], claims["kind"], claims["role"], claims["purpose"]) == (
        "lakespace_stream_writer", "service", "stream_writer", "stream_writer")
    assert "act" not in claims
    assert "never-sent" not in json.dumps(claims)


async def test_the_task_worker_acts_as_the_owner_for_named_task_work(
    server, client, monkeypatch
) -> None:
    signer = Signer(server, monkeypatch)
    engine = StandInEngine(server, client)
    async with engine.connect_as_service_principal(
        "task_worker", "", purpose="task_worker_impersonation", role="TASK_ROLE",
        acting_as=ActingAs("alice", "ANALYST", "task:42"),
    ) as session:
        # The gateway runs the session as the owner under the work's role.
        assert (session.principal, session._role) == ("alice", "analyst")
    (claims,) = (_claims(assertion)[1] for assertion in signer.signed)
    assert (claims["sub"], claims["role"], claims["purpose"]) == (
        "task_worker", "task_role", "task_worker_impersonation")
    assert claims["act"] == {"sub": "alice", "role": "analyst", "task": "task:42"}


async def test_the_task_worker_acts_as_a_feature_view_owner_for_its_scheduled_build(
    server, client, monkeypatch
) -> None:
    signer = Signer(server, monkeypatch)
    engine = StandInEngine(server, client)
    view = "feature_view:0f8e7d6c-5b4a-3928-1706-f5e4d3c2b1a0"
    async with engine.connect_as_service_principal(
        "task_worker", "", purpose="task_worker_impersonation", role="TASK_ROLE",
        acting_as=ActingAs("alice", "ANALYST", view),
    ) as session:
        assert (session.principal, session._role) == ("alice", "analyst")
    (claims,) = (_claims(assertion)[1] for assertion in signer.signed)
    assert claims["act"] == {"sub": "alice", "role": "analyst", "work_ref": view}


async def test_the_task_worker_acts_as_an_automation_owner_for_its_scheduled_run(
    server, client, monkeypatch
) -> None:
    signer = Signer(server, monkeypatch)
    engine = StandInEngine(server, client)
    work = "automation:0f8e7d6c-5b4a-3928-1706-f5e4d3c2b1a0"
    async with engine.connect_as_service_principal(
        "task_worker", "", purpose="task_worker_impersonation", role="TASK_ROLE",
        acting_as=ActingAs("alice", "ANALYST", work),
    ) as session:
        assert (session.principal, session._role) == ("alice", "analyst")
        # A long agent run signs in again as the same owner, role and automation.
        assert session._reopen is not None
    (claims,) = (_claims(assertion)[1] for assertion in signer.signed)
    assert claims["act"] == {"sub": "alice", "role": "analyst", "work_ref": work}


@pytest.mark.parametrize(
    ("principal", "purpose", "role", "acting_as", "reason"),
    [
        ("lakespace_stream_writer", "stream_writer", None, None, "its own role"),
        ("task_worker", "task_worker_impersonation", "TASK_ROLE", None, "task's owner"),
        # Callers that record no role or work reference are refused, never
        # defaulted, and a work kind the gateway does not take is refused.
        ("task_worker", "task_worker_impersonation", "TASK_ROLE", ActingAs("alice"),
         "recorded role"),
        ("task_worker", "task_worker_impersonation", "TASK_ROLE",
         ActingAs("alice", "ANALYST"), "recorded role"),
        ("task_worker", "task_worker_impersonation", "TASK_ROLE",
         ActingAs("alice", work="task:42"), "recorded role"),
        ("task_worker", "task_worker_impersonation", "TASK_ROLE",
         ActingAs("alice", "ANALYST", "pipe:9"), "pipe work"),
        # Only the task worker acts as an owner; the signer refuses another.
        ("other_worker", "task_worker_impersonation", "TASK_ROLE",
         ActingAs("alice", "ANALYST", "task:42"), "cannot sign in"),
        ("task_worker", "stream_writer", "TASK_ROLE",
         ActingAs("alice", "ANALYST", "task:42"), "cannot sign in"),
    ],
)
async def test_a_service_principal_is_refused_before_it_signs_in(
    server, client, monkeypatch, principal, purpose, role, acting_as, reason
) -> None:
    signer = Signer(server, monkeypatch)
    engine = StandInEngine(server, client)
    with pytest.raises(ServicePrincipalRefused, match=reason):
        async with engine.connect_as_service_principal(
            principal, "", purpose=purpose, role=role, acting_as=acting_as
        ):
            pass
    assert signer.signed == []


async def test_a_refused_service_assertion_reads_as_an_engine_refusal(
    server, client, monkeypatch
) -> None:
    Signer(server, monkeypatch).refuse = True
    with pytest.raises(StarRocksError, match="refused the caller's identity"):
        async with StandInEngine(server, client).connect_as_service_principal(
            "task_worker", "", purpose="task_worker_impersonation", role="TASK_ROLE",
            acting_as=ActingAs("carol", "ANALYST", "task:42"),
        ):
            pass


@pytest.mark.parametrize(
    "fields",
    [{"owner": ""}, {"owner": "alice", "role": ""}, {"owner": "alice", "work": "task:"},
     {"owner": "alice", "work": "42"}, {"owner": "alice", "work": "export:1"}],
)
def test_acting_as_names_an_owner_and_a_typed_work_reference(fields) -> None:
    with pytest.raises(ServicePrincipalRefused):
        ActingAs(**fields)


def test_only_a_syntax_analysis_session_opens_without_the_time_zone(monkeypatch, client) -> None:
    """The gateway answers a syntax analysis session nothing but analysis, so
    it must not be sent ``ALTER SESSION SET TIMEZONE`` when it opens."""
    from app.sql_frontend.engine.assertion import SYNTAX_ANALYSIS, TASK_WORKER_IMPERSONATION

    opened: dict[str, str | None] = {}

    def record(*_args, purpose, time_zone=None, **_kwargs):
        opened[purpose] = time_zone
        return object()

    monkeypatch.setattr(lakespace, "open_lakespace_session", record)
    monkeypatch.setattr("app.core.database.configured_timezone", lambda: "Asia/Jakarta")
    engine = lakespace.LakeSpaceEngine(client, AssertionKey("k1", Ed25519PrivateKey.generate()))
    for purpose in (SYNTAX_ANALYSIS, TASK_WORKER_IMPERSONATION):
        engine._open_service("svc", "svc_role", purpose, None)
    assert opened == {SYNTAX_ANALYSIS: None, TASK_WORKER_IMPERSONATION: "Asia/Jakarta"}
