"""Privileges in the LakeSpace policy store on PG17 (0069): grants on one object
are keyed by the engine object ID, grants on the account, a database and the
ALL and FUTURE scopes by name; only privileges the parser allows for the kind
are stored; administrators, the object's owner and holders with grant option
grant; nothing is revoked from accountadmin; dropping a role drops its grants;
every change bumps the store revision and is audited; the policy reader reads
them; the ownership reconciler retires a gone object's grants; a user is
granted only roles the store has; and the migration reverses cleanly."""

from __future__ import annotations

import asyncio
from uuid import uuid4

import pytest

from app.core.metadata_db import (
    MetadataIntegrityViolation,
    MetadataOperationFailed,
    MetadataPermissionDenied,
    MetadataSchemaMismatch,
)
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY
from app.modules.access_control.security_context import SecurityContext
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import (  # noqa: F401
    ADMIN,
    READER,
    SECURITY,
    person,
    store,
)

pytestmark = pytest.mark.metadata_pg
# The prefix the policy store's objects had before migration 0130.
EARLIER = "nova_"  # rebrand-r8f: keep, rebrand-r8a: keep, rebrand-r8: keep

OWNERSHIP = SecurityContext(
    "lakespace-object-ownership", "LAKESPACE_WORKER", principal_type="SERVICE"
)


async def grant(fixture, object_id, kind, privilege, role, option=False, **kw):
    return (await fixture.call(
        "SELECT lakespace_meta.grant_object_privilege(%s,%s,%s,%s,%s) AS outcome",
        (object_id, kind, privilege, role, option), **kw))["outcome"]


async def revoke(fixture, object_id, privilege, role, option_only=False, **kw):
    return (await fixture.call(
        "SELECT lakespace_meta.revoke_object_privilege(%s,%s,%s,%s) AS outcome",
        (object_id, privilege, role, option_only), **kw))["outcome"]


async def grant_scope(fixture, scope, database, schema, kind, privilege, role, option=False,
                      **kw):
    return (await fixture.call(
        "SELECT lakespace_meta.grant_scope_privilege(%s,%s,%s,%s,%s,%s,%s) AS outcome",
        (scope, database, schema, kind, privilege, role, option), **kw))["outcome"]


async def revoke_scope(fixture, scope, database, schema, kind, privilege, role, **kw):
    return (await fixture.call(
        "SELECT lakespace_meta.revoke_scope_privilege(%s,%s,%s,%s,%s,%s,false) AS outcome",
        (scope, database, schema, kind, privilege, role), **kw))["outcome"]


async def privileges(fixture, actor=ADMIN, workload="web"):
    async with fixture.transaction(actor, workload) as connection:
        cursor = await connection.execute("SELECT * FROM lakespace_meta.policy_store_privileges()")
        return await cursor.fetchall()


#: What a fresh store holds (0128): accountadmin creates databases.
SEED = ("account", None, "CREATE DATABASE", "accountadmin")


def granted(rows):
    """The grants a test made: the store's seed is there once, and set aside."""
    def key(row):
        return (row["scope"], row["database_name"], row["privilege"], row["grantee_role"])

    assert [key(r) for r in rows].count(SEED) == 1
    return [r for r in rows if key(r) != SEED]


async def privilege_events(fixture):
    return await fixture.inspect(
        "SELECT action, object_name, metadata_key FROM lakespace_meta.audit_log "
        "WHERE object_type='lakespace_privilege' ORDER BY log_id")


async def test_object_grants_are_keyed_by_object_id_and_audited(store):  # noqa: F811
    await store.create("analyst")
    orders, renamed_later = uuid4(), uuid4()
    start = await store.revision()
    assert await grant(store, orders, "table", " select ", "Analyst") == "granted"
    assert await grant(store, orders, "table", "SELECT", "analyst") == "already_granted"
    # WITH GRANT OPTION on a held privilege adds the option, once.
    assert await grant(store, orders, "table", "select", "analyst", True) == "granted"
    assert await grant(store, orders, "table", "select", "analyst", True) == "already_granted"
    assert await grant(store, orders, "table", "ALL", "analyst") == "granted"
    assert await store.revision() == start + 3

    rows = await privileges(store)
    assert [(r["scope"], r["object_id"], r["object_kind"], r["privilege"], r["grantee_role"],
             r["grant_option"]) for r in rows] == [
        # accountadmin creates databases (0128).
        ("account", None, None, "CREATE DATABASE", "accountadmin", False),
        ("object", orders, "table", "ALL", "analyst", False),
        ("object", orders, "table", "SELECT", "analyst", True),
    ]
    assert {r["store_revision"] for r in rows} == {start + 3}
    # A grant on one object never reaches another ID, whatever its name.
    assert renamed_later not in {r["object_id"] for r in rows}

    assert await revoke(store, orders, "select", "analyst", option_only=True) == "revoked"
    assert await revoke(store, orders, "select", "analyst", option_only=True) == "not_granted"
    assert await revoke(store, orders, "select", "analyst") == "revoked"
    assert await revoke(store, orders, "select", "analyst") == "not_granted"
    assert [(e["action"], e["object_name"]) for e in await privilege_events(store)] == [
        ("GRANT_PRIVILEGE", str(orders)), ("ALTER_GRANT", str(orders)),
        ("GRANT_PRIVILEGE", str(orders)), ("ALTER_GRANT", str(orders)),
        ("REVOKE_PRIVILEGE", str(orders)),
    ]


async def test_only_privileges_of_the_kind_are_stored(store):  # noqa: F811
    await store.create("analyst")
    for kind, privilege in (("table", "USAGE"), ("view", "INSERT"), ("task", "SELECT"),
                            ("schema", "SELECT"), ("database", "USAGE"), ("account", "MONITOR"),
                            ("table", "OWNERSHIP"), ("widget", "SELECT")):
        with pytest.raises(MetadataIntegrityViolation):
            await grant(store, uuid4(), kind, privilege, "analyst")
    for kind, privilege in (("schema", "create dynamic table"), ("dynamic_table", "OPERATE"),
                            ("stage", "write"), ("masking_policy", "APPLY"),
                            ("model", "USAGE"), ("stream", "SELECT"),
                            # 0129: semantic views are created in a schema.
                            ("schema", "CREATE SEMANTIC VIEW")):
        assert await grant(store, uuid4(), kind, privilege, "analyst") == "granted"
    # One object has one kind; the grantee must exist; a privilege is named.
    table = uuid4()
    await grant(store, table, "table", "SELECT", "analyst")
    with pytest.raises(MetadataOperationFailed):
        await grant(store, table, "view", "SELECT", "analyst")
    with pytest.raises(MetadataIntegrityViolation):
        await grant(store, table, "table", "SELECT", "nobody")
    with pytest.raises(MetadataOperationFailed):
        await grant(store, table, "table", " ", "analyst")


async def test_scope_grants_are_by_name(store):  # noqa: F811
    await store.create("analyst")
    assert await grant_scope(store, "database", "sales", None, None, "usage", "analyst") \
        == "granted"
    assert await grant_scope(store, "database", "sales", None, None, "USAGE", "analyst") \
        == "already_granted"
    assert await grant_scope(store, "account", None, None, None, "CREATE DATABASE",
                             "analyst") == "granted"
    assert await grant_scope(store, "future", "sales", "public", "table", "SELECT",
                             "analyst") == "granted"
    assert await grant_scope(store, "all", "sales", None, "view", "SELECT", "analyst") \
        == "granted"
    for bad in (("database", None, None, None, "USAGE"), ("account", "sales", None, None,
                                                         "MONITOR"),
                ("future", "sales", "public", "schema", "USAGE"),
                ("future", "sales", "public", "table", "USAGE"),
                ("database", "sales", None, None, "SELECT"), ("nowhere", "s", None, None, "X")):
        with pytest.raises(MetadataIntegrityViolation):
            await grant_scope(store, bad[0], bad[1], bad[2], bad[3], bad[4], "analyst")
    rows = [(r["scope"], r["database_name"], r["schema_name"], r["object_kind"], r["privilege"])
            for r in granted(await privileges(store))]
    assert sorted(rows, key=str) == sorted([
        ("account", None, None, None, "CREATE DATABASE"),
        ("all", "sales", None, "view", "SELECT"),
        ("database", "sales", None, None, "USAGE"),
        ("future", "sales", "public", "table", "SELECT"),
    ], key=str)
    assert await revoke_scope(store, "future", "sales", "public", "table", "select",
                              "analyst") == "revoked"
    assert await revoke_scope(store, "future", "sales", "public", "table", "select",
                              "analyst") == "not_granted"
    # Scope grants are for administrators only, even with grant option.
    await grant_scope(store, "database", "hr", None, None, "USAGE", "analyst", True)
    with pytest.raises(MetadataPermissionDenied):
        await grant_scope(store, "database", "hr", None, None, "USAGE", "analyst",
                          actor=person("alice", "analyst"))


async def test_owners_and_grant_option_holders_grant_on_one_object(store):  # noqa: F811
    for role in ("builder", "analyst", "reader", "helper"):
        await store.create(role)
    owned, other = uuid4(), uuid4()
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_object_ownership "
        "(object_id,owner_role,source,granted_by) "
        "VALUES (%s,'builder','create','t')", (owned,))
    builder = person("bob", "builder")
    assert await grant(store, owned, "table", "SELECT", "analyst", True, actor=builder) \
        == "granted"
    with pytest.raises(MetadataPermissionDenied):
        await grant(store, other, "table", "SELECT", "analyst", actor=builder)
    # analyst holds SELECT with grant option: it may pass SELECT on, nothing else.
    analyst = person("ann", "analyst")
    assert await grant(store, owned, "table", "SELECT", "reader", actor=analyst) == "granted"
    with pytest.raises(MetadataPermissionDenied):
        await grant(store, owned, "table", "INSERT", "reader", actor=analyst)
    reader = person("rob", "reader")
    with pytest.raises(MetadataPermissionDenied):
        await grant(store, owned, "table", "SELECT", "helper", actor=reader)
    # Services and other logins never grant, nor read the tables directly
    # (a USER on the engine login, as the gateway acts, is 0078 and 0080).
    for actor, workload in ((READER, "engine"), (ADMIN, "query"),
                            (OWNERSHIP, "engine"), (ADMIN, "maintenance")):
        with pytest.raises(MetadataPermissionDenied):
            await grant(store, owned, "table", "SELECT", "helper", actor=actor,
                        workload=workload)
    for statement in ("SELECT * FROM lakespace_meta.lakespace_object_privileges",
                      "SELECT * FROM lakespace_meta.lakespace_scope_privileges",
                      "DELETE FROM lakespace_meta.lakespace_object_privileges"):
        with pytest.raises(MetadataPermissionDenied):
            async with store.transaction(ADMIN) as conn:
                await conn.execute(statement)
    # Only administrators and the policy reader read the grants.
    with pytest.raises(MetadataPermissionDenied):
        await privileges(store, builder)
    assert len(granted(await privileges(store, READER, "engine"))) == 2
    with pytest.raises(MetadataPermissionDenied):  # not since 0080
        await privileges(store, READER, "maintenance")
    assert len(granted(await privileges(store, SECURITY))) == 2


async def test_accountadmin_keeps_its_grants_and_dropped_roles_lose_theirs(store):  # noqa: F811
    await store.create("analyst")
    table = uuid4()
    await grant(store, table, "table", "SELECT", "accountadmin")
    await grant(store, table, "table", "SELECT", "analyst")
    await grant_scope(store, "database", "sales", None, None, "USAGE", "accountadmin")
    for change in (revoke(store, table, "SELECT", "ACCOUNTADMIN"),
                   revoke(store, table, "SELECT", "accountadmin", option_only=True),
                   revoke_scope(store, "database", "sales", None, None, "USAGE",
                                "accountadmin")):
        with pytest.raises(MetadataPermissionDenied):
            await change
    await store.drop("analyst", 1)
    # The two grants above, and CREATE DATABASE on the account (0128).
    assert [r["grantee_role"] for r in await privileges(store)] == [
        "accountadmin", "accountadmin", "accountadmin"]
    assert [e["action"] for e in await privilege_events(store)][-1] == "REVOKE_PRIVILEGE"


async def test_the_reconciler_retires_a_gone_objects_grants(store):  # noqa: F811
    await store.create("analyst")
    gone, kept = uuid4(), uuid4()
    await grant(store, gone, "table", "SELECT", "analyst")
    await grant(store, gone, "table", "INSERT", "analyst")
    await grant(store, kept, "view", "SELECT", "analyst")
    with pytest.raises(MetadataPermissionDenied):
        await store.call("SELECT lakespace_meta.retire_object_privileges(%s)", ([gone],))
    start = await store.revision()
    row = await store.call("SELECT lakespace_meta.retire_object_privileges(%s) AS retired",
                           ([gone, uuid4()],), actor=OWNERSHIP, workload="engine")
    assert row["retired"] == [gone]
    assert await store.revision() == start + 1
    row = await store.call("SELECT lakespace_meta.retire_object_privileges(%s) AS retired",
                           ([gone],), actor=OWNERSHIP, workload="engine")
    assert row["retired"] == [] and await store.revision() == start + 1
    assert [r["object_id"] for r in granted(await privileges(store))] == [kept]


async def test_concurrent_identical_grants_store_one(store):  # noqa: F811
    await store.create("analyst")
    table = uuid4()
    outcomes = await asyncio.gather(*(
        grant(store, table, "table", "SELECT", "analyst") for _ in range(6)))
    assert sorted(outcomes) == ["already_granted"] * 5 + ["granted"]
    assert len(granted(await privileges(store))) == 1


async def test_a_user_is_granted_only_roles_the_store_has(store):  # noqa: F811
    await store.create("analyst")
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_users (user_name,default_role,created_by,updated_by) "
        "VALUES ('alice','analyst','t','t')")
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name,granted_by) "
        "VALUES ('alice','analyst','t')")
    # The web login grants through the user store's rules; the key refuses
    # a role the policy store does not have.
    with pytest.raises(MetadataIntegrityViolation):
        async with store.transaction(ADMIN) as conn:
            await conn.execute(
                "INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name) "
                "VALUES ('alice','ghost')")
    # A role a user holds is not dropped (0068), with the key behind it.
    with pytest.raises(MetadataIntegrityViolation):
        await store.drop("analyst", 1)


async def test_the_migration_refuses_a_role_the_store_lacks_then_applies(
    environment, tmp_path,  # noqa: F811
):
    # A published deployment, as in production: the migrator cannot audit,
    # so it creates no role; an administrator creates the missing one.
    (tmp_path / "rollback").mkdir()
    migrations = sorted(MIGRATION_DIRECTORY.glob("*.sql"))
    for path in migrations[:68]:
        (tmp_path / path.name).write_bytes(path.read_bytes())
    for path in (MIGRATION_DIRECTORY / "rollback").glob("*.sql"):
        (tmp_path / "rollback" / path.name).write_bytes(path.read_bytes())
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=tmp_path)
    (tmp_path / migrations[68].name).write_bytes(migrations[68].read_bytes())

    async def inspect(sql):
        cursor = await environment.admin.execute(sql)
        return await cursor.fetchall()

    await environment.admin.execute("SET session_replication_role=replica")
    await environment.admin.execute(
        f"INSERT INTO lakespace_meta.{EARLIER}users (user_name,default_role,created_by,updated_by) "
        "VALUES ('alice','legacy','t','t')")
    await environment.admin.execute(
        f"INSERT INTO lakespace_meta.{EARLIER}user_roles (user_name,role_name,granted_by) "
        "VALUES ('alice','legacy','t')")
    await environment.admin.execute("SET session_replication_role=origin")
    epoch = str(uuid4())
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=true", (epoch,))
    with pytest.raises(MetadataOperationFailed):
        await migrate(migrator, app_version="d" * 40, directory=tmp_path)
    assert await inspect("SELECT schema_version AS v FROM lakespace_meta.deployment_state") == [
        {"v": 68}]
    assert await inspect(f"SELECT role_name FROM lakespace_meta.{EARLIER}roles "
                         "WHERE role_name='legacy'") == []

    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    async with environment.actor_transaction("lakespace_meta_web", ADMIN) as connection:
        await connection.execute("SELECT lakespace_meta.create_role('legacy',NULL)")
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    assert (await migrate(migrator, app_version="d" * 40, directory=tmp_path)
            ).applied_versions == (69,)

    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    async with environment.actor_transaction("lakespace_meta_web", ADMIN) as connection:
        await connection.execute(
            "SELECT lakespace_meta.grant_object_privilege(%s,'table','SELECT','legacy',false)",
            (uuid4(),))
    with pytest.raises(MetadataSchemaMismatch):
        await revert(migrator, version=69, directory=tmp_path)  # not in maintenance
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    result = await revert(migrator, version=69, directory=tmp_path)
    assert result.schema_version == 68
    assert await inspect(
        f"SELECT to_regclass('lakespace_meta.{EARLIER}object_privileges') AS objects, "
        f"to_regclass('lakespace_meta.{EARLIER}scope_privileges') AS scopes, "
        "(SELECT count(*) FROM pg_constraint "
        f" WHERE conname='{EARLIER}user_roles_role_exists') AS keys, "
        f"(SELECT count(*) FROM lakespace_meta.{EARLIER}roles WHERE role_name='legacy') AS "
        "kept_role, "
        "(SELECT count(*) FROM lakespace_meta.audit_log "
        f" WHERE object_type='{EARLIER}privilege') AS kept_audit"
    ) == [{"objects": None, "scopes": None, "keys": 0, "kept_role": 1, "kept_audit": 1}]

    reapplied = await migrate(migrator, app_version="d" * 40, directory=tmp_path)
    assert reapplied.applied_versions == (69,)
