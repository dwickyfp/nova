"""What a caller who is not an administrator reads from the policy store on PG17 (0122).

policy_store_session_roles() returns the roles a signed-in person holds and
their active role, with everything those inherit, in policy_store_roles()'s
shape. Roles the session does not reach are never returned and a service
principal is refused. policy_store_revision() gives a service principal of a
product workload the store revision, which a role change moves. The migration
reverses.
"""

from __future__ import annotations

from uuid import uuid4

import pytest

from app.core.metadata_db import MetadataPermissionDenied
from app.core.metadata_migrations import migrate, revert
from app.modules.access_control.security_context import SecurityContext
from tests.integration.test_metadata_admin_roles_any_case import _directory
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import person, store  # noqa: F401

pytestmark = pytest.mark.metadata_pg

MIGRATION = 122
SESSION_ROLES = "SELECT * FROM lakespace_meta.policy_store_session_roles()"


async def session_roles(store, actor):  # noqa: F811
    async with store.transaction(actor) as connection:
        cursor = await connection.execute(SESSION_ROLES)
        return {row["role_name"]: row for row in await cursor.fetchall()}


async def _graph(store):  # noqa: F811
    # analyst inherits reader, reader inherits viewer; steward is unrelated.
    for role, comment in [("viewer", "Sees dashboards"), ("reader", None),
                          ("analyst", "Analyses sales"), ("steward", None)]:
        await store.create(role, comment)
    await store.grant("viewer", "reader")
    await store.grant("reader", "analyst")
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_users (user_name,default_role,created_by,updated_by) "
        "VALUES ('ana','analyst','t','t')")
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name,granted_by) "
        "VALUES ('ana','analyst','t')")


async def test_a_person_reads_the_roles_their_session_reaches(store):  # noqa: F811
    await _graph(store)
    found = await session_roles(store, person("ana", "analyst"))
    assert set(found) == {"analyst", "reader", "viewer"}
    assert found["analyst"]["comment"] == "Analyses sales"
    assert found["analyst"]["inherits"] == ["reader"]
    assert found["viewer"]["inherits"] == []
    assert {row["store_revision"] for row in found.values()} == {await store.revision()}

    # The active role counts even when written in upper case.
    assert set(await session_roles(store, person("ana", "VIEWER"))) == {
        "analyst", "reader", "viewer"}
    # Someone holding nothing reaches only their active role.
    assert set(await session_roles(store, person("bob", "steward"))) == {"steward"}
    # An administrator sees their own reach here, not the whole graph.
    assert set(await session_roles(store, person("root_admin", "accountadmin"))) == {
        "accountadmin"}


async def test_a_service_principal_is_refused(store):  # noqa: F811
    await _graph(store)
    service = SecurityContext("lakespace-worker", "analyst", principal_type="SERVICE")
    with pytest.raises(MetadataPermissionDenied):
        await session_roles(store, service)


async def test_a_service_reads_the_store_revision(store):  # noqa: F811
    worker = SecurityContext("query-autopilot-telemetry", "QUERY_AUTOPILOT",
                             principal_type="SERVICE")

    async def revision():
        row = await store.call("SELECT lakespace_meta.policy_store_revision() AS revision",
                               actor=worker, workload="automation")
        return row["revision"]

    before = await revision()
    assert before == await store.revision()
    await store.create("analyst")
    assert await revision() == before + 1


async def test_the_migration_reverses(environment, tmp_path):  # noqa: F811
    directory = _directory(tmp_path, MIGRATION)
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=directory)
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=false",
        (str(uuid4()),))

    async def defined():
        cursor = await environment.admin.execute(
            "SELECT to_regprocedure('lakespace_meta.policy_store_session_roles()') IS NOT NULL "
            "AND to_regprocedure('lakespace_meta.policy_store_revision()') IS NOT NULL AS present")
        return (await cursor.fetchone())["present"]

    assert await defined()
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    assert (await revert(migrator, version=MIGRATION, directory=directory)).schema_version == (
        MIGRATION - 1)
    assert not await defined()
