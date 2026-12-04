"""NSQL-TXN-010 through the MySQL listener, signed Flight sessions and real Iceberg tables."""

from __future__ import annotations

import asyncio
import base64
import hmac
import os
import secrets
from contextlib import asynccontextmanager
from pathlib import Path
from uuid import uuid4

import asyncmy
import httpx
import pytest
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from app.common import audit
from app.modules.access_control.security_context import SecurityContext
from app.proxy.auth import AuthenticationError
from app.proxy.protocol import generate_scramble, scramble_native_password
from app.proxy.server import MySQLProxyServer
from app.sql_frontend.engine import current_engine, selection
from app.sql_frontend.engine.gateway import GatewayFailure, GatewaySessionExpired

from .test_nova_dataset_inspection import RecordingNovaEngine
from .test_nova_gateway_e2e import KEY, running_gateway

pytestmark = pytest.mark.gateway


class FixtureLogin:
    """Verify the wire challenge with the disposable user's credential before signing in."""

    connection_id = 0

    def __init__(self, password: str):
        self.scramble = generate_scramble()
        self.expected = scramble_native_password(password, self.scramble)
        self.principal = None
        self.session = None

    async def finish(self, *, username, auth_response, database):
        if username != "alice" or not hmac.compare_digest(auth_response, self.expected):
            raise AuthenticationError("Access denied")
        self.principal = username

    @asynccontextmanager
    async def client_session(self, *, session_id):
        assert self.principal == "alice"
        actor = SecurityContext(self.principal, "builder", session_id=session_id)
        caller = current_engine().connect_as_caller(self.principal, "", identity=actor)
        async with caller as session:
            self.session = session
            yield session

    async def close(self):
        pass


@pytest.fixture
def lake(tmp_path, monkeypatch):
    directory = os.environ.get("NOVA_ENGINE_CATALOG_STACK_DIR")
    if not directory:
        pytest.skip("requires the disposable native catalog stack")
    values = dict(
        line.split("=", 1)
        for file in (".env", "principals.env")
        for line in (Path(directory) / file).read_text().splitlines()
        if "=" in line
    )

    def credential(role):
        return values[f"NOVA_{role}_CLIENT_ID"] + ":" + values[f"NOVA_{role}_CLIENT_SECRET"]

    database = (
        f"host={values['NOVA_ENGINE_DB_HOST']} port={values['NOVA_ENGINE_DB_PORT']} "
        "dbname=nova_engine user=nova_engine_app "
        f"password={values['NOVA_ENGINE_DB_APP_PASSWORD']}"
    )
    uri = values["NOVA_CATALOG_POLARIS_URI"]
    catalog = values["NOVA_CATALOG_NAME"]
    namespace = "mysql_" + uuid4().hex
    schema = f"lake.{namespace}"
    table = f"{schema}.items"
    config = {
        "listen": "127.0.0.1:0",
        "assertion_keys": {
            KEY.kid: base64.b64encode(
                KEY.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
            ).decode()
        },
        "coordinator": {"db": database, "name": namespace},
        "databases": [
            {
                "name": "lake",
                "iceberg": {
                    "uri": uri,
                    "warehouse": catalog,
                    "credential": credential("PLANNER"),
                    "ddl_credential": credential("WRITER"),
                    "engine_db": database,
                    "lake_root": f"s3://{values['LAKE_BUCKET']}/warehouse",
                    "storage": {"s3.region": "us-east-1", "s3.path-style-access": "true"},
                },
            }
        ],
        "users": [{"name": "alice", "roles": ["builder"]}],
        "roles": [
            {
                "name": "builder",
                "grants": [{"table": table}],
                "privileges": [
                    {"privilege": "create", "on": "lake"},
                    {"privilege": "create", "on": schema},
                    {"privilege": "ownership", "on": schema},
                    {"privilege": "ownership", "on": table},
                ],
            }
        ],
    }
    with running_gateway(config, tmp_path, tmp_path / "gateway.log") as address:
        engine = RecordingNovaEngine(f"grpc://{address}")
        monkeypatch.setattr(selection, "_ENGINE", engine)
        with httpx.Client(base_url=uri + "/", headers={"Polaris-Realm": "nova"}) as rest:
            token = rest.post(
                "v1/oauth/tokens",
                data={
                    "grant_type": "client_credentials",
                    "scope": "PRINCIPAL_ROLE:ALL",
                    "client_id": values["NOVA_PLANNER_CLIENT_ID"],
                    "client_secret": values["NOVA_PLANNER_CLIENT_SECRET"],
                },
            )
            token.raise_for_status()
            rest.headers["Authorization"] = "Bearer " + token.json()["access_token"]

            def snapshots():
                response = rest.get(f"v1/{catalog}/namespaces/{namespace}/tables/items")
                response.raise_for_status()
                md = response.json()["metadata"]
                return md.get("current-snapshot-id"), [
                    (s["snapshot-id"], s.get("parent-snapshot-id")) for s in md.get("snapshots", [])
                ]

            setup = engine._open(SecurityContext("alice", "builder", session_id="setup"))
            try:
                for sql in [f"CREATE SCHEMA {schema}", f"CREATE TABLE {table} (id BIGINT)"]:
                    list(setup.handle.query(sql).batches)
                try:
                    yield table, snapshots
                finally:
                    for sql in [f"DROP TABLE {table}", f"DROP SCHEMA {schema}"]:
                        list(setup.handle.query(sql).batches)
            finally:
                setup.discard()
                engine._client.close()


async def test_mysql_socket_loss_discards_staged_values(lake, monkeypatch):
    table, snapshots = lake
    password = secrets.token_urlsafe()
    logins = []

    async def login():
        binding = FixtureLogin(password)
        logins.append(binding)
        return binding

    async def persist(actor, identity, event, *, success):
        pass

    monkeypatch.setattr("app.proxy.connection.open_starrocks_login", login)
    monkeypatch.setattr(audit, "_persist", persist)
    proxy = MySQLProxyServer(host="127.0.0.1", port=0)
    await proxy.start()

    async def connect():
        return await asyncmy.connect(
            host="127.0.0.1",
            port=proxy.bound_port,
            user="alice",
            password=password,
            autocommit=True,
            connect_timeout=10,
        )

    async def execute(client, sql):
        async with client.cursor() as cursor:
            await cursor.execute(sql)
            if cursor.description:
                return [r[0] for r in await cursor.fetchall()]
            return cursor.rowcount

    read = f"SELECT id FROM {table} ORDER BY id"
    insert = f"INSERT INTO {table} VALUES"
    clients = []
    try:
        writer = await connect()
        clients.append(writer)
        original = logins[-1].session.handle
        observer = await connect()
        clients.append(observer)
        assert await execute(writer, f"{insert} (1)") == 1
        parent, history = snapshots()
        assert parent is not None

        await execute(writer, "BEGIN")
        assert await execute(writer, f"{insert} (2)") == 1
        assert await execute(writer, read) == [1, 2]
        assert await execute(observer, read) == [1]
        assert snapshots() == (parent, history)
        await execute(writer, "COMMIT")
        head, committed = snapshots()
        assert head != parent
        assert sorted(committed) == sorted([*history, (head, parent)])
        assert await execute(observer, read) == [1, 2]

        await execute(writer, "BEGIN")
        assert await execute(writer, f"{insert} (3)") == 1
        assert await execute(writer, read) == [1, 2, 3]
        await execute(writer, "ROLLBACK")
        after_rollback = await connect()
        clients.append(after_rollback)
        assert await execute(after_rollback, read) == [1, 2]
        assert await execute(writer, read) == [1, 2]
        assert snapshots() == (head, committed)

        await execute(writer, "BEGIN")
        assert await execute(writer, f"{insert} (4)") == 1
        assert await execute(writer, read) == [1, 2, 4]
        assert await execute(observer, read) == [1, 2]
        writer.close()  # asyncmy closes TCP directly without sending COM_QUIT.

        async with asyncio.timeout(10):
            while True:
                try:
                    await asyncio.to_thread(lambda: list(original.query("SELECT 1").batches))
                except GatewaySessionExpired:
                    break
                except GatewayFailure as error:
                    # The socket's close can cancel a probe already running;
                    # only a refused session proves the close finished.
                    if error.code != "NOVA_QUERY_CANCELLED":
                        raise
                await asyncio.sleep(0.02)

        fresh = await connect()
        clients.append(fresh)
        assert await execute(fresh, read) == [1, 2]
        assert await execute(observer, read) == [1, 2]
        assert snapshots() == (head, committed)

        # Losing the upstream session with the MySQL socket still open must
        # also refuse later writes on that socket: a new bearer would autocommit.
        gateway_session = logins[-1].session.handle
        await execute(fresh, "BEGIN")
        assert await execute(fresh, f"{insert} (5)") == 1
        await asyncio.to_thread(gateway_session.close)
        with pytest.raises(asyncmy.errors.DatabaseError):
            await execute(fresh, f"{insert} (6)")
        assert await execute(observer, read) == [1, 2]
        assert snapshots() == (head, committed)
    finally:
        for client in clients:
            client.close()
        await proxy.stop()
