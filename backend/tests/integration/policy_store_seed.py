"""Users, roles and grants a gateway stack test puts in the policy store.

With ``policy_store`` the gateway takes roles' privileges and users' roles
from the store only (W5 R2): its configuration keeps identities, the service
principals and the names of their roles. A stack test therefore writes its
users, roles and grants by name here before the gateway starts, and grants on
one schema or table through the gateway once the object exists.
"""

from __future__ import annotations

import asyncio
import time
from typing import Any

from app.modules.access_control.policy_store import LakeSpacePolicyRepository
from tests.integration.test_metadata_policy_roles import ADMIN


async def user(store: Any, name: str, roles: list[str]) -> None:
    """A user of the user store holding ``roles``, the first its default.
    Written as a fixture: the import and the users page own real writes."""
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_users "
        "(user_name,default_role,locked,created_by,updated_by) "
        "VALUES (%s,%s,false,'t','t')", (name, roles[0]))
    for role in roles:
        await store.raw(
            "INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name,granted_by) "
            "VALUES (%s,%s,'t')", (name, role))


async def roles(store: Any, *names: str) -> None:
    """Roles created by the administrator on the web login."""
    for name in names:
        assert await store.create(name) == "created"


async def on_database(store: Any, database: str, role: str, *privileges: str) -> None:
    """``privileges`` on ``database`` (``USAGE``, ``CREATE SCHEMA``) to ``role``."""
    async with store.transaction(ADMIN) as connection:
        repository = LakeSpacePolicyRepository(connection, ADMIN)
        for privilege in privileges:
            await repository.grant_by_name("database", privilege, role, database=database)


async def on_all(
    store: Any, kind: str, privilege: str, role: str, database: str, schema: str | None = None,
) -> None:
    """``privilege`` on all objects of ``kind`` in a schema or a whole database."""
    async with store.transaction(ADMIN) as connection:
        await LakeSpacePolicyRepository(connection, ADMIN).grant_by_name(
            "all", privilege, role, database=database, schema=schema, kind=kind)


async def own_schema(run: Any, schema: str, role: str = "accountadmin") -> None:
    """Creates ``schema`` through the gateway as ``run``'s administrator and
    grants ``role`` ``USAGE`` and ``CREATE TABLE`` on it there: a grant on
    one schema is keyed by its object ID, which only the gateway resolves.
    The role needs ``USAGE`` and ``CREATE SCHEMA`` on the database first.
    Until the store has the new schema's owner a grant may be refused, so
    each is retried for a minute. An accepted grant reaches the gateway's
    snapshot of the store only at its next reconcile, so this returns once
    a table can be created in the schema (``run`` must act as ``role``)."""
    await run(f"CREATE SCHEMA IF NOT EXISTS {schema}")
    for privilege in ("USAGE", "CREATE TABLE"):
        await until_accepted(run, f"GRANT {privilege} ON SCHEMA {schema} TO ROLE {role}")
    probe = f"{schema}.lakespace_grant_probe"
    await until_accepted(run, f"CREATE TABLE IF NOT EXISTS {probe} (id BIGINT)")
    await run(f"DROP TABLE {probe}")


async def until_accepted(run: Any, sql: str, timeout: float = 60) -> Any:
    """``run(sql)``, retried while the gateway refuses it, for ``timeout``."""
    deadline = time.monotonic() + timeout
    while True:
        try:
            return await run(sql)
        except Exception:
            if time.monotonic() >= deadline:
                raise
            await asyncio.sleep(1)
