"""NSQL-TXN-010 through the MySQL listener, signed Flight sessions and real Iceberg tables."""

from __future__ import annotations

import asyncio
import base64
import hmac
import os
import secrets
import ssl
from pathlib import Path
from uuid import uuid4

import asyncmy
import httpx
import pytest
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from app.common import audit
from app.core.config import settings
from app.modules.access_control.security_context import SecurityContext
from app.modules.auth.user_store import StoredUser
from app.proxy import engine_login
from app.proxy.server import MySQLProxyServer
from app.sql_frontend.engine import selection
from app.sql_frontend.engine.gateway import GatewayFailure, GatewaySessionExpired
from tests.unit.test_proxy_engine_login import _certificate

from .test_lakespace_dataset_inspection import RecordingLakeSpaceEngine
from .test_lakespace_gateway_e2e import KEY, running_gateway

pytestmark = pytest.mark.gateway


class TLSClient(asyncmy.connection.Connection):
    """asyncmy over TLS: it upgrades but never marks the link secure, so it would
    ask for the server's RSA key instead of sending the password the TLS-only
    login asks for."""

    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self._secure = self._ssl_context is not None


class FixtureLogin:
    """The user store's verdict for the disposable user, and the sessions it opened."""

    def __init__(self, password: str):
        self.password = password
        self.sessions: list = []

    async def sign_in(self, username: str, password: str) -> StoredUser:
        if username != "alice" or not hmac.compare_digest(password, self.password):
            raise engine_login.LoginRefused(1045, "Access denied")
        return StoredUser("alice", frozenset({"builder"}), "builder", must_change_password=False)

    def recording(self, open_engine_session):
        async def opened(*args, **kwargs):
            session, identity = await open_engine_session(*args, **kwargs)
            self.sessions.append(session)
            return session, identity

        return opened


@pytest.fixture
def lake(tmp_path, monkeypatch):
    directory = os.environ.get("LAKESPACE_ENGINE_CATALOG_STACK_DIR")
    if not directory:
        pytest.skip("requires the disposable native catalog stack")
    values = dict(
        line.split("=", 1)
        for file in (".env", "principals.env")
        for line in (Path(directory) / file).read_text().splitlines()
        if "=" in line
    )

    def credential(role):
        key = f"LAKESPACE_{role}_CLIENT"
        return values[f"{key}_ID"] + ":" + values[f"{key}_SECRET"]

    database = (
        f"host={values['LAKESPACE_ENGINE_DB_HOST']} port={values['LAKESPACE_ENGINE_DB_PORT']} "
        "dbname=lakespace_engine user=lakespace_engine_app "
        f"password={values['LAKESPACE_ENGINE_DB_APP_PASSWORD']}"
    )
    uri = values["LAKESPACE_CATALOG_POLARIS_URI"]
    catalog = values["LAKESPACE_CATALOG_NAME"]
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
        engine = RecordingLakeSpaceEngine(f"grpc://{address}")
        monkeypatch.setattr(selection, "_ENGINE", engine)
        realm = {"Polaris-Realm": values["LAKESPACE_POLARIS_REALM"]}
        with httpx.Client(base_url=uri + "/", headers=realm) as rest:
            token = rest.post(
                "v1/oauth/tokens",
                data={
                    "grant_type": "client_credentials",
                    "scope": "PRINCIPAL_ROLE:ALL",
                    "client_id": values["LAKESPACE_PLANNER_CLIENT_ID"],
                    "client_secret": values["LAKESPACE_PLANNER_CLIENT_SECRET"],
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


async def test_mysql_socket_loss_discards_staged_values(lake, monkeypatch, tmp_path):
    table, snapshots = lake
    password = secrets.token_urlsafe()
    login = FixtureLogin(password)

    async def persist(actor, identity, event, *, success):
        pass

    # On the gateway engine the listener signs clients in over TLS only.
    cert, key = _certificate(tmp_path)
    monkeypatch.setattr(settings, "PROXY_TLS_CERT_FILE", cert)
    monkeypatch.setattr(settings, "PROXY_TLS_KEY_FILE", key)
    monkeypatch.setattr(engine_login, "sign_in", login.sign_in)
    monkeypatch.setattr(
        engine_login, "open_engine_session", login.recording(engine_login.open_engine_session)
    )
    monkeypatch.setattr(audit, "_persist", persist)
    proxy = MySQLProxyServer(host="127.0.0.1", port=0)
    await proxy.start()

    async def connect():
        client = TLSClient(
            host="127.0.0.1",
            port=proxy.bound_port,
            user="alice",
            password=password,
            autocommit=True,
            connect_timeout=10,
            ssl=ssl.create_default_context(cafile=cert),
        )
        await client.connect()
        return client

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
        original = login.sessions[-1].handle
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
                    if error.code != "LAKESPACE_QUERY_CANCELLED":
                        raise
                await asyncio.sleep(0.02)

        fresh = await connect()
        clients.append(fresh)
        assert await execute(fresh, read) == [1, 2]
        assert await execute(observer, read) == [1, 2]
        assert snapshots() == (head, committed)

        # Losing the upstream session with the MySQL socket still open must
        # also refuse later writes on that socket: a new bearer would autocommit.
        gateway_session = login.sessions[-1].handle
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
