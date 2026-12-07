"""Role privileges and data policies against a real gateway (W5 R1 and R2).

The gateway runs on the CI catalog stack with the policy store on the
disposable PG17 metadata fixture. An administrator creates a role through
``LakeSpaceRoleAdmin`` on the web login, grants it ``SELECT`` on a table
through the caller's own gateway session (``GRANT`` written to the store by
the gateway as the signed-in user), reads it back with ``SHOW GRANTS TO ROLE``
in the Access pages' shape, and revokes it. ACCOUNTADMIN's privileges are not
changed, and nothing here reaches StarRocks. The administrator also masks a
column and filters rows with policies it stores through the gateway.
"""

from __future__ import annotations

import asyncio
import base64
import os
import time
from contextlib import AsyncExitStack
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from app.modules.pipes import migration as m
from app.modules.users import lakespace_roles
from app.modules.users.lakespace_roles import LakeSpaceRoleAdmin
from app.modules.users.schemas import RolePrivilegeChange
from app.sql_frontend.engine import selection
from app.sql_frontend.engine.gateway import GatewayClient
from app.sql_frontend.engine.lakespace import LakeSpaceEngine
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import ADMIN, store  # noqa: F401

from . import policy_store_seed as seed
from .test_nova_dataset_inspection import catalog_config
from .test_nova_gateway_e2e import KEY, running_gateway

pytestmark = [pytest.mark.gateway, pytest.mark.metadata_pg]

#: The policy store's reconcile interval: a new object's owner and a changed
#: grant are seen by the gateway within a pass or two.
RECONCILE_SECS = 5


async def _until(check: Any, what: str, timeout: float = 60) -> Any:
    """``check()``'s first truthy answer; a refusal before then is retried."""
    deadline = time.monotonic() + timeout
    last: BaseException | None = None
    while time.monotonic() < deadline:
        try:
            answer = await check()
        except (PermissionError, lakespace_roles.RoleAdminError) as refused:
            last, answer = refused, None
        if answer:
            return answer
        await asyncio.sleep(1)
    raise AssertionError(f"{what} within {timeout}s (last refusal: {last!r})")


async def _config(store: Any, database: str) -> dict[str, Any]:  # noqa: F811
    """A gateway on the catalog stack whose policy store is ``store``, the
    only source of its grants: the administrator holds ``accountadmin`` and
    ``USAGE`` and ``CREATE SCHEMA`` on ``database`` there."""
    stack_dir = os.environ.get("LAKESPACE_INSPECT_TEST_CATALOG")
    if not stack_dir:
        pytest.skip("requires the disposable catalog stack")
    iceberg = catalog_config(Path(stack_dir))
    await seed.user(store, ADMIN.principal, ["accountadmin"])
    await seed.on_database(store, database, "accountadmin", "USAGE", "CREATE SCHEMA")
    return {
        "listen": "127.0.0.1:0",
        "assertion_keys": {KEY.kid: base64.b64encode(
            KEY.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        ).decode()},
        "coordinator": {"name": database.replace("_", "-"), "db": iceberg["engine_db"]},
        "policy_store": {"db": store.environment.role_config("nova_meta_engine").dsn,
                         "epoch": store.epoch, "reconcile_secs": RECONCILE_SECS},
        "databases": [{"name": database, "iceberg": iceberg}],
        # Identities only: users and their roles are in the store.
        "users": [],
    }


async def test_a_role_is_granted_listed_and_revoked_through_the_gateway(
    store, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    database = "access_" + uuid4().hex[:12]
    # A schema of its own: the catalog is shared, and only a schema this test
    # creates has the object a schema grant names.
    space = "s_" + uuid4().hex[:12]
    schema = f"{database}.{space}"
    orders = f"orders_{uuid4().hex[:12]}"
    table = f"{schema}.{orders}"
    role = f"analyst_{uuid4().hex[:8]}"
    config = await _config(store, database)
    # The pickers list the tables the administrator reads; ownership alone
    # does not list a table (SHOW lists what the role reads).
    await seed.on_all(store, "table", "SELECT", "accountadmin", database, space)

    web = await store.database("web")
    monkeypatch.setattr(lakespace_roles, "metadata_db", lambda: web)
    async with AsyncExitStack() as cleanup:
        address = cleanup.enter_context(
            running_gateway(config, tmp_path, tmp_path / "audit.log")
        )
        engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=30), KEY)
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        run = m._gateway(m._actor(ADMIN.principal))
        await seed.own_schema(run, schema)
        await run(f"CREATE TABLE {table} (id BIGINT NOT NULL, region VARCHAR)")
        cleanup.push_async_callback(run, f"DROP TABLE {table}")

        admin = LakeSpaceRoleAdmin()
        # The grant pickers (and the Users page) list databases and tables on
        # the administrator's own gateway session.
        assert database in await admin.databases(ADMIN)

        async def picked() -> bool:
            return orders in await admin.tables(ADMIN, database)

        await _until(picked, "SHOW TABLES IN DATABASE listed the table")
        assert await admin.create_role(ADMIN, role) == role
        select = RolePrivilegeChange(scope="TABLE", catalog=database, database=space,
                                     object_name=orders, privilege="SELECT",
                                     selector_mode="specific")

        # The grant runs in the administrator's own gateway session; until
        # the store has the new table's owner the gateway refuses it.
        statement = await _until(
            lambda: admin.change_privilege(ADMIN, role, select, grant=True),
            "the grant was accepted",
        )
        assert statement == (
            f'GRANT SELECT ON TABLE "{database}"."{space}"."{orders}" TO ROLE "{role}"'
        )

        async def listed() -> list[dict[str, Any]]:
            return [p for p in await admin.privileges(ADMIN, role)
                    if p["OBJECT_NAME"] == orders]

        [granted] = await _until(listed, "SHOW GRANTS TO ROLE listed the grant")
        assert granted == {
            "GRANTEE": role, "OBJECT_CATALOG": database, "OBJECT_DATABASE": space,
            "OBJECT_NAME": orders, "OBJECT_TYPE": "TABLE", "PRIVILEGE_TYPE": "SELECT",
            "IS_GRANTABLE": "NO", "POLICY_NAME": None, "AUTHORIZATION_PROVIDER": "LakeSpace",
        }
        detail = await admin.detail(ADMIN, role)
        assert detail["privileges"] == [granted]

        # The listed row sent back as a revoke names the same grant.
        await admin.change_privilege(ADMIN, role, select, grant=False)

        async def gone() -> bool:
            return not await listed()

        await _until(gone, "the revoke was listed")

        with pytest.raises(PermissionError, match="ACCOUNTADMIN"):
            await admin.change_privilege(ADMIN, "accountadmin", select, grant=False)


async def test_a_mask_and_a_row_access_policy_apply_from_the_policy_store(
    store, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    """The administrator creates and attaches policies through its gateway
    session; the gateway stores them, compiles them against the live table and
    applies them to the next query; detached, the table reads as before."""
    database = "masked_" + uuid4().hex[:12]
    # A schema of its own: the catalog is shared, and only a schema this test
    # creates has the object a schema grant names.
    space = "s_" + uuid4().hex[:12]
    schema = f"{database}.{space}"
    table = f"{schema}.orders_{uuid4().hex[:12]}"
    config = await _config(store, database)
    async with AsyncExitStack() as cleanup:
        address = cleanup.enter_context(
            running_gateway(config, tmp_path, tmp_path / "audit.log")
        )
        engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=30), KEY)
        monkeypatch.setattr(selection, "_ENGINE", engine)
        run = m._gateway(m._actor(ADMIN.principal))
        await seed.own_schema(run, schema)
        await run(f"CREATE TABLE {table} (id BIGINT NOT NULL, region VARCHAR)")
        cleanup.push_async_callback(run, f"DROP TABLE {table}")
        await run(f"INSERT INTO {table} VALUES (1, 'north'), (2, 'south')")

        async def rows() -> list[tuple[Any, Any]]:
            return [(r["id"], r["region"]) for r in await run(
                f"SELECT id, region FROM {table} ORDER BY id")]

        # Until the store has the new table's owner the read may be refused.
        assert await _until(rows, "the table was read") == [(1, "north"), (2, "south")]

        await run(f"CREATE MASKING POLICY {schema}.mask_region ON (val VARCHAR) AS CASE "
                  "WHEN CURRENT_ROLE() IN (accountadmin) THEN '***' ELSE val END")
        await run(f"CREATE ROW ACCESS POLICY IF NOT EXISTS {schema}.rap_orders "
                  "ON (id BIGINT) AS CASE WHEN CURRENT_ROLE() IN (accountadmin) "
                  "THEN id > 1 ELSE TRUE END")
        await run(f"ALTER TABLE {table} ALTER COLUMN region SET MASKING POLICY "
                  f"{schema}.mask_region")
        await run(f"ALTER TABLE {table} ADD ROW ACCESS POLICY {schema}.rap_orders ON (id)")
        assert await rows() == [(2, "***")]

        # An attached policy is not dropped.
        with pytest.raises(Exception, match="attached|depend"):
            await run(f"DROP MASKING POLICY {schema}.mask_region")
        await run(f"ALTER TABLE {table} ALTER COLUMN region UNSET MASKING POLICY")
        await run(f"ALTER TABLE {table} DROP ROW ACCESS POLICY {schema}.rap_orders")
        await run(f"DROP MASKING POLICY {schema}.mask_region")
        await run(f"DROP ROW ACCESS POLICY {schema}.rap_orders")
        await run(f"DROP MASKING POLICY IF EXISTS {schema}.mask_region")
        assert await rows() == [(1, "north"), (2, "south")]


async def test_the_role_that_creates_a_schema_creates_tables_in_it(
    store, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    """The creator owns the new schema, and an owner holds every privilege on
    it (grammar/governance.md section 2): no grant, and no wait, comes between
    CREATE SCHEMA and the first CREATE TABLE in it (smoke test, 7 December)."""
    database = "owned_" + uuid4().hex[:12]
    schema = f"{database}.s_{uuid4().hex[:12]}"
    table = f"{schema}.orders"
    config = await _config(store, database)
    async with AsyncExitStack() as cleanup:
        address = cleanup.enter_context(
            running_gateway(config, tmp_path, tmp_path / "audit.log")
        )
        engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=30), KEY)
        monkeypatch.setattr(selection, "_ENGINE", engine)
        run = m._gateway(m._actor(ADMIN.principal))
        await run(f"CREATE SCHEMA {schema}")
        await run(f"CREATE TABLE {table} (id BIGINT NOT NULL)")
        cleanup.push_async_callback(run, f"DROP TABLE {table}")
        await run(f"INSERT INTO {table} VALUES (1)")
        assert [r["id"] for r in await run(f"SELECT id FROM {table}")] == [1]
