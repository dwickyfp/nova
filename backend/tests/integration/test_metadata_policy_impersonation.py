"""IMPERSONATE grants in the LakeSpace policy store on PG17 (0070): a role may act
as a user only by a grant that names both; administrators grant, and only an
accountadmin actor grants acting as a user who holds accountadmin; dropping
the role drops its grants; every change bumps the store revision and is
audited; the policy reader reads them; and the migration reverses cleanly."""

from __future__ import annotations

import asyncio

import pytest

from app.core.metadata_db import MetadataIntegrityViolation, MetadataPermissionDenied
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import load_migrations
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import (  # noqa: F401
    ADMIN,
    READER,
    SECURITY,
    person,
    store,
)

pytestmark = pytest.mark.metadata_pg

MIGRATION = 70


async def grant(fixture, user, role, **kw):
    return (await fixture.call(
        "SELECT lakespace_meta.grant_impersonation(%s,%s) AS "
        "outcome", (user, role), **kw))["outcome"]


async def revoke(fixture, user, role, **kw):
    return (await fixture.call(
        "SELECT lakespace_meta.revoke_impersonation(%s,%s) AS "
        "outcome", (user, role), **kw))["outcome"]


async def impersonations(fixture, actor=ADMIN, workload="web"):
    async with fixture.transaction(actor, workload) as connection:
        cursor = await connection.execute("SELECT * FROM "
                                          "lakespace_meta.policy_store_impersonations()")
        return await cursor.fetchall()


async def events(fixture):
    return await fixture.inspect(
        "SELECT action, object_name, metadata_key FROM lakespace_meta.audit_log "
        "WHERE object_type='lakespace_impersonation' ORDER BY log_id")


async def user(fixture, name, role):
    """A user of the user store holding ``role``; written as a fixture."""
    await fixture.raw(
        "INSERT INTO lakespace_meta.lakespace_users (user_name,default_role,created_by,updated_by) "
        "VALUES (%s,%s,'t','t')", (name, role))
    await fixture.raw(
        "INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name,granted_by) "
        "VALUES (%s,%s,'t')", (name, role))


async def test_a_grant_names_a_role_and_a_user_and_is_audited(store):  # noqa: F811
    await store.create("analyst")
    await store.create("task_role")
    await user(store, "alice", "analyst")
    start = await store.revision()
    assert await grant(store, "alice", " Task_Role ") == "granted"
    assert await grant(store, "alice", "task_role") == "already_granted"
    assert await store.revision() == start + 1

    rows = await impersonations(store)
    assert [(r["grantee_role"], r["user_name"], r["store_revision"]) for r in rows] == [
        ("task_role", "alice", start + 1)]
    # The engine's policy reader reads them on the engine login (0080).
    assert len(await impersonations(store, READER, "engine")) == 1

    assert await revoke(store, "alice", "task_role") == "revoked"
    assert await revoke(store, "alice", "task_role") == "not_granted"
    assert await store.revision() == start + 2
    assert [(e["action"], e["object_name"], e["metadata_key"]) for e in await events(store)] == [
        ("GRANT_IMPERSONATION", "alice", {"grantee_role": "task_role", "user_name": "alice"}),
        ("REVOKE_IMPERSONATION", "alice", {"grantee_role": "task_role", "user_name": "alice"}),
    ]


async def test_a_grant_needs_a_role_and_a_user_the_stores_have(store):  # noqa: F811
    await store.create("task_role")
    await user(store, "alice", "task_role")
    with pytest.raises(MetadataIntegrityViolation):
        await grant(store, "mallory", "task_role")
    with pytest.raises(MetadataIntegrityViolation):
        await grant(store, "alice", "ghost")
    assert await impersonations(store) == []


async def test_only_administrators_grant_and_read(store):  # noqa: F811
    await store.create("analyst")
    await store.create("task_role")
    await user(store, "alice", "analyst")
    analyst = person("alice", "ANALYST")
    for change in (grant(store, "alice", "task_role", actor=analyst),
                   revoke(store, "alice", "task_role", actor=analyst),
                   impersonations(store, analyst)):
        with pytest.raises(MetadataPermissionDenied):
            await change
    # The policy reader reads, and changes nothing.
    with pytest.raises(MetadataPermissionDenied):
        await grant(store, "alice", "task_role", actor=READER, workload="engine")
    assert await grant(store, "alice", "task_role", actor=SECURITY) == "granted"


async def test_acting_as_an_accountadmin_is_granted_by_accountadmin_only(store):  # noqa: F811
    await store.create("task_role")
    await user(store, "root_admin", "accountadmin")
    with pytest.raises(MetadataPermissionDenied):
        await grant(store, "root_admin", "task_role", actor=SECURITY)
    assert await grant(store, "root_admin", "task_role") == "granted"
    with pytest.raises(MetadataPermissionDenied):
        await revoke(store, "root_admin", "task_role", actor=SECURITY)
    assert await revoke(store, "root_admin", "task_role") == "revoked"


async def test_dropping_the_role_drops_its_grants(store):  # noqa: F811
    await store.create("analyst")
    await store.create("task_role")
    await user(store, "alice", "analyst")
    await grant(store, "alice", "task_role")
    await store.drop("task_role", 1)
    assert await impersonations(store) == []
    assert [e["action"] for e in await events(store)] == [
        "GRANT_IMPERSONATION", "REVOKE_IMPERSONATION"]


async def test_concurrent_identical_grants_store_one(store):  # noqa: F811
    await store.create("analyst")
    await store.create("task_role")
    await user(store, "alice", "analyst")
    outcomes = await asyncio.gather(*(grant(store, "alice", "task_role") for _ in range(6)))
    assert sorted(outcomes) == ["already_granted"] * 5 + ["granted"]
    assert len(await impersonations(store)) == 1


async def test_the_migration_reverts_and_reapplies(environment, store):  # noqa: F811
    await store.create("analyst")
    await store.create("task_role")
    await user(store, "alice", "analyst")
    await grant(store, "alice", "task_role")
    migrator = environment.role_config("lakespace_meta_migrator")
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    versions = [m.version for m in load_migrations() if m.version >= MIGRATION]
    for version in reversed(versions[1:]):
        await revert(migrator, version=version)
    result = await revert(migrator, version=MIGRATION)
    assert result.schema_version == MIGRATION - 1
    assert await store.inspect(
        "SELECT to_regclass('lakespace_meta.lakespace_impersonation_grants') AS grants, "
        "(SELECT count(*) FROM lakespace_meta.audit_log "
        " WHERE object_type='lakespace_impersonation') AS kept_audit"
    ) == [{"grants": None, "kept_audit": 1}]
    reapplied = await migrate(migrator, app_version="d" * 40)
    assert reapplied.applied_versions == tuple(versions)
