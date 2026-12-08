"""Owners and grantees write, track and load under the policy store.

The gateway runs on the CI catalog stack with the policy store on the
disposable PG17 metadata fixture, its only source of grants. A role that is
not an administrator creates a schema, and in it a table, a stream, a stage
and a pipe. It owns each one, and an owner holds every privilege on its
object (grammar/governance.md section 2), so no grant comes between creating
an object and using it. Before the fix, such an owner was refused
``UPDATE``, ``DELETE``, ``CREATE STREAM`` and ``DESCRIBE STREAM`` ("cannot
read table"): those checks asked the gateway configuration for the table and
not the store. The same owner could not ``OPERATE`` or ``DROP`` its pipe. A
second role granted ``SELECT``, ``UPDATE`` and ``DELETE`` on the table
changes its rows through those grants.
"""

from __future__ import annotations

from contextlib import AsyncExitStack
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest

from app.modules.access_control.security_context import SecurityContext
from app.modules.pipes import migration as m
from app.sql_frontend.engine import selection
from app.sql_frontend.engine.gateway import GatewayClient
from app.sql_frontend.engine.lakespace import LakeSpaceEngine
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import store  # noqa: F401

from . import policy_store_seed as seed
from .test_nova_gateway_e2e import KEY, running_gateway
from .test_users_lakespace_privileges_stack import _config

pytestmark = [pytest.mark.gateway, pytest.mark.metadata_pg]


def _as(user: str, role: str) -> Any:
    """Runs SQL on the gateway as ``user`` under ``role``."""
    return m._gateway(SecurityContext(user, role, session_id=f"owner-{uuid4().hex[:16]}"))


async def _step(run: Any, sql: str) -> list[dict[str, Any]]:
    """``run(sql)``; a refusal fails the test with the statement it refused."""
    try:
        return await run(sql)
    except Exception as refused:
        raise AssertionError(f"{sql!r} was refused: {refused}") from refused


async def test_an_owner_writes_tracks_and_loads_its_own_objects(
    store, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    suffix = uuid4().hex[:12]
    database = f"own_{suffix}"
    schema = f"{database}.s_{suffix}"
    table, stream = f"{schema}.orders", f"{schema}.orders_changes"
    stage, pipe = f"{schema}.landing", f"{schema}.orders_pipe"
    builder_role, editor_role = f"builder_{suffix[:8]}", f"editor_{suffix[:8]}"
    builder, editor = f"bld_{suffix[:8]}", f"edt_{suffix[:8]}"

    await seed.roles(store, builder_role, editor_role)
    await seed.user(store, builder, [builder_role])
    await seed.user(store, editor, [editor_role])
    config = await _config(store, database)
    await seed.on_database(store, database, builder_role, "USAGE", "CREATE SCHEMA")
    await seed.on_database(store, database, editor_role, "USAGE")

    async with AsyncExitStack() as cleanup:
        address = cleanup.enter_context(
            running_gateway(config, tmp_path, tmp_path / "audit.log")
        )
        engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=30), KEY)
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        cleanup.callback(engine._client.close)
        own = _as(builder, builder_role)

        # The schema is the builder's; it creates in it at once (#721).
        await seed.until_accepted(own, f"CREATE SCHEMA {schema}")
        await _step(own, f"CREATE TABLE {table} (id BIGINT NOT NULL, status VARCHAR)")
        cleanup.push_async_callback(own, f"DROP TABLE IF EXISTS {table}")
        await _step(own, f"INSERT INTO {table} VALUES (1, 'new'), (2, 'new'), (3, 'new')")

        # Writes that read the table first.
        await _step(own, f"UPDATE {table} SET status = 'paid' WHERE id = 1")
        await _step(own, f"DELETE FROM {table} WHERE id = 3")
        rows = await _step(own, f"SELECT id, status FROM {table} ORDER BY id")
        assert [(r["id"], r["status"]) for r in rows] == [(1, "paid"), (2, "new")]

        # A stream on the owned table, described and read by its owner.
        await _step(own, f"CREATE STREAM {stream} ON TABLE {table}")
        cleanup.push_async_callback(own, f"DROP STREAM IF EXISTS {stream}")
        described = await _step(own, f"DESCRIBE STREAM {stream}")
        assert described, "DESCRIBE STREAM returned no properties"
        await _step(own, f"INSERT INTO {table} VALUES (4, 'new')")
        changes = await _step(own, f"SELECT id FROM {stream}")
        assert [r["id"] for r in changes] == [4]
        assert {str(r["name"]) for r in await _step(
            own, f"SHOW STREAMS IN SCHEMA {schema}")} == {"orders_changes"}
        # The creator owns the stream in the store and drops it without a grant.
        await _step(own, f"DROP STREAM {stream}")

        # A pipe from an owned stage into the owned table: its creator
        # operates and drops it with no grant on the pipe.
        await _step(own, f"CREATE STAGE {stage}")
        cleanup.push_async_callback(own, f"DROP STAGE IF EXISTS {stage}")
        await _step(own, f"CREATE PIPE {pipe} AS COPY INTO {table} FROM @{stage}/orders/ "
                         "FORMAT = (TYPE = CSV HEADER = TRUE)")
        cleanup.push_async_callback(own, f"DROP PIPE IF EXISTS {pipe}")
        shown = await _step(own, f"SHOW PIPES IN SCHEMA {schema}")
        assert {str(r["name"]) for r in shown} == {"orders_pipe"}, shown
        for action in ("RESUME", "REFRESH", "SUSPEND"):
            await _step(own, f"ALTER PIPE {pipe} {action}")
        await _step(own, f"DROP PIPE {pipe}")
        assert await _step(own, f"SHOW PIPES IN SCHEMA {schema}") == []

        # A role granted the table changes its rows through the grants.
        edit = _as(editor, editor_role)
        await _step(own, f"GRANT USAGE ON SCHEMA {schema} TO ROLE {editor_role}")
        for privilege in ("SELECT", "UPDATE", "DELETE"):
            await _step(own, f"GRANT {privilege} ON TABLE {table} TO ROLE {editor_role}")
        # A grant reaches the gateway's snapshot of the store at its next pass.
        await seed.until_accepted(edit, f"UPDATE {table} SET status = 'sent' WHERE id = 2")
        await _step(edit, f"DELETE FROM {table} WHERE id = 4")
        rows = await _step(edit, f"SELECT id, status FROM {table} ORDER BY id")
        assert [(r["id"], r["status"]) for r in rows] == [(1, "paid"), (2, "sent")]

        # A role with no grant on the table is still refused.
        with pytest.raises(Exception, match="(?i)denied|cannot|not hold|refused"):
            await _as(editor, editor_role)(f"CREATE STREAM {schema}.theirs ON TABLE {table}")
