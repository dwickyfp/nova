"""A scheduled task run as its owner against a real gateway (W5 R7).

The gateway runs on the CI catalog stack with the policy store on the
disposable PG17 metadata fixture, which holds the one
``GRANT IMPERSONATE ON USER alice TO ROLE task_role``. The app scheduler's
task worker (``task_worker``, role ``task_role``) runs a SQL node of alice's
task with no session of hers: its assertion acts as alice under the task's
role with the typed work reference ``task:<id>``, the gateway checks the
grant, and the node reads what alice's role may read. Once the grant is
revoked the same run is refused. Nothing here reaches StarRocks.
"""

from __future__ import annotations

import asyncio
import base64
import os
import secrets
import time
from collections.abc import Awaitable, Callable
from contextlib import AsyncExitStack
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from app.common import audit
from app.modules.pipes import migration as m
from app.modules.task_orchestration.credentials import CredentialUnavailable
from app.modules.task_orchestration.execution import (
    DelegateExecutor,
    NodeExecutionError,
    TaskSpec,
)
from app.modules.task_orchestration.script_task import run_sql_script
from app.modules.users.lakespace_roles import LakeSpaceRoleAdmin, RoleAdminError
from app.modules.users.lakespace_users import LakeSpaceUserAdmin
from app.modules.users.schemas import RolePrivilegeChange, UserCreate
from app.sql_frontend.engine import selection, starrocks
from app.sql_frontend.engine.gateway import GatewayClient
from app.sql_frontend.engine.nova import NovaEngine
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import ADMIN, store  # noqa: F401

from .test_nova_dataset_inspection import catalog_config
from .test_nova_gateway_e2e import KEY, running_gateway

pytestmark = [pytest.mark.gateway, pytest.mark.metadata_pg]

#: The policy store's reconcile interval; impersonation grants are read
#: every 5 seconds and answer for 30 after the last read.
RECONCILE_SECS = 5


async def _until(check: Callable[[], Awaitable[Any]], what: str, timeout: float = 90) -> Any:
    """``check()``'s first answer; a refusal before then is retried."""
    deadline = time.monotonic() + timeout
    last: BaseException | None = None
    while time.monotonic() < deadline:
        try:
            return await check()
        except (
            NodeExecutionError, CredentialUnavailable, PermissionError, RoleAdminError
        ) as refused:
            last = refused
        await asyncio.sleep(1)
    raise AssertionError(f"{what} within {timeout}s (last refusal: {last!r})")


async def test_a_scheduled_run_acts_as_the_owner_by_the_impersonate_grant(
    store, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    stack_dir = os.environ.get("LAKESPACE_INSPECT_TEST_CATALOG")
    if not stack_dir:
        pytest.skip("requires the disposable catalog stack")
    iceberg = catalog_config(Path(stack_dir))
    database = "taskrun_" + uuid4().hex[:12]
    # A schema of its own: the catalog is shared, and only a schema this test
    # creates has the catalog record a USAGE grant names.
    space = "s_" + uuid4().hex[:12]
    schema = f"{database}.{space}"
    orders = f"orders_{uuid4().hex[:12]}"
    table = f"{schema}.{orders}"

    events: list = []

    async def persist(actor, identity, event, *, success: bool) -> None:
        events.append((actor, event, success))

    monkeypatch.setattr(audit, "_persist", persist)
    web = await store.database("web")
    from app.modules.users import lakespace_roles, lakespace_users

    monkeypatch.setattr(lakespace_roles, "metadata_db", lambda: web)
    monkeypatch.setattr(lakespace_users, "metadata_db", lambda: web)
    gateway_audit = tmp_path / "audit.log"
    config = {
        "listen": "127.0.0.1:0",
        "assertion_keys": {KEY.kid: base64.b64encode(
            KEY.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        ).decode()},
        "coordinator": {"name": database.replace("_", "-"), "db": iceberg["engine_db"]},
        "policy_store": {"db": store.environment.role_config("nova_meta_maintenance").dsn,
                         "epoch": store.epoch, "reconcile_secs": RECONCILE_SECS},
        "databases": [{"name": database, "iceberg": iceberg}],
        "users": [
            {"name": ADMIN.principal, "roles": ["accountadmin"]},
            {"name": "alice", "roles": ["analyst"]},
            {"name": "task_worker", "kind": "service",
             "purposes": ["task_worker_impersonation"], "roles": ["task_role"]},
        ],
        # Every role a configured user names is configured; task_role grants
        # nothing here.
        "roles": [
            {"name": "accountadmin", "grants": [{"table": table}], "privileges": [
                {"privilege": "create", "on": database},
                {"privilege": "create", "on": schema},
                {"privilege": "ownership", "on": table},
            ]},
            # A gateway without a governance script reads only by its own
            # grants (a read granted in the store fails closed there), so
            # analyst's plain read of the table is configured as well.
            {"name": "analyst", "grants": [{"table": table}]},
            {"name": "task_role", "grants": []},
        ],
    }
    async with AsyncExitStack() as cleanup:
        address = cleanup.enter_context(running_gateway(config, tmp_path, gateway_audit))
        engine = NovaEngine(GatewayClient("grpc://" + address, timeout_seconds=30), KEY,
                            system=starrocks.StarRocksEngine())
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        run = m._gateway(m._actor(ADMIN.principal))
        await run(f"CREATE SCHEMA {schema}")
        await run(f"CREATE TABLE {table} (id BIGINT NOT NULL, region VARCHAR)")
        cleanup.push_async_callback(run, f"DROP TABLE {table}")
        await run(f"INSERT INTO {table} VALUES (1, 'east'), (2, 'west')")

        admin = LakeSpaceRoleAdmin()
        for role in ("analyst", "task_role"):
            await admin.create_role(ADMIN, role)
        # IMPERSONATE names a user of the user store: alice, holding analyst.
        await LakeSpaceUserAdmin().create(ADMIN, UserCreate(
            username="alice", password="owner run " + secrets.token_hex(8),
            granted_roles=["analyst"], default_role_mode="explicit",
            default_roles=["analyst"],
        ))

        # A read needs USAGE on the database and the schema as well as SELECT.
        for change in (
            RolePrivilegeChange(scope="CATALOG", catalog=database, privilege="USAGE"),
            RolePrivilegeChange(scope="DATABASE", catalog=database, database=space,
                                privilege="USAGE"),
            RolePrivilegeChange(scope="TABLE", catalog=database, database=space,
                                object_name=orders, privilege="SELECT",
                                selector_mode="specific"),
        ):
            # Until the store has the new objects' owner the gateway refuses it.
            await _until(
                lambda change=change: admin.change_privilege(ADMIN, "analyst", change,
                                                             grant=True),
                f"the {change.privilege} grant on {change.scope} was accepted",
            )
        granted = await store.call(
            "SELECT nova_meta.grant_impersonation(%s,%s) AS outcome", ("alice", "task_role"))
        assert granted["outcome"] == "granted"

        executor = DelegateExecutor(
            None, impersonation_user="task_worker", impersonation_password="unused",
            impersonation_role="task_role",
        )
        task = {"id": "7", "name": "score", "handler": "sql",
                "definition": f"SELECT id FROM {table}"}
        spec = TaskSpec("score", "", database, "analyst", schema=space, work="task:7")

        summary = await _until(
            lambda: run_sql_script(task, spec, "alice", executor),
            "the scheduled run was accepted as alice",
        )
        assert summary.startswith("1 statement ran")
        actor, event, success = events[-1]
        assert (actor.principal, actor.active_role, success) == ("alice", "analyst", True)
        assert event.sql_text == f"SELECT id FROM {table}"
        logged = gateway_audit.read_text()
        assert "task:7" in logged and "task_worker" in logged
        assert "eyJ" not in logged and "Bearer" not in logged

        # The task's role is the owner's, never the worker's: a role alice
        # does not hold is refused at sign-in.
        with pytest.raises(CredentialUnavailable):
            await run_sql_script(
                task, TaskSpec("score", "", database, "task_role", schema=space,
                               work="task:7"),
                "alice", executor,
            )

        revoked = await store.call(
            "SELECT nova_meta.revoke_impersonation(%s,%s) AS outcome", ("alice", "task_role"))
        assert revoked["outcome"] == "revoked"

        async def refused() -> bool:
            try:
                await run_sql_script(task, spec, "alice", executor)
            except CredentialUnavailable:
                return True
            raise NodeExecutionError("the run was still accepted")

        assert await _until(refused, "the revoked grant was honoured")
        assert "impersonation_not_granted" in gateway_audit.read_text()
