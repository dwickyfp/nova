"""Worksheet scripts and transactions on a writable gateway (W5 R1).

The worksheet sends a script to the caller's gateway session, which
classifies it; the app runs each admitted statement on that same session.
These tests run that path against the disposable catalog stack, with no
StarRocks: a script's session statements carry to the statements after them,
``BEGIN``...``COMMIT`` commits as one transaction, and a transaction the script
leaves open or that fails is rolled back with a notice.
"""

from __future__ import annotations

import base64
import os
from pathlib import Path
from uuid import uuid4

import pytest
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from app.modules.access_control.security_context import SecurityContext
from app.modules.query.worksheet import WorksheetResult, WorksheetRoleChange, run_worksheet
from app.modules.query.worksheet_session import (
    FAILED_TRANSACTION_ROLLED_BACK,
    OPEN_TRANSACTION_ROLLED_BACK,
)
from app.sql_frontend.engine import selection, starrocks
from app.sql_frontend.engine.gateway import GatewayClient
from app.sql_frontend.engine.lakespace import LakeSpaceEngine

from .test_nova_dataset_inspection import catalog_config
from .test_nova_gateway_e2e import KEY, running_gateway

pytestmark = pytest.mark.gateway


def _owner(version: int = 1) -> SecurityContext:
    return SecurityContext(principal="owner", active_role="builder",
                           session_id="worksheet-test", security_context_version=version)


@pytest.fixture
def lake(tmp_path, monkeypatch):
    stack = os.environ.get("LAKESPACE_INSPECT_TEST_CATALOG")
    if not stack:
        pytest.skip("requires the disposable catalog stack")
    namespace = "worksheet_" + uuid4().hex
    schema = "lake." + namespace
    table = schema + ".ledger"
    iceberg = catalog_config(Path(stack))
    config = {
        "coordinator": {"db": iceberg["engine_db"], "name": namespace},
        "listen": "127.0.0.1:0",
        "assertion_keys": {KEY.kid: base64.b64encode(
            KEY.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        ).decode()},
        "databases": [{"name": "lake", "iceberg": iceberg}],
        "users": [{"name": "owner", "roles": ["builder", "reader"]}],
        "roles": [
            {"name": "builder", "grants": [{"table": table}], "privileges": [
                {"privilege": "create", "on": "lake"}, {"privilege": "create", "on": schema},
                {"privilege": "ownership", "on": schema}, {"privilege": "ownership", "on": table},
            ]},
            {"name": "reader", "grants": []},
        ],
    }
    with running_gateway(config, tmp_path, tmp_path / "audit.log") as address:
        engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=30), KEY,
                            system=starrocks.StarRocksEngine())
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        try:
            yield schema, table
        finally:
            engine._client.close()


async def _run(sql: str, **options) -> list[WorksheetResult]:
    ran = await run_worksheet(
        sql, _owner(), database=options.pop("database", "lake"), schema=None,
        max_rows=100, confirm=options.pop("confirm", True), allow_stage_export=False,
    )
    assert not isinstance(ran, WorksheetRoleChange)
    return ran


async def _create(schema: str, table: str) -> None:
    created = await _run(f"CREATE SCHEMA {schema}; "
                         f"CREATE TABLE {table} (id BIGINT NOT NULL, note VARCHAR)")
    assert [r.result.error for r in created] == [None, None]


async def _ids(table: str) -> list[list]:
    (read,) = await _run(f"SELECT id FROM {table} ORDER BY id")
    assert read.result.error is None, read.result.error
    return read.result.rows


async def test_a_script_keeps_its_session_and_commits_one_transaction(lake) -> None:
    schema, table = lake
    await _create(schema, table)
    name = table.rsplit(".", 1)[1]
    script = (f"USE SCHEMA {schema}; BEGIN; INSERT INTO {name} VALUES (1, 'a'); "
              f"INSERT INTO {name} VALUES (2, 'b'); COMMIT; SELECT count(*) FROM {name}")
    results = await _run(script)
    assert [r.result.error for r in results] == [None] * 6
    # USE SCHEMA carried to the statements after it, on the same session.
    assert (results[-1].database, results[-1].schema) == ("lake", schema.split(".", 1)[1])
    assert results[-1].result.rows == [[2]]
    assert not any(r.result.warnings for r in results)
    assert await _ids(table) == [[1], [2]]


async def test_a_transaction_left_open_is_rolled_back_with_a_notice(lake) -> None:
    schema, table = lake
    await _create(schema, table)
    results = await _run(f"BEGIN; INSERT INTO {table} VALUES (7, 'open')")
    assert [r.result.error for r in results] == [None, None]
    assert OPEN_TRANSACTION_ROLLED_BACK in results[-1].result.warnings
    assert await _ids(table) == []


async def test_a_failed_statement_rolls_back_the_transaction(lake) -> None:
    schema, table = lake
    await _create(schema, table)
    results = await _run(
        f"BEGIN; INSERT INTO {table} VALUES (8, 'kept?'); "
        f"INSERT INTO {table} VALUES (NULL, 'refused')"
    )
    assert results[0].result.error is None and results[1].result.error is None
    assert results[-1].result.error  # the NOT NULL column refuses the row
    assert FAILED_TRANSACTION_ROLLED_BACK in results[-1].result.warnings
    assert await _ids(table) == []  # the first insert never committed


async def test_use_role_is_returned_to_the_session_not_run(lake) -> None:
    ran = await run_worksheet(
        "USE ROLE reader", _owner(), database="lake", schema=None, max_rows=10,
        confirm=False, allow_stage_export=False,
    )
    assert isinstance(ran, WorksheetRoleChange) and ran.role.casefold() == "reader"
