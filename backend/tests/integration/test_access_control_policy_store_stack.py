"""Access Control's grants, row conditions and masks against a real gateway.

Ported from the earlier rule-publication test (W5, Option A). The gateway
runs on the CI catalog stack with the policy store on the disposable PG17
metadata fixture. A security administrator works through
``AccessControlService`` as the Access Control page does: permissions become
``GRANT``/``REVOKE`` in its own gateway session, a row condition becomes the
table's generated row access policy and a named mask the column's generated
masking policy. A person holding the role then reads the table through their
own gateway session and sees only the rows and values the rules leave; the
administrator still reads everything, and a revoke stops the person's reads.
"""

from __future__ import annotations

import asyncio
import time
from contextlib import AsyncExitStack
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from app.modules.access_control import service as service_module
from app.modules.access_control.schemas import NamedMaskRequest
from app.modules.access_control.security_context import SecurityContext
from app.modules.access_control.service import AccessControlError, AccessControlService
from app.modules.catalog import visibility
from app.modules.intelligence.newsroom_cache import proof_cache
from app.modules.pipes import migration as m
from app.modules.users import lakespace_roles
from app.sql_frontend.engine import selection, starrocks
from app.sql_frontend.engine.gateway import GatewayClient
from app.sql_frontend.engine.nova import NovaEngine
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import ADMIN, store  # noqa: F401

from . import policy_store_seed as seed
from .test_nova_gateway_e2e import KEY, running_gateway
from .test_users_lakespace_privileges_stack import _config

pytestmark = [pytest.mark.gateway, pytest.mark.metadata_pg]


async def _until(check: Any, what: str, timeout: float = 60) -> Any:
    """``check()``'s first truthy answer; a refusal before then is retried
    (the store learns a new object's owner, and the gateway a changed grant
    or policy, within a reconcile pass or two)."""
    deadline = time.monotonic() + timeout
    last: BaseException | None = None
    while time.monotonic() < deadline:
        try:
            answer = await check()
        except Exception as refused:  # noqa: BLE001 - retried until the deadline
            last, answer = refused, None
        if answer:
            return answer
        await asyncio.sleep(1)
    raise AssertionError(f"{what} within {timeout}s (last refusal: {last!r})")


async def test_access_control_grants_filters_and_masks_through_the_gateway(
    store, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    suffix = uuid4().hex[:12]
    database, space, orders = f"acl_{suffix}", f"s_{suffix}", f"orders_{suffix}"
    table = f"{database}.{space}.{orders}"
    role, person = f"seller_{suffix[:8]}", f"ana_{suffix[:8]}"

    await seed.roles(store, role)
    await seed.user(store, person, [role])
    config = await _config(store, database)
    await seed.on_database(store, database, role, "USAGE")

    web = await store.database("web")
    monkeypatch.setattr(service_module, "metadata_db", lambda: web)
    monkeypatch.setattr(lakespace_roles, "metadata_db", lambda: web)
    audit = AsyncMock()
    monkeypatch.setattr(service_module, "write_audit_log", audit)
    monkeypatch.setattr(proof_cache, "bump", AsyncMock())
    monkeypatch.setattr(visibility, "bump", AsyncMock())

    async with AsyncExitStack() as cleanup:
        address = cleanup.enter_context(
            running_gateway(config, tmp_path, tmp_path / "audit.log")
        )
        engine = NovaEngine(GatewayClient("grpc://" + address, timeout_seconds=30), KEY,
                            system=starrocks.StarRocksEngine())
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        run = m._gateway(m._actor(ADMIN.principal))
        await seed.own_schema(run, f"{database}.{space}")
        await run(f"CREATE TABLE {table} (id BIGINT NOT NULL, region_id BIGINT, email VARCHAR)")
        cleanup.push_async_callback(run, f"DROP TABLE {table}")
        await run(f"INSERT INTO {table} VALUES (1, 1, 'a@example.com'), (2, 2, 'b@example.com')")

        service = AccessControlService()
        granted = await _until(lambda: service.grant_access(
            ADMIN, role=role, catalog=database, database=space, table=orders,
            accesses=["SELECT"]), "the table grant was accepted")
        assert granted["statements"] == [
            f'GRANT SELECT ON TABLE "{database}"."{space}"."{orders}" TO ROLE "{role}"']
        await _until(lambda: service.grant_access(
            ADMIN, role=role, catalog=database, database=space, table="*",
            accesses=["USAGE"]), "the schema grant was accepted")

        reader = m._gateway(SecurityContext(person, role, session_id="login-" + person))

        async def read(run_as: Any = reader) -> list[tuple[Any, Any]]:
            return [(r["id"], r["email"]) for r in await run_as(
                f"SELECT id, email FROM {table} ORDER BY id")]

        everything = [(1, "a@example.com"), (2, "b@example.com")]

        async def reads(expected: list[tuple[Any, Any]]) -> bool:
            return await read() == expected

        await _until(lambda: reads(everything), "the person read the granted table")

        # A row condition: the role reads only region 1.
        condition = await service.add_row_condition(
            ADMIN, name="north", role=role, catalog=database, database=space, table=orders,
            condition="region_id IN (1)")
        assert condition["status"] == "ACTIVE"
        await _until(lambda: reads([(1, "a@example.com")]), "the row condition applied")

        # A named mask: the role reads no e-mail address.
        mask = await service.save_named_mask(ADMIN, NamedMaskRequest(
            name="hide_email", catalog=database, database=space, table=orders,
            column="email", mask_type="MASK_NULL", roles=[role]))
        assert mask["status"] == "ACTIVE"
        await _until(lambda: reads([(1, None)]), "the mask applied")

        # The administrator is in neither rule and still reads everything.
        assert await read(run) == everything

        # Access Control lists both rules on the table.
        rules = await service.table_rules(ADMIN, database, space, orders)
        assert sorted(rule["kind"] for rule in rules) == ["mask", "row_filter"]
        health = await service.health(ADMIN)
        assert health["healthy"] is True and health["drift_count"] == 0

        # ACCOUNTADMIN cannot be masked, and its privileges are not changed.
        with pytest.raises(AccessControlError, match="protected"):
            await service.save_named_mask(ADMIN, NamedMaskRequest(
                name="hide_admin", catalog=database, database=space, table=orders,
                column="email", mask_type="MASK_NULL", roles=["ACCOUNTADMIN"]))
        with pytest.raises(AccessControlError, match="protected"):
            await service.revoke_access(ADMIN, role="ACCOUNTADMIN", catalog=database,
                                        database=space, table=orders, accesses=["SELECT"])

        # A revoke stops the person's reads.
        await service.revoke_access(ADMIN, role=role, catalog=database, database=space,
                                    table=orders, accesses=["SELECT"])

        async def refused() -> bool:
            try:
                await read()
            except Exception:  # noqa: BLE001 - the refusal is the answer
                return True
            return False

        await _until(refused, "the revoke stopped the person's reads")
        actions = [call.kwargs["action"] for call in audit.await_args_list]
        assert {"GRANT_ACCESS", "CREATE_ROW_CONDITION", "CREATE_MASK",
                "REVOKE_ACCESS"} <= set(actions)
