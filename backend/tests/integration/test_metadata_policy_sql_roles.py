"""CREATE ROLE, DROP ROLE and DROP DATABASE's grants from the gateway on PG17 (0139).

The gateway runs ``CREATE ROLE``, ``DROP ROLE`` and the policy-store part of
``DROP DATABASE`` on its own login (``lakespace_meta_engine``) as the
signed-in USER and its active role. ``change_role_definition`` applies the
app's role administration: an administrator role only, a plain role name,
``accountadmin`` and the built-in roles never dropped, a role a user holds
or that owns objects refused. ``drop_database_grants`` removes the grants by
name on one database for an administrator or a role that holds CREATE
SCHEMA on it, refuses while a data policy is defined in or attached to it,
and is a no-op for a database without grants. Every change is audited and
bumps the store revision; other logins cannot call the functions; the
migration reverses.
"""

from __future__ import annotations

from uuid import uuid4

import psycopg
import pytest

from app.core.metadata_migrations import migrate, revert
from tests.integration.test_metadata_admin_roles_any_case import _directory
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import (  # noqa: F401
    ADMIN,
    READER,
    SECURITY,
    person,
    store,
)

pytestmark = pytest.mark.metadata_pg

MIGRATION = 139
ENGINE = "lakespace_meta_engine"
DEFINE = "SELECT lakespace_meta.change_role_definition(%s,%s,%s) AS outcome"
DATABASE = "SELECT lakespace_meta.drop_database_grants(%s) AS removed"


async def on_engine(store, sql, params=(), actor=ADMIN, login=ENGINE):  # noqa: F811
    async with store.environment.actor_transaction(login, actor) as connection:
        cursor = await connection.execute(sql, params)
        return await cursor.fetchone()


async def define(store, create, role, comment=None, actor=ADMIN):  # noqa: F811
    return (await on_engine(store, DEFINE, (create, role, comment), actor))["outcome"]


async def refused(store, sqlstate, sql, params=(), actor=ADMIN, login=ENGINE):  # noqa: F811
    with pytest.raises(psycopg.Error) as caught:
        await on_engine(store, sql, params, actor, login)
    assert caught.value.sqlstate == sqlstate, caught.value


async def role_names(store):  # noqa: F811
    rows = await store.inspect("SELECT role_name FROM lakespace_meta.lakespace_roles")
    return {r["role_name"] for r in rows}


async def test_an_administrator_creates_and_drops_a_role(store):  # noqa: F811
    await store.create("reader")
    start = await store.revision()
    assert await define(store, True, "QA_Viewer", "Reads QA") == "created"
    assert await define(store, True, "qa_viewer", None, SECURITY) == "exists"
    assert await store.revision() == start + 1
    row = (await store.inspect(
        "SELECT comment, created_by FROM lakespace_meta.lakespace_roles "
        "WHERE role_name='qa_viewer'"))[0]
    assert row == {"comment": "Reads QA", "created_by": "lakespace_admin"}
    # A dropped role takes its hierarchy edges with it.
    await store.grant("reader", "qa_viewer")
    assert await define(store, False, "QA_VIEWER") == "dropped"
    assert await define(store, False, "qa_viewer") == "missing"
    assert "qa_viewer" not in await role_names(store)
    edges = await store.inspect(
        "SELECT count(*) AS n FROM lakespace_meta.lakespace_role_grants "
        "WHERE grantee_role='qa_viewer' OR granted_role='qa_viewer'")
    assert edges == [{"n": 0}]
    events = await store.events("qa_viewer")
    assert [(e["action"], e["user_name"]) for e in events][0] == ("CREATE_ROLE", "lakespace_admin")
    assert events[-1]["action"] == "DROP_ROLE"


async def test_names_and_protected_roles_are_refused(store):  # noqa: F811
    start = await store.revision()
    for name in ("two words", "9lives", "semi;colon", "r" * 129, ""):
        await refused(store, "22023", DEFINE, (True, name, None))
    await refused(store, "22023", DEFINE, (None, "r", None))
    # ACCOUNTADMIN is the one built-in role (0068), in any spelling.
    for name in ("accountadmin", "ACCOUNTADMIN"):
        await refused(store, "42501", DEFINE, (False, name, None))
    assert await store.revision() == start
    assert "accountadmin" in await role_names(store)


async def test_a_role_held_or_owning_objects_stays(store):  # noqa: F811
    for role in ("held", "owner"):
        await store.create(role)
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_users (user_name,default_role,created_by,updated_by) "
        "VALUES ('bo','held','t','t')")
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name,granted_by) "
        "VALUES ('bo','held','t')")
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_object_ownership "
        "(object_id,owner_role,source,granted_by) VALUES (%s,'owner','create','t')", (uuid4(),))
    start = await store.revision()
    await refused(store, "2BP01", DEFINE, (False, "held", None))
    await refused(store, "23503", DEFINE, (False, "owner", None))
    assert {"held", "owner"} <= await role_names(store)
    assert await store.revision() == start


async def test_only_an_administrator_on_the_engine_login_defines_roles(store):  # noqa: F811
    await store.create("analyst")
    start = await store.revision()
    for actor in (person("pat", "analyst"), READER):
        await refused(store, "42501", DEFINE, (True, "new_role", None), actor)
        await refused(store, "42501", DEFINE, (False, "analyst", None), actor)
    for login in ("lakespace_meta_web", "lakespace_meta_query", "lakespace_meta_maintenance"):
        await refused(store, "42501", DEFINE, (True, "new_role", None), login=login)
        await refused(store, "42501", DATABASE, ("sales",), login=login)
    # The engine login still writes no role table directly.
    await refused(store, "42501",
                  "INSERT INTO lakespace_meta.lakespace_roles (role_name,created_by,updated_by) "
                  "VALUES ('x','x','x')")
    assert "new_role" not in await role_names(store)
    assert await store.revision() == start


async def scope_grant(store, database, privilege, role):  # noqa: F811
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_scope_privileges "
        "(scope,database_name,schema_name,object_kind,privilege,grantee_role,grant_option,"
        "granted_by) VALUES ('database',%s,NULL,NULL,%s,%s,false,'t')",
        (database, privilege, role))


async def database_grants(store, database):  # noqa: F811
    rows = await store.inspect(
        "SELECT privilege, grantee_role FROM lakespace_meta.lakespace_scope_privileges "
        "WHERE database_name=%s ORDER BY 1, 2", (database,))
    return [(r["privilege"], r["grantee_role"]) for r in rows]


async def test_drop_database_removes_its_grants_by_name(store):  # noqa: F811
    for role in ("maker", "child", "bystander"):
        await store.create(role)
    await store.grant("maker", "child")
    await scope_grant(store, "sales", "CREATE SCHEMA", "maker")
    await scope_grant(store, "sales", "USAGE", "maker")
    await scope_grant(store, "sales", "USAGE", "bystander")
    await scope_grant(store, "other", "USAGE", "bystander")
    start = await store.revision()
    # A bystander, a service and a name outside the rule are refused.
    await refused(store, "42501", DATABASE, ("sales",), person("cy", "bystander"))
    await refused(store, "42501", DATABASE, ("sales",), READER)
    await refused(store, "22023", DATABASE, ("Sales;",), person("cy", "maker"))
    assert len(await database_grants(store, "sales")) == 3
    # A database without grants is a no-op, for anyone.
    assert (await on_engine(store, DATABASE, ("empty",), person("cy", "bystander")))[
        "removed"] == 0
    assert await store.revision() == start
    # The creator, through a role that inherits its grant.
    assert (await on_engine(store, DATABASE, ("sales",), person("cy", "child")))["removed"] == 3
    assert await database_grants(store, "sales") == []
    assert await database_grants(store, "other") == [("USAGE", "bystander")]
    assert await store.revision() == start + 1
    revoked = await store.inspect(
        "SELECT count(*) AS n FROM lakespace_meta.audit_log "
        "WHERE object_type='lakespace_privilege' AND action='REVOKE_PRIVILEGE' "
        "AND user_name='cy'")
    assert revoked == [{"n": 3}]


async def test_drop_database_is_refused_while_a_policy_is_in_it(store):  # noqa: F811
    await scope_grant(store, "sales", "USAGE", "accountadmin")
    await scope_grant(store, "hr", "USAGE", "accountadmin")
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_data_policies "
        "(policy_name,policy_kind,definition,created_by) "
        "VALUES ('sales.public.eng_only','row_access','CREATE ROW ACCESS POLICY x','t')")
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_policy_attachments "
        "(database_name,schema_name,table_name,column_name,policy_kind,policy_name,"
        "bound_columns,attached_by) VALUES ('hr','public','emp','','row_access',"
        "'sales.public.eng_only',ARRAY['dept'],'t')")
    for database in ("sales", "hr"):
        await refused(store, "2BP01", DATABASE, (database,))
        assert await database_grants(store, database) == [("USAGE", "accountadmin")]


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
            "SELECT to_regprocedure('lakespace_meta.change_role_definition(boolean,text,text)') "
            "IS NOT NULL AS roles, to_regprocedure("
            "'lakespace_meta.drop_database_grants(text)') IS NOT NULL AS grants")
        return await cursor.fetchone()

    assert await state() == {"roles": True, "grants": True}
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    assert (await revert(migrator, version=MIGRATION, directory=directory)).schema_version == (
        MIGRATION - 1)
    assert await state() == {"roles": False, "grants": False}
