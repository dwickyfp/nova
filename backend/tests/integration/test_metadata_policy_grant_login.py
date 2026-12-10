"""GRANT and REVOKE of privileges from the engine (migration 0078) on PG17.

The gateway changes privileges through its own ``lakespace_meta_engine`` login
(0080; the ``lakespace_meta_maintenance`` login until then),
as the signed-in USER and its active role, as it transfers ownership (0071).
The functions of 0069 stay the check: administrators grant anything, an
object's owner and a holder with grant option grant on that object, and
services on that login grant nothing. Every change bumps the store
revision and is audited, and the migration reverses to the web login only.
"""

from __future__ import annotations

from uuid import uuid4

import pytest

from app.core.metadata_db import MetadataPermissionDenied
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_privileges import (
    OWNERSHIP,
    grant,
    grant_scope,
    privilege_events,
    revoke,
    revoke_scope,
)
from tests.integration.test_metadata_policy_roles import (  # noqa: F401
    ADMIN,
    READER,
    person,
    store,
)

pytestmark = pytest.mark.metadata_pg

ENGINE = {"workload": "engine"}


async def test_a_user_on_the_engine_login_grants_as_on_the_web(store) -> None:  # noqa: F811
    for role in ("builder", "analyst"):
        await store.create(role)
    owned, other = uuid4(), uuid4()
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_object_ownership "
        "(object_id,owner_role,source,granted_by) "
        "VALUES (%s,'builder','create','t')", (owned,))
    start = await store.revision()

    # An administrator: on one object and by name.
    assert await grant(store, other, "table", "SELECT", "analyst", **ENGINE) == "granted"
    assert await grant_scope(store, "database", "sales", None, None, "USAGE", "analyst",
                             **ENGINE) == "granted"
    # The owner, by its active role, on its object only.
    builder = person("bob", "builder")
    assert await grant(store, owned, "table", "INSERT", "analyst", actor=builder,
                       **ENGINE) == "granted"
    with pytest.raises(MetadataPermissionDenied):
        await grant(store, other, "table", "INSERT", "analyst", actor=builder, **ENGINE)
    with pytest.raises(MetadataPermissionDenied):
        await grant_scope(store, "database", "hr", None, None, "USAGE", "analyst",
                          actor=builder, **ENGINE)
    assert await store.revision() == start + 3

    assert await revoke(store, owned, "INSERT", "analyst", actor=builder, **ENGINE) == "revoked"
    assert await revoke_scope(store, "database", "sales", None, None, "USAGE", "analyst",
                              **ENGINE) == "revoked"
    with pytest.raises(MetadataPermissionDenied):
        await revoke(store, owned, "SELECT", "accountadmin", **ENGINE)
    assert await store.revision() == start + 5
    actions = [e["action"] for e in await privilege_events(store)]
    assert actions == ["GRANT_PRIVILEGE"] * 3 + ["REVOKE_PRIVILEGE"] * 2


async def test_services_on_the_engine_login_grant_nothing(store) -> None:  # noqa: F811
    await store.create("analyst")
    target = uuid4()
    start = await store.revision()
    for actor in (READER, OWNERSHIP, person("pat", "analyst")):
        with pytest.raises(MetadataPermissionDenied):
            await grant(store, target, "table", "SELECT", "analyst", actor=actor, **ENGINE)
        with pytest.raises(MetadataPermissionDenied):
            await grant_scope(store, "account", None, None, None, "CREATE DATABASE", "analyst",
                              actor=actor, **ENGINE)
    assert await store.revision() == start


async def test_the_migration_reverts_to_the_web_login_only(environment, tmp_path):  # noqa: F811
    (tmp_path / "rollback").mkdir()
    for path in sorted(MIGRATION_DIRECTORY.glob("*.sql"))[:78]:
        (tmp_path / path.name).write_bytes(path.read_bytes())
    for path in (MIGRATION_DIRECTORY / "rollback").glob("*.sql"):
        (tmp_path / "rollback" / path.name).write_bytes(path.read_bytes())
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=tmp_path)

    async def engine_may_grant():
        cursor = await environment.admin.execute(
            "SELECT has_function_privilege('lakespace_meta_maintenance', "
            "'lakespace_meta.grant_scope_privilege(text,text,text,text,text,text,boolean)', "
            "'EXECUTE') AND has_function_privilege('lakespace_meta_maintenance', "
            "'lakespace_meta.grant_object_privilege(uuid,text,text,text,boolean)', 'EXECUTE') "
            "AS granted, (SELECT schema_version FROM lakespace_meta.deployment_state) AS version")
        return await cursor.fetchone()

    assert await engine_may_grant() == {"granted": True, "version": 78}
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=true",
        (str(uuid4()),))
    assert (await revert(migrator, version=78, directory=tmp_path)).schema_version == 77
    assert await engine_may_grant() == {"granted": False, "version": 77}
    # The web login grants as in 0069.
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    async with environment.actor_transaction("lakespace_meta_web", ADMIN) as connection:
        cursor = await connection.execute(
            "SELECT lakespace_meta.grant_scope_privilege('database','sales',NULL,NULL,'USAGE',"
            "'accountadmin',false) AS outcome")
        assert (await cursor.fetchone())["outcome"] == "granted"
