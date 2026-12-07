"""The Streams API on a writable gateway (W5 R1).

On LakeSpace a stream's changes are its source table's own commits, so the
change record commits in the same engine transaction as the data. The Streams
API reads ``SHOW STREAMS`` in the caller's gateway session under the active
role, and a consuming ``INSERT`` moves the stream's offset only when the sink
write commits. These tests run against the disposable catalog stack, with no
StarRocks and no administrative identity.
"""

from __future__ import annotations

import base64
import os
from collections.abc import Callable
from pathlib import Path
from uuid import uuid4

import pytest
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi import HTTPException

from app.core import security
from app.core.config import settings
from app.modules.streams import router
from app.sql_frontend.engine import selection, starrocks
from app.sql_frontend.engine.assertion import sign_assertion
from app.sql_frontend.engine.gateway import GatewayClient
from app.sql_frontend.engine.lakespace import LakeSpaceEngine

from .test_nova_dataset_inspection import catalog_config
from .test_nova_gateway_e2e import KEY, _studio_user, running_gateway

pytestmark = pytest.mark.gateway


def _builder() -> dict:
    return _studio_user("cy", "builder")


def _reader() -> dict:
    return _studio_user("bob", "reader")


@pytest.fixture
def streams(tmp_path, monkeypatch):
    """A gateway where ``builder`` owns a source, a sink and a stream on the
    source, and ``reader`` holds no grant. The stream is created after the
    source's first commit, and one commit follows it."""
    stack = os.environ.get("LAKESPACE_INSPECT_TEST_CATALOG")
    if not stack:
        pytest.skip("requires the disposable catalog stack")
    monkeypatch.setattr(settings, "FERNET_KEY", Fernet.generate_key().decode())
    monkeypatch.setattr(security, "_fernet", None)
    run_id = uuid4().hex[:12]
    database = "streams_" + run_id
    schema_name = f"cdc_{run_id}"
    schema = f"{database}.{schema_name}"
    source, sink, feed = (f"{schema}.{name}" for name in ("orders", "orders_copy", "feed"))
    config = {
        "coordinator": {
            "db": catalog_config(Path(stack))["engine_db"],
            "name": database.replace("_", "-"),
        },
        "listen": "127.0.0.1:0",
        "assertion_keys": {
            KEY.kid: base64.b64encode(
                KEY.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
            ).decode()
        },
        "databases": [{"name": database, "iceberg": catalog_config(Path(stack))}],
        "users": [
            {"name": "cy", "roles": ["builder"]},
            {"name": "bob", "roles": ["reader"]},
        ],
        "roles": [
            {
                "name": "builder",
                "grants": [{"table": source}, {"table": sink}, {"table": feed}],
                "privileges": [
                    {"privilege": "create", "on": database},
                    {"privilege": "create", "on": schema},
                    {"privilege": "ownership", "on": schema},
                    {"privilege": "ownership", "on": source},
                    {"privilege": "ownership", "on": sink},
                    {"privilege": "ownership", "on": feed},
                ],
            },
            {"name": "reader", "grants": []},
        ],
    }
    with running_gateway(config, tmp_path, tmp_path / "audit.log") as address:
        client = GatewayClient("grpc://" + address)
        engine = LakeSpaceEngine(
            GatewayClient("grpc://" + address, timeout_seconds=30),
            KEY,
            system=starrocks.StarRocksEngine(),
        )
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        monkeypatch.setattr(settings, "LAKESPACE_ENGINE_DATABASE", database)
        try:
            assertion = sign_assertion(
                KEY, principal="cy", role="builder", security_context_version=1, session="setup"
            )
            with client.open_session(assertion) as builder:

                def run(sql: str) -> list:
                    return list(builder.query(sql).batches)

                run(f"CREATE SCHEMA {schema}")
                for table in (source, sink):
                    run(f"CREATE TABLE {table} (id BIGINT NOT NULL, v BIGINT)")
                run(f"INSERT INTO {source} VALUES (1, 10)")
                run(f"CREATE STREAM {feed} ON TABLE {source}")
                run(f"INSERT INTO {source} VALUES (2, 20), (3, 30)")
                try:
                    yield {
                        "database": database,
                        "schema": schema_name,
                        "source": source,
                        "sink": sink,
                        "feed": feed,
                        "run": run,
                    }
                finally:
                    run(f"DROP STREAM {feed}")
                    for table in (sink, source):
                        run(f"DROP TABLE {table}")
                    run(f"DROP SCHEMA {schema}")
        finally:
            client.close()
            engine._client.close()


async def _status(streams: dict) -> dict:
    return await router.stream_status(streams["database"], "feed", _builder())


async def test_show_streams_lists_the_stream_under_the_active_role(streams) -> None:
    listed = await router.list_streams(streams["database"], _builder())

    assert listed["count"] == 1
    stream = listed["streams"][0]
    assert stream["name"] == f"{streams['schema']}.feed"
    assert stream["database"] == streams["database"]
    assert stream["stream_id"] == streams["feed"]
    assert stream["source"] == streams["source"]
    assert stream["status"] == "READY"

    status = await router.stream_status(
        streams["database"], f"{streams['schema']}.feed", _builder()
    )
    assert status["offset"] is not None
    assert status["head"] != status["offset"]
    assert status["pending_commits"] == 1
    assert status["has_data"] is True
    backlog = await router.stream_backlog(streams["database"], "feed", _builder())
    assert backlog["pending_commits"] == 1


async def test_a_role_without_a_grant_sees_no_stream(streams) -> None:
    listed = await router.list_streams(streams["database"], _reader())
    assert listed == {"streams": [], "count": 0}

    with pytest.raises(HTTPException) as refused:
        await router.stream_status(streams["database"], "feed", _reader())
    assert refused.value.status_code == 404
    assert refused.value.detail["code"] == "STREAM_NOT_FOUND"


async def test_consumption_moves_the_offset_only_when_the_sink_commits(streams) -> None:
    run: Callable[[str], list] = streams["run"]
    before = await _status(streams)
    copy = f"INSERT INTO {streams['sink']} SELECT id, v FROM {streams['feed']}"

    # A rolled-back consumption leaves the offset and the changes where they were.
    run("BEGIN")
    run(copy)
    assert (await _status(streams))["offset"] == before["offset"]
    run("ROLLBACK")
    after_rollback = await _status(streams)
    assert after_rollback["offset"] == before["offset"]
    assert after_rollback["pending_commits"] == 1

    # Until COMMIT another session still sees the old offset; after it, none pending.
    run("BEGIN")
    run(copy)
    assert (await _status(streams))["offset"] == before["offset"]
    run("COMMIT")
    consumed = await _status(streams)
    assert consumed["offset"] == before["head"]
    assert consumed["pending_commits"] == 0
    assert consumed["has_data"] is False
    # The sink holds the two changes, and only from the committed consumption.
    copied = run(f"SELECT id FROM {streams['sink']} ORDER BY id")
    assert [i for batch in copied for i in batch.column(0).to_pylist()] == [2, 3]


async def test_the_consumption_history_is_not_served_in_w5(streams) -> None:
    with pytest.raises(HTTPException) as refused:
        await router.stream_consumptions(streams["database"], "feed", user=_builder())

    assert refused.value.status_code == 501
    assert refused.value.detail["code"] == "STREAM_NOT_SERVED"
