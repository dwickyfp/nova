"""Roles and the role hierarchy in the LakeSpace policy store on PG17 (0068):
administrators create, comment and drop roles and grant roles to roles
through fixed functions only; names fold to lowercase; accountadmin is built
in and protected; a cycle, a role still held by a user or owning an object,
and a stale revision are refused; concurrent opposite grants cannot make a
cycle; every change bumps the store revision and is audited; the engine's
policy reader reads the graph; and the migration reverses cleanly."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from uuid import uuid4

import pytest
import pytest_asyncio

from app.core.metadata_db import (
    MetadataConflict,
    MetadataDatabase,
    MetadataIntegrityViolation,
    MetadataOperationFailed,
    MetadataPermissionDenied,
    MetadataSchemaMismatch,
)
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from app.modules.access_control.security_context import SecurityContext
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg

VERSION = len(load_migrations())
# The prefix the policy store's objects had before migration 0130.
EARLIER = "nova_"  # rebrand-r8f: keep, rebrand-r8a: keep, rebrand-r8: keep
ADMIN = SecurityContext("lakespace_admin", "ACCOUNTADMIN", session_id="login-admin")
SECURITY = SecurityContext("sec", "SECURITYADMIN", session_id="login-sec")
#: The app's service roles, built in by 0118.
BUILT_IN_SERVICES = ("ai_search", "monitoring", "syntax_analysis")
READER = SecurityContext("lakespace-policy", "LAKESPACE_WORKER", principal_type="SERVICE")


def person(name, role):
    return SecurityContext(name, role, session_id="login-" + name)


class Store:
    def __init__(self, env, epoch):
        self.environment = env
        self.epoch = epoch
        self.databases = {}

    async def database(self, workload):
        if workload not in self.databases:
            database = MetadataDatabase(self.environment.role_config("lakespace_meta_" + workload))
            await database.open(schema_version=VERSION, metadata_epoch=self.epoch)
            self.databases[workload] = database
        return self.databases[workload]

    @asynccontextmanager
    async def transaction(self, actor=ADMIN, workload="web"):
        async with (await self.database(workload)).transaction(actor) as connection:
            yield connection

    async def call(self, sql, params=(), actor=ADMIN, workload="web"):
        async with self.transaction(actor, workload) as connection:
            cursor = await connection.execute(sql, params)
            return await cursor.fetchone()

    async def create(self, role, comment=None, **kw):
        return (await self.call(
            "SELECT lakespace_meta.create_role(%s,%s) AS "
            "outcome", (role, comment), **kw))["outcome"]

    async def grant(self, granted, grantee, **kw):
        return (await self.call(
            "SELECT lakespace_meta.grant_role_to_role(%s,%s) AS outcome", (granted, grantee),
            **kw))["outcome"]

    async def revoke(self, granted, grantee, **kw):
        return (await self.call(
            "SELECT lakespace_meta.revoke_role_from_role(%s,%s) AS outcome", (granted, grantee),
            **kw))["outcome"]

    async def drop(self, role, revision, **kw):
        await self.call("SELECT lakespace_meta.drop_role(%s,%s)", (role, revision), **kw)

    async def graph(self, actor=ADMIN, workload="web"):
        async with self.transaction(actor, workload) as connection:
            cursor = await connection.execute("SELECT * FROM lakespace_meta.policy_store_roles()")
            return await cursor.fetchall()

    async def roles(self):
        return {row["role_name"]: row for row in await self.graph()}

    async def inspect(self, sql, params=()):
        cursor = await self.environment.admin.execute(sql, params)
        return await cursor.fetchall()

    async def revision(self):
        return (await self.inspect(
            "SELECT revision FROM lakespace_meta.lakespace_policy_revision"))[0]["revision"]

    async def events(self, name):
        return await self.inspect(
            "SELECT action, user_name, metadata_table, metadata_key FROM lakespace_meta.audit_log "
            "WHERE object_type='lakespace_role' AND object_name=%s ORDER BY log_id", (name,))

    async def raw(self, statement, params=()):
        """A row written as the superuser, triggers off: fixtures for other stores."""
        await self.environment.admin.execute("SET session_replication_role=replica")
        try:
            await self.environment.admin.execute(statement, params)
        finally:
            await self.environment.admin.execute("SET session_replication_role=origin")

    async def close(self):
        for database in self.databases.values():
            await database.close()


@pytest_asyncio.fixture
async def store(environment):  # noqa: F811
    await environment.bootstrap()
    await migrate(environment.role_config("lakespace_meta_migrator"), app_version="d" * 40)
    epoch = str(uuid4())
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=false", (epoch,),
    )
    fixture = Store(environment, epoch)
    try:
        yield fixture
    finally:
        await fixture.close()


async def test_accountadmin_is_built_in_and_roles_fold_to_lowercase(store):
    roles = await store.roles()
    assert set(roles) == {"accountadmin", *BUILT_IN_SERVICES}  # the services' (0118, 0125)
    assert roles["accountadmin"]["built_in"] and roles["accountadmin"]["inherits"] == []

    start = await store.revision()
    assert await store.create(" Analyst ", "reads sales") == "created"
    assert await store.revision() == start + 1
    # Created again under any spelling: nothing changes.
    assert await store.create("ANALYST") == "exists"
    assert await store.create("accountadmin") == "exists"
    assert await store.revision() == start + 1
    roles = await store.roles()
    assert roles["analyst"]["comment"] == "reads sales" and not roles["analyst"]["built_in"]
    assert roles["analyst"]["role_revision"] == 1
    assert roles["analyst"]["store_revision"] == start + 1
    [event] = await store.events("analyst")
    assert (event["action"], event["user_name"], event["metadata_table"]) == (
        "CREATE_ROLE", "lakespace_admin", "lakespace_roles")


async def test_bad_names_are_refused(store):
    for name in ("", "   ", None):
        with pytest.raises(MetadataOperationFailed):
            await store.create(name)
    for name in ("all", "None", "default", "a,b", "bad\nrole"):
        with pytest.raises(MetadataIntegrityViolation):
            await store.create(name)
    assert set(await store.roles()) == {"accountadmin", *BUILT_IN_SERVICES}


async def test_only_administrators_on_the_web_login_change_roles(store):
    await store.create("analyst")
    sign_in = SecurityContext("lakespace-sign-in", "LAKESPACE_WORKER", principal_type="SERVICE")
    for actor in (person("alice", "analyst"), READER, sign_in):
        with pytest.raises(MetadataPermissionDenied):
            await store.create("builder", actor=actor)
        with pytest.raises(MetadataPermissionDenied):
            await store.grant("analyst", "accountadmin", actor=actor)
        with pytest.raises(MetadataPermissionDenied):
            await store.drop("analyst", 1, actor=actor)
    for workload in ("maintenance", "engine", "query", "proxy", "task", "agent", "scheduler"):
        with pytest.raises(MetadataPermissionDenied):
            await store.create("builder", workload=workload)
    # securityadmin, user_admin and security_admin administer too.
    assert await store.create("builder", actor=SECURITY) == "created"
    assert await store.create("ops", actor=person("u", "user_admin")) == "created"

    # No login reads or writes the tables directly.
    for statement in (
        "SELECT * FROM lakespace_meta.lakespace_roles",
        "SELECT * FROM lakespace_meta.lakespace_role_grants",
        "INSERT INTO lakespace_meta.lakespace_roles (role_name,created_by,updated_by) VALUES "
        "('x','x','x')",
        "DELETE FROM lakespace_meta.lakespace_roles WHERE role_name='analyst'",
        "INSERT INTO lakespace_meta.lakespace_role_grants (grantee_role,granted_role,granted_by) "
        "VALUES ('analyst','builder','x')",
    ):
        for workload in ("web", "engine", "maintenance"):
            with pytest.raises(MetadataPermissionDenied):
                async with store.transaction(ADMIN if workload == "web" else READER,
                                             workload) as conn:
                    await conn.execute(statement)
    # Nobody but an administrator or the policy reader reads the graph.
    with pytest.raises(MetadataPermissionDenied):
        await store.graph(person("alice", "analyst"))
    for actor, workload in ((ADMIN, "maintenance"), (ADMIN, "engine"), (READER, "maintenance")):
        with pytest.raises(MetadataPermissionDenied):
            await store.graph(actor, workload)
    assert [r["role_name"] for r in await store.graph(READER, "engine")] == [
        "accountadmin", "ai_search", "analyst", "builder", "monitoring", "ops",
        "syntax_analysis"]
    # The reader also reads the store revision, and nothing else of the store.
    async with store.transaction(READER, "engine") as conn:
        cursor = await conn.execute(
            "SELECT count(*) AS n FROM "
            "lakespace_meta.lakespace_policy_revision")
        assert (await cursor.fetchone())["n"] == 1
        cursor = await conn.execute("SELECT count(*) AS n FROM "
                                    "lakespace_meta.lakespace_object_ownership")
        assert (await cursor.fetchone())["n"] == 0


async def test_the_hierarchy_refuses_cycles_and_is_audited(store):
    for role in ("reader", "analyst", "lead"):
        await store.create(role)
    start = await store.revision()
    assert await store.grant("reader", "analyst") == "granted"   # analyst inherits reader
    assert await store.grant("Analyst", "LEAD") == "granted"      # lead inherits analyst
    assert await store.grant("reader", "analyst") == "already_granted"
    assert await store.revision() == start + 2
    roles = await store.roles()
    assert roles["lead"]["inherits"] == ["analyst"] and roles["analyst"]["inherits"] == ["reader"]

    for granted, grantee in (("lead", "reader"), ("lead", "analyst"), ("reader", "reader")):
        with pytest.raises(MetadataIntegrityViolation):
            await store.grant(granted, grantee)
    with pytest.raises(MetadataOperationFailed):
        await store.grant("missing", "reader")
    with pytest.raises(MetadataOperationFailed):
        await store.grant("reader", "missing")
    assert await store.revision() == start + 2

    assert await store.revoke("reader", "analyst") == "revoked"
    assert await store.revoke("reader", "analyst") == "not_granted"
    assert await store.revision() == start + 3
    # With the edge gone, the reverse grant no longer makes a cycle.
    assert await store.grant("analyst", "reader") == "granted"
    events = [(e["action"], e["metadata_key"]) for e in await store.events("analyst")]
    assert events[1:] == [
        ("GRANT_ROLE", {"grantee_role": "analyst", "granted_role": "reader"}),
        ("REVOKE_ROLE", {"grantee_role": "analyst", "granted_role": "reader"}),
    ]


async def test_accountadmin_is_protected(store):
    await store.create("analyst")
    await store.create("ops")
    security = SECURITY
    # Roles may be granted to accountadmin, never revoked from it.
    assert await store.grant("analyst", "accountadmin", actor=security) == "granted"
    for actor in (security, ADMIN):
        with pytest.raises(MetadataPermissionDenied):
            await store.revoke("analyst", "accountadmin", actor=actor)
    # Only an ACCOUNTADMIN actor grants or revokes accountadmin itself.
    with pytest.raises(MetadataPermissionDenied):
        await store.grant("accountadmin", "ops", actor=security)
    assert await store.grant("accountadmin", "ops") == "granted"
    with pytest.raises(MetadataPermissionDenied):
        await store.revoke("accountadmin", "ops", actor=security)
    assert await store.revoke("accountadmin", "ops") == "revoked"
    # It cannot be dropped or commented, by anyone.
    with pytest.raises(MetadataPermissionDenied):
        await store.drop("accountadmin", 1)
    with pytest.raises(MetadataPermissionDenied):
        await store.call("SELECT lakespace_meta.set_role_comment('accountadmin','x',1)")
    assert (await store.roles())["accountadmin"]["inherits"] == ["analyst"]


async def test_dropping_a_role_checks_its_revision_and_dependants(store):
    for role in ("reader", "analyst", "builder"):
        await store.create(role)
    await store.grant("reader", "analyst")
    await store.grant("analyst", "builder")
    row = await store.call(
        "SELECT lakespace_meta.set_role_comment('analyst','new text',1) AS revision")
    assert row["revision"] == 2
    with pytest.raises(MetadataConflict):  # read before the comment changed
        await store.drop("analyst", 1)
    with pytest.raises(MetadataConflict):
        await store.call("SELECT lakespace_meta.set_role_comment('analyst','again',1)")
    with pytest.raises(MetadataOperationFailed):
        await store.drop("missing", 1)

    # Held by a user (0065) or owning an object (0066): refused.
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_users (user_name,default_role,created_by,updated_by) "
        "VALUES ('alice','reader','t','t')")
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name,granted_by) "
        "VALUES ('alice','reader','t')")
    with pytest.raises(MetadataIntegrityViolation):
        await store.drop("reader", 1)
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_object_ownership "
        "(object_id,owner_role,source,granted_by) "
        "VALUES (%s,'builder','create','t')", (uuid4(),))
    with pytest.raises(MetadataIntegrityViolation):
        await store.drop("builder", 1)

    start = await store.revision()
    await store.drop("analyst", 2)
    assert await store.revision() == start + 1
    roles = await store.roles()
    assert "analyst" not in roles and roles["builder"]["inherits"] == []
    # Its edges went with it, each audited, then the role.
    actions = [e["action"] for e in await store.events("analyst")]
    assert actions[-2:] == ["REVOKE_ROLE", "DROP_ROLE"]
    assert [e["action"] for e in await store.events("builder")][-1] == "REVOKE_ROLE"


async def test_concurrent_opposite_grants_never_make_a_cycle(store):
    await store.create("left")
    await store.create("right")

    async def attempt(granted, grantee):
        try:
            return await store.grant(granted, grantee)
        except MetadataIntegrityViolation:
            return "cycle"

    outcomes = await asyncio.gather(*(
        attempt(*pair) for pair in [("left", "right"), ("right", "left")] * 4))
    assert sorted(set(outcomes)) == ["already_granted", "cycle", "granted"]
    assert outcomes.count("granted") == 1
    roles = await store.roles()
    edges = [(r, i) for r, row in roles.items() for i in row["inherits"]]
    assert len(edges) == 1


async def test_the_migration_reverts_in_maintenance_and_reapplies(environment, tmp_path):  # noqa: F811
    (tmp_path / "rollback").mkdir()
    for path in sorted(MIGRATION_DIRECTORY.glob("*.sql"))[:68]:
        (tmp_path / path.name).write_bytes(path.read_bytes())
    for path in (MIGRATION_DIRECTORY / "rollback").glob("*.sql"):
        (tmp_path / "rollback" / path.name).write_bytes(path.read_bytes())
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=tmp_path)
    epoch = str(uuid4())
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=false", (epoch,))
    async with environment.actor_transaction("lakespace_meta_web", ADMIN) as connection:
        await connection.execute("SELECT lakespace_meta.create_role('analyst',NULL)")

    async def inspect(sql):
        cursor = await environment.admin.execute(sql)
        return await cursor.fetchall()

    # At 0068 the store keeps the names it had before 0130 renamed them.
    before = (await inspect("SELECT revision FROM "
                            f"lakespace_meta.{EARLIER}policy_revision"))[0]["revision"]
    with pytest.raises(MetadataSchemaMismatch):
        await revert(migrator, version=68, directory=tmp_path)  # not in maintenance
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    result = await revert(migrator, version=68, directory=tmp_path)
    assert result.schema_version == 67
    assert await inspect(
        f"SELECT to_regclass('lakespace_meta.{EARLIER}roles') AS roles, "
        f"to_regclass('lakespace_meta.{EARLIER}role_grants') AS edges, "
        "to_regprocedure('lakespace_meta.create_role(text,text)') AS create_fn, "
        f"(SELECT revision FROM lakespace_meta.{EARLIER}policy_revision) AS revision, "
        "(SELECT schema_version FROM lakespace_meta.deployment_state) AS version, "
        f"(SELECT count(*) FROM lakespace_meta.audit_log WHERE object_type='{EARLIER}role') AS "
        "kept_audit"
    ) == [{"roles": None, "edges": None, "create_fn": None, "revision": before,
           "version": 67, "kept_audit": 1}]

    reapplied = await migrate(migrator, app_version="d" * 40, directory=tmp_path)
    assert reapplied.applied_versions == (68,)
    assert await inspect(
        "SELECT (SELECT schema_version FROM lakespace_meta.deployment_state) AS version, "
        f"(SELECT array_agg(role_name::text) FROM lakespace_meta.{EARLIER}roles) AS roles"
    ) == [{"version": 68, "roles": ["accountadmin"]}]
