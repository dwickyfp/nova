"""GRANT ROLE, REVOKE ROLE and DROP CURRENT GRANTS from the gateway on PG17 (0136).

The gateway runs ``GRANT ROLE r TO ROLE p | USER u``, ``REVOKE ROLE`` and
``GRANT OWNERSHIP ... DROP CURRENT GRANTS`` on its own login
(``lakespace_meta_engine``) as the signed-in USER and its active role.
``change_role_grant`` applies the app's role administration: an administrator
role only, nothing to or from accountadmin in the hierarchy, accountadmin
never revoked from a user, accountadmin granted to a user only by an
accountadmin actor, a cycle and an unknown name refused, a user's default
role kept. ``transfer_ownership_dropping_grants`` moves the owner and removes
the object's grants in one transaction. Every change is audited and bumps
the store revision; the engine login still writes no table directly; the web
login does not get the new functions; the migration reverses.
"""

from __future__ import annotations

from uuid import uuid4

import psycopg
import pytest

from app.core.metadata_migrations import migrate, revert
from tests.integration.test_metadata_admin_roles_any_case import _directory
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_privileges import OWNERSHIP, grant, privilege_events
from tests.integration.test_metadata_policy_roles import (  # noqa: F401
    ADMIN,
    READER,
    SECURITY,
    person,
    store,
)

pytestmark = pytest.mark.metadata_pg

MIGRATION = 136
ENGINE = "lakespace_meta_engine"
CHANGE = "SELECT lakespace_meta.change_role_grant(%s,%s,%s,%s) AS outcome"
DROPPING = (
    "SELECT lakespace_meta.transfer_ownership_dropping_grants(%s::uuid,%s,%s) AS revision"
)


async def on_engine(store, sql, params=(), actor=ADMIN, login=ENGINE):  # noqa: F811
    """One statement as ``actor`` on ``login``; a refusal raises the driver's
    error, whose SQLSTATE the test reads."""
    async with store.environment.actor_transaction(login, actor) as connection:
        cursor = await connection.execute(sql, params)
        return await cursor.fetchone()


async def change(store, grant, role, kind, grantee, actor=ADMIN):  # noqa: F811
    return (await on_engine(store, CHANGE, (grant, role, kind, grantee), actor))["outcome"]


async def refused(store, sqlstate, sql, params=(), actor=ADMIN, login=ENGINE):  # noqa: F811
    with pytest.raises(psycopg.Error) as caught:
        await on_engine(store, sql, params, actor, login)
    assert caught.value.sqlstate == sqlstate, caught.value


async def user(store, name, roles, default):  # noqa: F811
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_users (user_name,default_role,created_by,updated_by) "
        "VALUES (%s,%s,'t','t')", (name, default))
    for role in roles:
        await store.raw(
            "INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name,granted_by) "
            "VALUES (%s,%s,'t')", (name, role))


async def user_roles(store, name):  # noqa: F811
    rows = await store.inspect(
        "SELECT role_name FROM lakespace_meta.lakespace_user_roles WHERE user_name=%s "
        "ORDER BY role_name", (name,))
    return [r["role_name"] for r in rows]


async def hierarchy(store):  # noqa: F811
    rows = await store.inspect(
        "SELECT grantee_role, granted_role FROM lakespace_meta.lakespace_role_grants "
        "ORDER BY 1, 2")
    return {(r["grantee_role"], r["granted_role"]) for r in rows}


async def test_an_administrator_grants_and_revokes_roles_to_roles(store):  # noqa: F811
    for role in ("analyst", "heir", "reader"):
        await store.create(role)
    start = await store.revision()
    assert await change(store, True, "ANALYST", "role", "heir") == "granted"
    assert await change(store, True, "analyst", "role", "heir") == "already_granted"
    assert ("heir", "analyst") in await hierarchy(store)
    # Every administrator role may, as in the app.
    assert await change(store, True, "reader", "role", "analyst", SECURITY) == "granted"
    assert await store.revision() == start + 2
    assert await change(store, False, "analyst", "role", "heir") == "revoked"
    assert await change(store, False, "analyst", "role", "heir") == "not_granted"
    assert ("heir", "analyst") not in await hierarchy(store)
    assert await store.revision() == start + 3
    events = await store.events("heir")
    assert [(e["action"], e["user_name"]) for e in events][-2:] == [
        ("GRANT_ROLE", "lakespace_admin"), ("REVOKE_ROLE", "lakespace_admin")]
    # The engine's policy reader sees the graph as changed.
    async with store.environment.actor_transaction(ENGINE, READER) as connection:
        cursor = await connection.execute(
            "SELECT role_name, inherits FROM lakespace_meta.policy_store_roles()")
        graph = {r["role_name"]: r["inherits"] for r in await cursor.fetchall()}
    assert graph["analyst"] == ["reader"] and graph["heir"] == []


async def test_a_cycle_and_an_unknown_role_are_refused(store):  # noqa: F811
    for role in ("a", "b", "c"):
        await store.create(role)
    await change(store, True, "a", "role", "b")
    await change(store, True, "b", "role", "c")
    start = await store.revision()
    await refused(store, "23514", CHANGE, (True, "c", "role", "a"))
    await refused(store, "23514", CHANGE, (True, "a", "role", "a"))
    await refused(store, "42704", CHANGE, (True, "ghost", "role", "a"))
    await refused(store, "42704", CHANGE, (False, "a", "role", "ghost"))
    await refused(store, "42704", CHANGE, (True, "a", "user", "nobody"))
    await refused(store, "22023", CHANGE, (True, "a", "group", "b"))
    assert await hierarchy(store) == {("b", "a"), ("c", "b")}
    assert await store.revision() == start


async def test_only_an_administrator_on_the_engine_login_changes_roles(store):  # noqa: F811
    for role in ("analyst", "heir"):
        await store.create(role)
    await user(store, "bo", ["heir"], "heir")
    start = await store.revision()
    for actor in (person("pat", "analyst"), READER, OWNERSHIP):
        await refused(store, "42501", CHANGE, (True, "analyst", "role", "heir"), actor)
        await refused(store, "42501", CHANGE, (True, "analyst", "user", "bo"), actor)
    # Other logins cannot call it, not even the web as an administrator.
    for login in ("lakespace_meta_web", "lakespace_meta_query", "lakespace_meta_maintenance"):
        await refused(store, "42501", CHANGE, (True, "analyst", "role", "heir"), login=login)
    # The engine login still writes no table directly.
    await refused(store, "42501",
                  "INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name) "
                  "VALUES ('bo','analyst')")
    await refused(store, "42501",
                  "INSERT INTO lakespace_meta.lakespace_role_grants "
                  "(grantee_role,granted_role,granted_by) VALUES ('heir','analyst','x')")
    # Nor creates or drops roles: only the grant function is the engine's.
    await refused(store, "42501", "SELECT lakespace_meta.create_role('x', NULL)")
    assert await user_roles(store, "bo") == ["heir"]
    assert await store.revision() == start


async def test_a_user_is_granted_and_revoked_a_role_with_audit(store):  # noqa: F811
    for role in ("analyst", "heir"):
        await store.create(role)
    await user(store, "bo", ["heir"], "heir")
    start = await store.revision()
    assert await change(store, True, "Analyst", "user", "bo") == "granted"
    assert await change(store, True, "analyst", "user", "bo") == "already_granted"
    assert await user_roles(store, "bo") == ["analyst", "heir"]
    # The gateway's read of users' roles (0077) sees it.
    async with store.environment.actor_transaction(ENGINE, READER) as connection:
        cursor = await connection.execute(
            "SELECT role_name FROM lakespace_meta.policy_store_user_roles() WHERE user_name='bo'")
        assert [r["role_name"] for r in await cursor.fetchall()] == ["analyst", "heir"]
    # The default role stays until the default changes.
    await refused(store, "2BP01", CHANGE, (False, "heir", "user", "bo"))
    assert await change(store, False, "analyst", "user", "bo", SECURITY) == "revoked"
    assert await change(store, False, "analyst", "user", "bo") == "not_granted"
    assert await user_roles(store, "bo") == ["heir"]
    assert await store.revision() == start + 2
    events = await store.inspect(
        "SELECT action, user_name, active_role, metadata_key FROM lakespace_meta.audit_log "
        "WHERE object_type='lakespace_user' AND object_name='bo' ORDER BY log_id")
    assert [(e["action"], e["user_name"], e["metadata_key"]["role_name"]) for e in events] == [
        ("GRANT_ROLE", "lakespace_admin", "analyst"), ("REVOKE_ROLE", "sec", "analyst")]
    granted_by = await store.inspect(
        "SELECT granted_by FROM lakespace_meta.lakespace_user_roles "
        "WHERE user_name='bo' AND role_name='heir'")
    assert granted_by == [{"granted_by": "t"}]


async def test_accountadmin_keeps_its_guards(store):  # noqa: F811
    for role in ("analyst", "heir"):
        await store.create(role)
    await user(store, "bo", ["heir"], "heir")
    await user(store, "root_two", ["accountadmin"], "accountadmin")
    start = await store.revision()
    # The hierarchy around accountadmin is immutable here, even for it.
    for params in ((True, "accountadmin", "role", "analyst"),
                   (True, "analyst", "role", "accountadmin"),
                   (False, "analyst", "role", "accountadmin"),
                   (False, "accountadmin", "role", "analyst")):
        await refused(store, "42501", CHANGE, params)
    # Only an accountadmin actor makes a user an accountadmin, or changes the
    # roles of a user who is one.
    await refused(store, "42501", CHANGE, (True, "accountadmin", "user", "bo"), SECURITY)
    await refused(store, "42501", CHANGE, (True, "analyst", "user", "root_two"), SECURITY)
    # accountadmin is never revoked from a user in SQL.
    await refused(store, "42501", CHANGE, (False, "accountadmin", "user", "root_two"))
    assert await store.revision() == start
    assert await hierarchy(store) == set()
    assert await change(store, True, "accountadmin", "user", "bo") == "granted"
    assert await user_roles(store, "bo") == ["accountadmin", "heir"]


async def owned(store, owner, grants):  # noqa: F811
    """An object owned by ``owner`` with SELECT granted to each of ``grants``."""
    object_id = uuid4()
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_object_ownership "
        "(object_id,owner_role,source,granted_by) VALUES (%s,%s,'create','t')",
        (object_id, owner))
    for role in grants:
        assert await grant(store, object_id, "table", "SELECT", role) == "granted"
    return object_id


async def ownership(store, object_id):  # noqa: F811
    rows = await store.inspect(
        "SELECT owner_role, source, revision FROM lakespace_meta.lakespace_object_ownership "
        "WHERE object_id=%s", (object_id,))
    return rows[0]


async def object_grants(store, object_id):  # noqa: F811
    rows = await store.inspect(
        "SELECT grantee_role FROM lakespace_meta.lakespace_object_privileges "
        "WHERE object_id=%s ORDER BY 1", (object_id,))
    return [r["grantee_role"] for r in rows]


async def test_drop_current_grants_moves_the_owner_and_removes_the_grants(store):  # noqa: F811
    for role in ("builder", "steward", "reader", "auditor"):
        await store.create(role)
    target = await owned(store, "builder", ["reader", "auditor"])
    other = await owned(store, "builder", ["reader"])
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_scope_privileges "
        "(scope,database_name,schema_name,object_kind,privilege,grantee_role,grant_option,"
        "granted_by) VALUES ('all','sales','public','table','SELECT','reader',false,'t')")
    start = await store.revision()
    revision = (await ownership(store, target))["revision"]
    # The current owner, as the signed-in user with that active role.
    row = await on_engine(store, DROPPING, (str(target), "steward", revision),
                          person("bob", "builder"))
    assert row["revision"] == revision + 1
    assert await ownership(store, target) == {
        "owner_role": "steward", "source": "transfer", "revision": revision + 1}
    assert await object_grants(store, target) == []
    # Only that object's grants; grants by name and other objects stay.
    assert await object_grants(store, other) == ["reader"]
    scoped = await store.inspect(
        "SELECT count(*) AS n FROM lakespace_meta.lakespace_scope_privileges "
        "WHERE grantee_role='reader'")
    assert scoped == [{"n": 1}]
    assert await store.revision() > start
    revoked = [e for e in await privilege_events(store)
               if e["action"] == "REVOKE_PRIVILEGE" and e["object_name"] == str(target)]
    assert len(revoked) == 2
    moved = await store.inspect(
        "SELECT user_name FROM lakespace_meta.audit_log WHERE action='OWNERSHIP_TRANSFERRED' "
        "AND object_name=%s", (str(target),))
    assert moved == [{"user_name": "bob"}]


async def test_a_refused_transfer_keeps_owner_and_grants(store):  # noqa: F811
    for role in ("builder", "steward", "reader"):
        await store.create(role)
    target = await owned(store, "builder", ["reader"])
    revision = (await ownership(store, target))["revision"]
    start = await store.revision()
    # Neither another role, nor a stale revision, nor a service, nor the web.
    await refused(store, "42501", DROPPING, (str(target), "steward", revision),
                  person("eve", "steward"))
    await refused(store, "40001", DROPPING, (str(target), "steward", revision + 7))
    await refused(store, "42501", DROPPING, (str(target), "steward", revision), OWNERSHIP)
    await refused(store, "42501", DROPPING, (str(target), "steward", revision),
                  login="lakespace_meta_web")
    await refused(store, "42501", DROPPING, (str(uuid4()), "steward", 1))
    assert (await ownership(store, target))["owner_role"] == "builder"
    assert await object_grants(store, target) == ["reader"]
    assert await store.revision() == start
    # An administrator may, as for KEEP CURRENT GRANTS (transfer_ownership).
    await on_engine(store, DROPPING, (str(target), "steward", revision))
    assert await object_grants(store, target) == []


async def test_the_migration_reverses(environment, tmp_path):  # noqa: F811
    directory = _directory(tmp_path, MIGRATION)
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=directory)
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=false",
        (str(uuid4()),))

    async def state():
        cursor = await environment.admin.execute(
            "SELECT to_regprocedure('lakespace_meta.change_role_grant(boolean,text,text,text)') "
            "IS NOT NULL AS roles, to_regprocedure("
            "'lakespace_meta.transfer_ownership_dropping_grants(uuid,text,bigint)') IS NOT NULL "
            "AS ownership, (SELECT with_check LIKE '%%''lakespace_user''%%' FROM pg_policies "
            "WHERE policyname='audit_engine_trigger_insert') AS audited, "
            "position('lakespace_meta_engine' IN "
            "pg_get_functiondef('lakespace_meta.lakespace_user_role_guard()'::regprocedure)) > 0 "
            "AS guard, position('lakespace_meta_engine' IN pg_get_functiondef("
            "'lakespace_meta.policy_store_role_change()'::regprocedure)) > 0 AS role_change")
        return await cursor.fetchone()

    assert await state() == {"roles": True, "ownership": True, "audited": True, "guard": True,
                             "role_change": True}
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    assert (await revert(migrator, version=MIGRATION, directory=directory)).schema_version == (
        MIGRATION - 1)
    assert await state() == {"roles": False, "ownership": False, "audited": False,
                             "guard": False, "role_change": False}
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    # The web login still administers roles as before.
    async with environment.actor_transaction("lakespace_meta_web", ADMIN) as connection:
        cursor = await connection.execute(
            "SELECT lakespace_meta.create_role('after_revert', NULL) AS outcome")
        assert (await cursor.fetchone())["outcome"] == "created"
