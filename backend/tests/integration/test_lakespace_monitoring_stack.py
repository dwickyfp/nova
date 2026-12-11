"""Monitoring on the LakeSpace gateway (W5 R1).

The monitoring page's running statements (``SHOW QUERIES``), stop
(``CANCEL QUERY``) and metrics summary (the ``Metrics`` Flight action) run in
the caller's own gateway session (``app.modules.monitoring.gateway``). The
gateway keeps query records in the engine database, so these tests use the
disposable catalog stack's engine database, with no StarRocks.
"""

from __future__ import annotations

import base64
import os
import uuid
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from app.core import security
from app.core.config import settings
from app.modules.access_control.security_context import SecurityContext
from app.modules.monitoring import gateway as monitoring
from app.modules.monitoring.service import monitoring_service
from app.sql_frontend.engine import selection

from .test_lakespace_dataset_inspection import RecordingLakeSpaceEngine, catalog_config
from .test_lakespace_gateway_e2e import KEY, _studio_user, running_gateway

pytestmark = pytest.mark.gateway


def _actor(name: str, role: str) -> SecurityContext:
    return SecurityContext.from_session(_studio_user(name, role))


@pytest.fixture
def engine(tmp_path, monkeypatch):
    stack = os.environ.get("LAKESPACE_INSPECT_TEST_CATALOG")
    if not stack:
        pytest.skip("requires the disposable catalog stack's engine database")
    # The signed-in sessions carry an encrypted session password.
    monkeypatch.setattr(settings, "FERNET_KEY", Fernet.generate_key().decode())
    monkeypatch.setattr(security, "_fernet", None)
    emp = tmp_path / "emp.parquet"
    pq.write_table(pa.table({"name": ["ana", "bo"]}), emp)
    config = {
        "listen": "127.0.0.1:0",
        "coordinator": {"db": catalog_config(Path(stack))["engine_db"],
                        "name": "monitoring_" + uuid.uuid4().hex[:12]},
        "tables": [{"name": "lakespace.public.emp", "parquet": str(emp)}],
        "assertion_keys": {KEY.kid: base64.b64encode(
            KEY.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        ).decode()},
        "users": [{"name": "alice", "roles": ["analyst"]}, {"name": "bob", "roles": ["reader"]},
                  {"name": "ops", "roles": ["accountadmin"]}],
        "roles": [{"name": "analyst", "grants": [{"table": "lakespace.public.emp"}]},
                  {"name": "reader", "grants": [{"table": "lakespace.public.emp"}]},
                  {"name": "accountadmin", "grants": []}],
    }
    with running_gateway(config, tmp_path, tmp_path / "audit.log") as address:
        lakespace = RecordingLakeSpaceEngine("grpc://" + address)
        monkeypatch.setattr(selection, "_ENGINE", lakespace)  # what current_engine() returns
        try:
            yield lakespace
        finally:
            lakespace._client.close()


async def _queries(actor: SecurityContext) -> list[dict]:
    async with monitoring._session(actor) as session:
        result = await session.execute("SHOW QUERIES", role=actor.active_role)
    return [dict(zip(result.columns, row, strict=False)) for row in result.rows]


async def _read(actor: SecurityContext) -> None:
    async with monitoring._session(actor) as session:
        await session.execute("SELECT name FROM lakespace.public.emp", role=actor.active_role)


async def test_the_gateway_decides_whose_statements_a_caller_sees(engine) -> None:
    alice, bob, ops = _actor("alice", "analyst"), _actor("bob", "reader"), \
        _actor("ops", "accountadmin")
    assert monitoring.on_lakespace()
    await _read(alice)
    assert {q["user_name"] for q in await _queries(alice)} == {"alice"}
    assert all(q["user_name"] != "alice" for q in await _queries(bob))
    assert "alice" in {q["user_name"] for q in await _queries(ops)}
    # The page lists only running statements, never with their text.
    running = await monitoring_service.get_active_queries(actor=alice)
    assert all(q["user"] == "alice" and q["info"] is None for q in running)


async def test_only_accountadmin_reads_the_gateway_metrics(engine) -> None:
    await _read(_actor("alice", "analyst"))
    refused = await monitoring_service.get_fe_metrics_summary(actor=_actor("alice", "analyst"))
    assert refused == {}  # the gateway refuses the metrics action to analyst
    summary = await monitoring_service.get_fe_metrics_summary(
        actor=_actor("ops", "accountadmin")
    )
    assert summary["query_total"] >= 1 and summary["query_success"] >= 1


async def test_a_stop_for_an_unknown_or_malformed_query_is_refused(engine, monkeypatch) -> None:
    from app.modules.monitoring import service as service_module

    # The stop is audited before and after the gateway answers; this stack has
    # no metadata database, so the audit records are captured here.
    audited: list[str] = []

    async def audit(**event):
        audited.append(event["status"])
        return f"request-{len(audited)}"

    monkeypatch.setattr(service_module, "write_audit_log", audit)
    alice = _actor("alice", "analyst")
    assert await monitoring_service.kill_query("not-a-query-id", actor=alice) is False
    assert engine.opened == []  # refused before any gateway session opens
    assert audited == []
    assert await monitoring_service.kill_query(str(uuid.uuid4()), actor=alice) is False
    assert engine.opened == [("alice", "analyst", 3)]
    assert audited == ["STARTED", "UNCONFIRMED"]
