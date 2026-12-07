"""Listings on a gateway whose grants come from the policy store.

The gateway runs on the CI catalog stack with the policy store on the
disposable PG17 metadata fixture. A table created through SQL is listed by
``SHOW SCHEMAS``, ``SHOW TABLES`` and Flight SQL ``GetTables`` for a role
that may read it, and by none of them for a role that may not. Before the
fix, a listing kept only tables the gateway configuration granted, and with
the policy store the configuration grants nothing, so every listing was
empty while reads by name worked.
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
from app.sql_frontend.engine.assertion import sign_assertion
from app.sql_frontend.engine.gateway import GatewayClient
from app.sql_frontend.engine.lakespace import LakeSpaceEngine
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import ADMIN, store  # noqa: F401

from . import policy_store_seed as seed
from .test_access_control_policy_store_stack import _until
from .test_nova_gateway_e2e import KEY, running_gateway
from .test_users_lakespace_privileges_stack import _config

pytestmark = [pytest.mark.gateway, pytest.mark.metadata_pg]


def _names(rows: list[dict[str, Any]]) -> set[str]:
    """The ``name`` column of a ``SHOW`` result."""
    return {str(row["name"]) for row in rows}


async def test_show_and_get_tables_list_a_table_created_through_sql(
    store, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    suffix = uuid4().hex[:12]
    database, space, orders = f"lst_{suffix}", f"s_{suffix}", f"orders_{suffix}"
    table = f"{database}.{space}.{orders}"
    reader_role, outsider_role = f"reader_{suffix[:8]}", f"outsider_{suffix[:8]}"
    reader, outsider = f"rea_{suffix[:8]}", f"out_{suffix[:8]}"

    await seed.roles(store, reader_role, outsider_role)
    await seed.user(store, reader, [reader_role])
    await seed.user(store, outsider, [outsider_role])
    config = await _config(store, database)
    await seed.on_database(store, database, reader_role, "USAGE")
    await seed.on_database(store, database, outsider_role, "USAGE")

    async with AsyncExitStack() as cleanup:
        address = cleanup.enter_context(
            running_gateway(config, tmp_path, tmp_path / "audit.log")
        )
        client = GatewayClient("grpc://" + address, timeout_seconds=30)
        engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=30), KEY)
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        cleanup.callback(client.close)
        cleanup.callback(engine._client.close)

        admin = m._gateway(m._actor(ADMIN.principal))
        await seed.own_schema(admin, f"{database}.{space}")
        await admin(f"CREATE TABLE {table} (id BIGINT NOT NULL)")
        cleanup.push_async_callback(admin, f"DROP TABLE {table}")
        await admin(f"INSERT INTO {table} VALUES (1)")
        await seed.until_accepted(admin, f"GRANT USAGE ON SCHEMA {database}.{space} "
                                         f"TO ROLE {reader_role}")
        await seed.until_accepted(admin, f"GRANT SELECT ON TABLE {table} TO ROLE {reader_role}")

        def listed_by_flight(principal: str, role: str) -> set[str]:
            assertion = sign_assertion(KEY, principal=principal, role=role,
                                       security_context_version=1, session=uuid4().hex)
            with client.open_session(assertion) as session:
                return {f"{t.database}.{t.schema}.{t.name}"
                        for t in session.tables(database=database)}

        async def lists(run: Any, principal: str, role: str) -> bool:
            schemas = _names(await run(f"SHOW SCHEMAS IN DATABASE {database}"))
            tables = _names(await run(f"SHOW TABLES IN SCHEMA {database}.{space}"))
            return (space in schemas and orders in tables
                    and table in listed_by_flight(principal, role))

        # The administrator and a role granted SELECT see the table in every
        # listing once the grants reach the gateway's snapshot of the store.
        await _until(lambda: lists(admin, ADMIN.principal, "accountadmin"),
                     "the administrator's listings show the table")
        as_reader = m._gateway(SecurityContext(reader, reader_role, session_id="login-" + reader))
        await _until(lambda: lists(as_reader, reader, reader_role),
                     "the reader's listings show the table")
        assert await as_reader(f"SELECT COUNT(*) AS n FROM {table}") == [{"n": 1}]

        # A role with no grant on the table lists nothing of it.
        as_outsider = m._gateway(
            SecurityContext(outsider, outsider_role, session_id="login-" + outsider))
        shown = _names(await as_outsider(f"SHOW TABLES IN DATABASE {database}"))
        assert orders not in shown
        assert table not in listed_by_flight(outsider, outsider_role)
