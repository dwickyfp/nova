"""A signed Flight SQL session reads a separate TLS PostgreSQL database through the broker."""

import asyncio
import base64
import os
import socket
from contextlib import AsyncExitStack
from pathlib import Path
from uuid import uuid4

import fakeredis.aioredis
import psycopg
import pytest
import uvicorn
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import FastAPI
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from app.core import metadata_scope
from app.core.config import settings
from app.core.metadata_db import MetadataDatabase
from app.core.metadata_schema import load_migrations
from app.core.redis import session_store
from app.modules.access_control.security_context import SecurityContext
from app.modules.catalog import credential_broker
from app.modules.catalog.postgres_binding import gateway_binding
from app.modules.catalog.sources import parse_endpoint
from app.modules.pipes.gateway import GatewayPipeError
from app.modules.pipes.migration import _gateway
from app.sql_frontend.engine import selection, starrocks
from app.sql_frontend.engine.gateway import GatewayClient
from app.sql_frontend.engine.lakespace import LakeSpaceEngine

from .test_metadata_bootstrap import environment  # noqa: F401
from .test_metadata_catalog import catalogs, connection  # noqa: F401
from .test_nova_dataset_inspection import catalog_config
from .test_nova_gateway_e2e import KEY, running_gateway

pytestmark = [pytest.mark.gateway, pytest.mark.metadata_pg]


async def test_linked_postgres_read_and_credential_refusals(catalogs, tmp_path, monkeypatch):  # noqa: F811
    stack = os.environ.get("LAKESPACE_INSPECT_TEST_CATALOG")
    if not stack:
        pytest.skip("requires the engine catalog stack")
    env = catalogs.environment
    params = conninfo_to_dict(env.config.dsn)
    ca = Path(params["sslrootcert"])
    suffix = uuid4().hex[:12]
    source, login, linked, name = (prefix + suffix for prefix in ("src", "reader", "sales", "pg"))
    password = uuid4().hex
    port = int(params["port"])
    endpoint = f"localhost:{port}/{source}"
    callback = Ed25519PrivateKey.generate()
    keyfile = tmp_path / "callback.key"
    keyfile.touch(mode=0o600)
    keyfile.write_bytes(base64.b64encode(callback.private_bytes_raw()))
    monkeypatch.setattr(
        settings,
        "LAKESPACE_GATEWAY_CALLBACK_KEYS",
        {"reader": base64.b64encode(callback.public_key().public_bytes_raw()).decode()},
    )
    monkeypatch.setattr(settings, "LAKESPACE_TENANT", "tenant")
    table = f"{linked}.public.orders"
    actor = SecurityContext("alice", "ADMIN", session_id="linked-reader")
    run = _gateway(actor)
    async with AsyncExitStack() as cleanup:
        await env.admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(source)))
        await env.admin.execute(
            sql.SQL("CREATE ROLE {} LOGIN PASSWORD {}").format(
                sql.Identifier(login), sql.Literal(password)
            )
        )
        cleanup.push_async_callback(
            env.admin.execute, sql.SQL("DROP ROLE {}").format(sql.Identifier(login))
        )
        cleanup.push_async_callback(
            env.admin.execute, sql.SQL("DROP DATABASE {}").format(sql.Identifier(source))
        )
        async with await psycopg.AsyncConnection.connect(
            make_conninfo(env.config.dsn, dbname=source)
        ) as pg:
            await pg.execute("CREATE TABLE orders(id integer, label text)")
            await pg.execute("INSERT INTO orders VALUES (1,'one'),(2,'two')")
            await pg.execute(sql.SQL("GRANT SELECT ON orders TO {}").format(sql.Identifier(login)))

        db = MetadataDatabase(env.role_config("nova_meta_web"))
        await db.open(schema_version=len(load_migrations()), metadata_epoch=catalogs.epoch)
        cleanup.push_async_callback(db.close)
        monkeypatch.setattr(metadata_scope, "metadata_db", lambda: db)
        redis = fakeredis.aioredis.FakeRedis()
        cleanup.push_async_callback(redis.aclose)
        monkeypatch.setattr(session_store, "_redis", redis)
        app = FastAPI()
        app.include_router(credential_broker.router)
        sock = cleanup.enter_context(socket.socket())
        sock.bind(("127.0.0.1", 0))
        server = uvicorn.Server(
            uvicorn.Config(
                app,
                ssl_certfile=str(ca.with_name("server.crt")),
                ssl_keyfile=str(ca.with_name("server.key")),
                access_log=False,
                log_level="error",
            )
        )
        serving = asyncio.create_task(server.serve(sockets=[sock]))
        cleanup.push_async_callback(asyncio.wait_for, serving, 5)
        cleanup.callback(setattr, server, "should_exit", True)
        async with asyncio.timeout(5):
            while not server.started:
                await asyncio.sleep(0.02)
        config = {
            "listen": "127.0.0.1:0",
            "coordinator": {"db": catalog_config(Path(stack))["engine_db"], "name": linked},
            "assertion_keys": {
                KEY.kid: base64.b64encode(KEY.private_key.public_key().public_bytes_raw()).decode()
            },
            "postgres_reader": {
                "broker_url": f"https://localhost:{sock.getsockname()[1]}/postgres-reader",
                "broker_ca": str(ca),
                "source_ca": str(ca),
                "tenant": "tenant",
                "signing_key_id": "reader",
                "signing_key": {"file": str(keyfile)},
            },
            "users": [{"name": "alice", "roles": ["admin"]}, {"name": "bo", "roles": ["reader"]}],
            "roles": [
                {
                    "name": "admin",
                    "grants": [{"table": table}],
                    "privileges": [
                        {"privilege": "create database", "on": "account"},
                        {"privilege": "create connection", "on": "account"},
                    ],
                },
                {
                    "name": "reader",
                    "grants": [{"table": table}],
                    "privileges": [{"privilege": "usage", "on": linked}],
                },
            ],
        }
        address = cleanup.enter_context(running_gateway(config, tmp_path, tmp_path / "audit.log"))
        engine = LakeSpaceEngine(
            GatewayClient("grpc://" + address), KEY, system=starrocks.StarRocksEngine()
        )
        monkeypatch.setattr(selection, "_ENGINE", engine)
        await run(
            f"CREATE CONNECTION {name} TYPE = POSTGRES ENDPOINT = '{endpoint}' SECRET = 'nova://{name}'"
        )
        cleanup.push_async_callback(run, f"DROP CONNECTION {name}")
        await run(f"CREATE DATABASE {linked} FROM CONNECTION {name}")
        cleanup.push_async_callback(run, f"DROP DATABASE {linked}")
        binding = await gateway_binding(name, actor, parse_endpoint("postgres", endpoint))
        assert binding is not None
        async with catalogs.transaction() as (repo, _):
            await repo.create_connection(
                connection(
                    name=name,
                    host="localhost",
                    port=port,
                    database_name=source,
                    secret_ref=f"nova://{name}",
                )
            )
            await repo.put_credentials(name, login, password, binding=binding)
        select = f"SELECT label FROM {table} WHERE id >= 2"
        assert await run(select) == [{"label": "two"}]

        async def vends():
            return await catalogs.admin(
                "SELECT status FROM nova_meta.audit_log WHERE action='VEND_POSTGRES_READER' "
                "AND object_name=%s ORDER BY event_time",
                (str(binding.connection_id),),
            )

        previous = await vends()
        assert previous and all(r["status"] == "SUCCESS" for r in previous)
        with pytest.raises(GatewayPipeError):
            await _gateway(SecurityContext("bo", "READER", session_id="missing-usage"))(select)
        assert await vends() == previous
        with pytest.raises(GatewayPipeError, match="read-only"):
            await run(f"DELETE FROM {table}")
        await run(f"ALTER CONNECTION {name} SET ENDPOINT = 'localhost:{port}/changed'")
        await run(f"ALTER CONNECTION {name} SET ENDPOINT = '{endpoint}'")
        with pytest.raises(GatewayPipeError):
            await run(select)
        refused = (await vends())[len(previous) :]
        assert refused and all(r["status"] == "DENIED" for r in refused)
        assert password not in (tmp_path / "audit.log").read_text()
