"""LakeSpace's user store on PG17 (0065): administrators manage users and folded
roles, a hash is write-only, sign-in returns the stored roles and opens one
active role for the identity assertion, ten failures lock a user, ACCOUNTADMIN
protections hold under concurrency, every change is audited without a hash,
and the migration reverses cleanly. The MySQL proxy's login signs users in
and does nothing else (0067)."""

from __future__ import annotations

import asyncio
import base64
import json
from contextlib import asynccontextmanager
from uuid import uuid4

import psycopg
import pytest
import pytest_asyncio
from argon2 import PasswordHasher
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from app.core.metadata_db import (
    MetadataConflict,
    MetadataDatabase,
    MetadataIntegrityViolation,
    MetadataPermissionDenied,
    MetadataSchemaMismatch,
)
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import (
    MIGRATION_DIRECTORY,
    SchemaManifestError,
    load_migrations,
)
from app.modules.access_control.security_context import SecurityContext
from app.modules.auth.user_store import (
    SIGN_IN_ACTOR,
    LakeSpaceSignIn,
    LakeSpaceUserRepository,
    PasswordChangeRequired,
    RoleNotAssigned,
    SignInRefused,
    open_user_session,
)
from app.sql_frontend.engine.assertion import AssertionKey
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg

PASSWORD = "correct horse battery 4"
ADMIN = SecurityContext("lakespace_admin", "ACCOUNTADMIN", session_id="login-admin")
# The sign-in service's name before migration 0132 renamed it.
EARLIER_SIGN_IN_ACTOR = SecurityContext(
    "nova-sign-in",  # rebrand-r8f2: keep, rebrand-r8: keep
    "NOVA_WORKER",  # rebrand-r8f2: keep, rebrand-r8: keep
    principal_type="SERVICE",
)
SECURITY = SecurityContext("sec_officer", "SECURITYADMIN", session_id="login-sec")
VERSION = len(load_migrations())
# The prefix the policy store's objects had before migration 0130.
EARLIER = "nova_"  # rebrand-r8f: keep, rebrand-r8a: keep, rebrand-r8: keep
#: The roles the shared fixture creates in the policy store before any user.
ROLES = ("analyst", "public", "reader")


def person(name, role="analyst"):
    return SecurityContext(name, role, session_id="login-" + name)


class Store:
    def __init__(self, env, epoch):
        self.environment = env
        self.epoch = epoch
        self.web = MetadataDatabase(env.role_config("lakespace_meta_web"))

    @asynccontextmanager
    async def transaction(self, actor):
        async with self.web.transaction(actor) as connection:
            yield LakeSpaceUserRepository(connection, actor), connection

    @asynccontextmanager
    async def workload(self, name, actor):
        database = MetadataDatabase(self.environment.role_config("lakespace_meta_" + name))
        await database.open(schema_version=VERSION, metadata_epoch=self.epoch)
        try:
            async with database.transaction(actor) as connection:
                yield connection
        finally:
            await database.close()

    async def inspect(self, sql, params=()):
        cursor = await self.environment.admin.execute(sql, params)
        return await cursor.fetchall()

    async def create(self, name, roles, default, *, actor=ADMIN, password=PASSWORD, **changes):
        async with self.transaction(actor) as (users, _):
            return await users.create_user(
                name, roles=roles, default_role=default, password=password, **changes,
            )


@pytest_asyncio.fixture
async def store(environment):  # noqa: F811
    await environment.bootstrap()
    await migrate(environment.role_config("lakespace_meta_migrator"), app_version="d" * 40)
    epoch = str(uuid4())
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=false", (epoch,),
    )
    fixture = Store(environment, epoch)
    await fixture.web.open(schema_version=VERSION, metadata_epoch=epoch)
    # A user is granted only roles the policy store has (0069).
    async with fixture.web.transaction(ADMIN) as connection:
        for role in ROLES:
            await connection.execute("SELECT lakespace_meta.create_role(%s,NULL)", (role,))
    try:
        yield fixture
    finally:
        await fixture.web.close()


class Gateway:
    def __init__(self):
        self.assertions = []

    def open_session(self, assertion):
        self.assertions.append(assertion)
        return object()


def claims(assertion):
    payload = assertion.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))


async def test_sign_in_returns_the_stored_roles_and_asserts_one_folded_role(store):
    created = await store.create("alice", ["Analyst", "PUBLIC"], "ANALYST")
    assert created["roles"] == ["analyst", "public"] and created["default_role"] == "analyst"
    assert created["has_password"] and created["must_change_password"]
    assert "password_hash" not in created

    user = await LakeSpaceSignIn(store.web).authenticate("alice", PASSWORD)
    assert user.roles == {"analyst", "public"} and user.default_role == "analyst"
    assert user.identity(session_id="s1").active_role == "analyst"
    identity = user.identity(session_id="s1", role="PUBLIC", security_context_version=3)
    assert identity.active_role == "public"
    with pytest.raises(RoleNotAssigned):
        user.identity(session_id="s1", role="sales")

    key, gateway = AssertionKey("k1", Ed25519PrivateKey.generate()), Gateway()
    with pytest.raises(PasswordChangeRequired):
        open_user_session(gateway, key, user, identity)
    async with store.transaction(person("alice")) as (users, _):
        await users.change_own_password(PASSWORD, "a new long password 4")
    with pytest.raises(SignInRefused):
        await LakeSpaceSignIn(store.web).authenticate("alice", PASSWORD)
    user = await LakeSpaceSignIn(store.web).authenticate("alice", "a new long password 4")
    assert not user.must_change_password
    open_user_session(gateway, key, user, user.identity(
        session_id="s2", role="Analyst", security_context_version=3))
    signed = claims(gateway.assertions[-1])
    assert (signed["sub"], signed["role"], signed["scv"], signed["sid"]) == (
        "alice", "analyst", 3, "s2")
    with pytest.raises(RoleNotAssigned):
        open_user_session(gateway, key, user, SecurityContext("alice", "sales", session_id="s2"))
    with pytest.raises(SignInRefused):
        open_user_session(gateway, key, user, SecurityContext("bob", "analyst", session_id="s2"))
    assert len(gateway.assertions) == 1


async def test_a_hash_is_write_only_and_a_user_sees_only_themself(store):
    await store.create("alice", ["analyst"], "analyst")
    await store.create("bob", ["analyst"], "analyst")
    with pytest.raises(MetadataPermissionDenied):
        async with store.transaction(ADMIN) as (_, conn):
            await conn.execute("SELECT password_hash FROM lakespace_meta.lakespace_users")
    async with store.transaction(person("alice")) as (users, conn):
        cursor = await conn.execute("SELECT user_name FROM lakespace_meta.lakespace_users")
        assert await cursor.fetchall() == [{"user_name": "alice"}]
        assert await users.user("bob") is None
        assert (await users.credential("alice"))["roles"] == ["analyst"]
    with pytest.raises(MetadataPermissionDenied):
        async with store.transaction(person("alice")) as (users, _):
            await users.credential("bob")
    async with store.transaction(SIGN_IN_ACTOR) as (_, conn):
        cursor = await conn.execute("SELECT user_name FROM lakespace_meta.lakespace_users")
        assert await cursor.fetchall() == []
    # Someone else's sign-in actor name does not open the credential function.
    impostor = SecurityContext("lakespace-sign-in", "LAKESPACE_WORKER")
    with pytest.raises(MetadataPermissionDenied):
        async with store.transaction(impostor) as (users, _):
            await users.credential("bob")


async def test_nobody_else_can_probe_who_holds_accountadmin(store):
    await store.create("ada", ["accountadmin"], "accountadmin")
    await store.create("alice", ["analyst"], "analyst")
    for statement in ("SELECT lakespace_meta.user_store_holds_accountadmin('ada')",
                      "SELECT lakespace_meta.user_store_other_accountadmin('ada')"):
        with pytest.raises(MetadataPermissionDenied):
            async with store.transaction(person("alice")) as (_, conn):
                await conn.execute(statement)
    async with store.transaction(person("alice")) as (_, conn):
        cursor = await conn.execute(
            "SELECT lakespace_meta.user_store_holds_accountadmin('alice') AS held")
        assert await cursor.fetchone() == {"held": False}


async def test_a_user_cannot_administer_or_change_more_than_their_password(store):
    created = await store.create("alice", ["analyst"], "analyst")
    for change in (
        lambda users: users.create_user("eve", roles=["analyst"], default_role="analyst"),
        lambda users: users.grant_role("alice", "securityadmin"),
        lambda users: users.set_locked("alice", True, expected_revision=created["revision"]),
        lambda users: users.set_default_role("alice", "analyst",
                                             expected_revision=created["revision"]),
    ):
        with pytest.raises(MetadataPermissionDenied):
            async with store.transaction(person("alice")) as (users, _):
                await change(users)
    with pytest.raises(SignInRefused):
        async with store.transaction(person("alice")) as (users, _):
            await users.change_own_password("not my password", "another long password 4")


async def test_ten_failures_lock_a_user_and_every_attempt_is_audited(store):
    await store.create("alice", ["analyst"], "analyst")
    sign_in = LakeSpaceSignIn(store.web)
    for _ in range(10):
        with pytest.raises(SignInRefused):
            await sign_in.authenticate("alice", "wrong password")
    with pytest.raises(SignInRefused):
        await sign_in.authenticate("alice", PASSWORD)
    with pytest.raises(SignInRefused):
        await sign_in.authenticate("nobody", PASSWORD)
    rows = await store.inspect(
        "SELECT object_name, status, error_message, user_name FROM lakespace_meta.audit_log "
        "WHERE event_type='authentication' ORDER BY event_time")
    assert [row["error_message"] for row in rows] == (
        ["refused"] * 9 + ["locked", "refused", "unknown"])
    assert {row["user_name"] for row in rows} == {"lakespace-sign-in"}
    async with store.transaction(ADMIN) as (users, _):
        state = await users.user("alice")
        assert state["locked"] and state["failed_sign_ins"] == 10
        await users.set_locked("alice", False, expected_revision=state["revision"])
    user = await sign_in.authenticate("alice", PASSWORD)
    assert user.name == "alice"
    rows = await store.inspect(
        "SELECT status FROM lakespace_meta.audit_log WHERE event_type='authentication' "
        "ORDER BY event_time DESC LIMIT 1")
    assert rows == [{"status": "SUCCESS"}]


async def test_a_user_without_a_password_cannot_sign_in(store):
    await store.create("migrated", ["analyst"], "analyst", password=None)
    with pytest.raises(SignInRefused):
        await LakeSpaceSignIn(store.web).authenticate("migrated", "")
    with pytest.raises(SignInRefused):
        await LakeSpaceSignIn(store.web).authenticate("migrated", PASSWORD)
    async with store.transaction(ADMIN) as (users, _):
        state = await users.user("migrated")
        assert not state["has_password"]
        await users.set_password("migrated", PASSWORD, expected_revision=state["revision"])
    signed_in = await LakeSpaceSignIn(store.web).authenticate("migrated", PASSWORD)
    assert signed_in.must_change_password


async def test_a_weaker_hash_is_replaced_at_the_next_sign_in(store):
    created = await store.create("alice", ["analyst"], "analyst")
    weak = PasswordHasher(time_cost=1, memory_cost=8192, parallelism=1).hash(PASSWORD)
    async with store.transaction(ADMIN) as (_, conn):
        await conn.execute("UPDATE lakespace_meta.lakespace_users SET password_hash=%s WHERE "
                           "user_name=%s",
                           (weak, "alice"))
    await LakeSpaceSignIn(store.web).authenticate("alice", PASSWORD)
    rows = await store.inspect(
        "SELECT password_hash, revision FROM lakespace_meta.lakespace_users WHERE "
        "user_name='alice'")
    assert rows[0]["password_hash"].startswith("$argon2id$v=19$m=65536,t=3,p=4$")
    assert rows[0]["revision"] == created["revision"] + 2
    audited = await store.inspect(
        "SELECT action, metadata_key FROM lakespace_meta.audit_log WHERE action='SIGN_IN_STATE'")
    assert audited == [{"action": "SIGN_IN_STATE",
                        "metadata_key": {"user_name": "alice", "changed": ["password_rehashed"]}}]


async def test_a_password_changed_during_sign_in_makes_the_attempt_stale(store):
    created = await store.create("alice", ["analyst"], "analyst")
    async with store.transaction(SIGN_IN_ACTOR) as (users, _):
        credential = await users.credential("alice")
    async with store.transaction(ADMIN) as (users, _):
        await users.set_password("alice", "replaced password 4",
                                 expected_revision=created["revision"])
    async with store.transaction(SIGN_IN_ACTOR) as (users, _):
        assert await users.record_sign_in(
            "alice", revision=credential["revision"], succeeded=True, rehash=None) == "stale"


async def test_a_stale_revision_is_a_conflict(store):
    created = await store.create("alice", ["analyst", "public"], "analyst")
    async with store.transaction(ADMIN) as (users, _):
        await users.set_default_role("alice", "PUBLIC", expected_revision=created["revision"])
    with pytest.raises(MetadataConflict):
        async with store.transaction(ADMIN) as (users, _):
            await users.set_locked("alice", True, expected_revision=created["revision"])


async def test_the_default_role_is_one_of_the_users_roles_at_commit(store):
    with pytest.raises(MetadataIntegrityViolation):
        await store.create("alice", ["analyst"], "sales")
    await store.create("alice", ["analyst", "public"], "analyst")
    with pytest.raises(MetadataIntegrityViolation):
        async with store.transaction(ADMIN) as (users, _):
            await users.revoke_role("alice", "ANALYST")
    async with store.transaction(ADMIN) as (users, _):
        assert await users.revoke_role("alice", "public")
        assert (await users.user("alice"))["roles"] == ["analyst"]


async def test_role_names_are_folded_and_reserved_names_refused(store):
    with pytest.raises(MetadataIntegrityViolation):
        await store.create("alice", ["all"], "all")
    with pytest.raises(MetadataIntegrityViolation):
        await store.create("root", ["analyst"], "analyst")
    await store.create("alice", ["Analyst"], "analyst")
    with pytest.raises(MetadataIntegrityViolation):
        async with store.transaction(ADMIN) as (_, conn):
            await conn.execute(
                "INSERT INTO lakespace_meta.lakespace_user_roles "
                "(user_name,role_name) "
                               "VALUES ('alice','Sales')")


async def test_accountadmin_is_protected_from_other_administrators(store):
    await store.create("ada", ["accountadmin"], "accountadmin")
    await store.create("bob", ["analyst"], "analyst", actor=SECURITY)
    ada = (await store.inspect("SELECT revision FROM lakespace_meta.lakespace_users "
                               "WHERE user_name='ada'"))[0]["revision"]
    for change in (
        lambda users: users.grant_role("bob", "ACCOUNTADMIN"),
        lambda users: users.create_user("eve", roles=["accountadmin"],
                                        default_role="accountadmin"),
        lambda users: users.grant_role("ada", "analyst"),
        lambda users: users.set_locked("ada", True, expected_revision=ada),
        lambda users: users.set_password("ada", "taken over password 4", expected_revision=ada),
        lambda users: users.remove_user("ada", expected_revision=ada),
    ):
        with pytest.raises(MetadataPermissionDenied):
            async with store.transaction(SECURITY) as (users, _):
                await change(users)


async def test_the_last_usable_accountadmin_cannot_be_removed_locked_or_demoted(store):
    await store.create("ada", ["accountadmin", "analyst"], "analyst")
    ada = (await store.inspect("SELECT revision FROM lakespace_meta.lakespace_users "
                               "WHERE user_name='ada'"))[0]["revision"]
    for change in (
        lambda users: users.revoke_role("ada", "accountadmin"),
        lambda users: users.set_locked("ada", True, expected_revision=ada),
        lambda users: users.remove_user("ada", expected_revision=ada),
    ):
        with pytest.raises(MetadataPermissionDenied):
            async with store.transaction(ADMIN) as (users, _):
                await change(users)
    # Failed sign-ins count but never lock the last usable holder out.
    sign_in = LakeSpaceSignIn(store.web)
    for _ in range(10):
        with pytest.raises(SignInRefused):
            await sign_in.authenticate("ada", "wrong password")
    assert (await sign_in.authenticate("ada", PASSWORD)).name == "ada"
    # A second usable holder makes the first one removable.
    await store.create("grace", ["accountadmin"], "accountadmin")
    async with store.transaction(ADMIN) as (users, _):
        assert await users.revoke_role("ada", "accountadmin")


async def test_two_concurrent_demotions_leave_one_accountadmin(store):
    await store.create("ada", ["accountadmin", "analyst"], "analyst")
    await store.create("grace", ["accountadmin", "analyst"], "analyst")

    async def demote(name):
        async with store.transaction(ADMIN) as (users, _):
            await users.revoke_role(name, "accountadmin")
            await asyncio.sleep(0.3)  # hold the change open while the other one runs

    results = await asyncio.gather(demote("ada"), demote("grace"), return_exceptions=True)
    assert sorted(type(result).__name__ for result in results) == [
        "MetadataPermissionDenied", "NoneType"]
    rows = await store.inspect(
        "SELECT count(*) AS n FROM lakespace_meta.lakespace_user_roles WHERE "
        "role_name='accountadmin'")
    assert rows == [{"n": 1}]


async def test_changes_are_audited_and_no_hash_is_ever_recorded(store):
    created = await store.create("alice", ["analyst"], "analyst")
    async with store.transaction(ADMIN) as (users, _):
        await users.grant_role("alice", "public")
        await users.set_password("alice", "replaced password 4",
                                 expected_revision=created["revision"])
    rows = await store.inspect(
        "SELECT action, object_name, metadata_key, user_name, active_role "
        "FROM lakespace_meta.audit_log WHERE object_type='lakespace_user' AND "
        "event_type='metadata' "
        "ORDER BY log_id")
    assert [(row["action"], row["metadata_key"]) for row in rows] == [
        ("CREATE_USER", {"user_name": "alice", "changed": []}),
        ("GRANT_ROLE", {"user_name": "alice", "role_name": "analyst"}),
        ("GRANT_ROLE", {"user_name": "alice", "role_name": "public"}),
        ("ALTER_USER", {"user_name": "alice", "changed": ["password"]}),
    ]
    assert {(row["user_name"], row["active_role"]) for row in rows} == {
        ("lakespace_admin", "ACCOUNTADMIN")}
    text = json.dumps(await store.inspect("SELECT * FROM lakespace_meta.audit_log"), default=str)
    assert "$argon2" not in text and PASSWORD not in text


async def test_removing_a_user_removes_their_roles_in_one_audited_event(store):
    created = await store.create("alice", ["analyst", "public"], "analyst")
    async with store.transaction(ADMIN) as (users, _):
        await users.remove_user("alice", expected_revision=created["revision"])
    assert await store.inspect("SELECT * FROM lakespace_meta.lakespace_user_roles") == []
    rows = await store.inspect(
        "SELECT action FROM lakespace_meta.audit_log WHERE object_type='lakespace_user' "
        "AND event_type='metadata' ORDER BY log_id")
    assert [row["action"] for row in rows][-1] == "DROP_USER"
    assert [row["action"] for row in rows].count("REVOKE_ROLE") == 0


@pytest.mark.parametrize("workload", ["query", "proxy", "task", "maintenance"])
async def test_other_workloads_cannot_touch_users(store, workload):
    await store.create("alice", ["analyst"], "analyst")
    statements = [
        "SELECT user_name FROM lakespace_meta.lakespace_users",
        "SELECT role_name FROM lakespace_meta.lakespace_user_roles",
    ]
    if workload != "proxy":  # the proxy signs users in (0067), tested below
        statements.append("SELECT * FROM lakespace_meta.user_sign_in_credential('alice')")
    for statement in statements:
        with pytest.raises(MetadataPermissionDenied):
            async with store.workload(workload, SIGN_IN_ACTOR) as conn:
                await conn.execute(statement)


async def test_the_migration_reverts_in_maintenance_and_reapplies(environment, tmp_path):  # noqa: F811
    # A copy of the migrations up to 0065, so 0065 is the latest applied.
    (tmp_path / "rollback").mkdir()
    for path in sorted(MIGRATION_DIRECTORY.glob("*.sql"))[:65]:
        (tmp_path / path.name).write_bytes(path.read_bytes())
    for path in (MIGRATION_DIRECTORY / "rollback").glob("*.sql"):
        (tmp_path / "rollback" / path.name).write_bytes(path.read_bytes())
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=tmp_path)
    epoch = str(uuid4())
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=false", (epoch,))
    # At 0065 the store keeps the names it had before 0130 renamed them.
    async with environment.actor_transaction("lakespace_meta_web", ADMIN) as connection:
        await connection.execute(
            f"INSERT INTO lakespace_meta.{EARLIER}users "
            "(user_name,password_hash,must_change_password,default_role) "
            "VALUES ('alice',NULL,true,'analyst')")
        await connection.execute(
            f"INSERT INTO lakespace_meta.{EARLIER}user_roles (user_name,role_name) "
            "VALUES ('alice','analyst')")

    async def inspect(sql):
        cursor = await environment.admin.execute(sql)
        return await cursor.fetchall()

    with pytest.raises(MetadataSchemaMismatch):
        await revert(migrator, version=65, directory=tmp_path)  # not in maintenance
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    with pytest.raises(SchemaManifestError):
        await revert(migrator, version=64, directory=tmp_path)  # no reversal shipped
    (tmp_path / "rollback" / "0064_viz_assets.sql").write_text("SELECT 1;\n")
    with pytest.raises(MetadataSchemaMismatch):
        await revert(migrator, version=64, directory=tmp_path)  # not the latest applied
    (tmp_path / "rollback" / "0064_viz_assets.sql").unlink()
    result = await revert(migrator, version=65, directory=tmp_path)
    assert result.schema_version == 64
    assert await inspect(
        f"SELECT to_regclass('lakespace_meta.{EARLIER}users') AS users, "
        "to_regprocedure('lakespace_meta.user_sign_in_credential(text)') AS sign_in, "
        "(SELECT schema_version FROM lakespace_meta.deployment_state) AS version, "
        "(SELECT max(version) FROM lakespace_meta.schema_migrations) AS ledger") == [
        {"users": None, "sign_in": None, "version": 64, "ledger": 64}]
    # The audit history of the reverted store stays.
    assert await inspect(
        "SELECT count(*) AS n FROM lakespace_meta.audit_log WHERE "
        "action='CREATE_USER'") == [{"n": 1}]
    assert (await migrate(migrator, app_version="d" * 40, directory=tmp_path)).applied_versions == (
        65,)
    assert await inspect(f"SELECT count(*) AS n FROM lakespace_meta.{EARLIER}users") == [{"n": 0}]


@asynccontextmanager
async def _proxy_login(store):
    database = MetadataDatabase(store.environment.role_config("lakespace_meta_proxy"))
    await database.open(schema_version=VERSION, metadata_epoch=store.epoch)
    try:
        yield database
    finally:
        await database.close()


async def test_the_proxy_login_signs_in_with_the_same_lockout_and_audit(store):
    await store.create("alice", ["analyst"], "analyst", must_change_password=False)
    async with _proxy_login(store) as proxy:
        sign_in = LakeSpaceSignIn(proxy)
        assert (await sign_in.authenticate("alice", PASSWORD)).roles == frozenset({"analyst"})
        for _ in range(10):
            with pytest.raises(SignInRefused):
                await sign_in.authenticate("alice", "wrong password")
        with pytest.raises(SignInRefused):
            await sign_in.authenticate("alice", PASSWORD)
    rows = await store.inspect(
        "SELECT error_message, writer_role, user_name FROM lakespace_meta.audit_log "
        "WHERE event_type='authentication' ORDER BY log_id")
    assert [row["error_message"] for row in rows] == (
        [None] + ["refused"] * 9 + ["locked", "refused"])
    assert {(row["writer_role"], row["user_name"]) for row in rows} == {
        ("lakespace_meta_proxy", "lakespace-sign-in")}
    bookkeeping = await store.inspect(
        "SELECT DISTINCT writer_role FROM lakespace_meta.audit_log "
        "WHERE event_type='metadata' AND action='SIGN_IN_STATE'")
    assert bookkeeping == [{"writer_role": "lakespace_meta_proxy"}]
    async with store.transaction(ADMIN) as (users, _):
        state = await users.user("alice")
    assert state["locked"] and state["failed_sign_ins"] == 10


async def test_the_proxy_login_cannot_read_users_or_act_for_one(store):
    await store.create("alice", ["analyst"], "analyst", must_change_password=False)
    alice = person("alice")
    for actor, statement in (
        (SIGN_IN_ACTOR, "SELECT user_name FROM lakespace_meta.lakespace_users"),
        (SIGN_IN_ACTOR, "SELECT role_name FROM lakespace_meta.lakespace_user_roles"),
        (SIGN_IN_ACTOR, "UPDATE lakespace_meta.lakespace_users SET must_change_password=false"),
        # No self path: the proxy cannot confirm or change a user's own password.
        (alice, "SELECT * FROM lakespace_meta.user_sign_in_credential('alice')"),
        (alice, "SELECT lakespace_meta.user_sign_in_recorded('alice',1,true,NULL)"),
        (ADMIN, "SELECT * FROM lakespace_meta.user_sign_in_credential('alice')"),
    ):
        with pytest.raises(MetadataPermissionDenied):
            async with store.workload("proxy", actor) as conn:
                await conn.execute(statement)


async def test_0067_reverts_to_sign_in_on_the_web_login_only(store, tmp_path):
    deployment = store.environment
    migrator = deployment.role_config("lakespace_meta_migrator")
    credential = "SELECT * FROM lakespace_meta.user_sign_in_credential('alice')"
    await store.create("alice", ["analyst"], "analyst")
    await deployment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    # Later migrations revert first, so 0067 becomes the latest applied.
    for version in range(VERSION, 67, -1):
        assert (await revert(migrator, version=version)).schema_version == version - 1
    assert (await revert(migrator, version=67)).schema_version == 66
    # Schema 66 knows the sign-in service by its earlier name.
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        async with deployment.actor_transaction(
            "lakespace_meta_proxy", EARLIER_SIGN_IN_ACTOR,
        ) as conn:
            await conn.execute(credential)
    async with deployment.actor_transaction("lakespace_meta_web", EARLIER_SIGN_IN_ACTOR) as conn:
        assert len(await (await conn.execute(credential)).fetchall()) == 1
    # Up to 0068, which starts the role table again; alice's role is created
    # (audited) before 0069 requires it.
    (tmp_path / "rollback").mkdir()
    migrations = sorted(MIGRATION_DIRECTORY.glob("*.sql"))
    for path in migrations[:68]:
        (tmp_path / path.name).write_bytes(path.read_bytes())
    assert (await migrate(migrator, app_version="d" * 40, directory=tmp_path)
            ).applied_versions == (67, 68)
    await deployment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    async with deployment.actor_transaction("lakespace_meta_web", ADMIN) as conn:
        await conn.execute("SELECT lakespace_meta.create_role('analyst',NULL)")
    await deployment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    assert (await migrate(migrator, app_version="d" * 40)).applied_versions == tuple(
        range(69, VERSION + 1))
    async with deployment.actor_transaction("lakespace_meta_proxy", SIGN_IN_ACTOR) as conn:
        assert len(await (await conn.execute(credential)).fetchall()) == 1


DIRECTORY = (
    "SELECT user_name FROM lakespace_meta.directory_users()",
    "SELECT role_name,member_count FROM lakespace_meta.directory_roles()",
    "SELECT role_name FROM lakespace_meta.directory_user_roles('bob')",
)


async def test_a_signed_in_person_can_look_up_names_to_share_with(store):
    """0126: names only, for anyone signed in; the tables stay closed to them."""
    await store.create("alice", ["analyst"], "analyst")
    await store.create("bob", ["analyst", "reader"], "reader")
    alice = person("alice")
    async with store.transaction(alice) as (_, connection):
        users = await (await connection.execute(DIRECTORY[0])).fetchall()
        roles = await (await connection.execute(DIRECTORY[1])).fetchall()
        bobs = await (await connection.execute(DIRECTORY[2])).fetchall()
        # Directly, alice still sees only her own row.
        own = await (await connection.execute(
            "SELECT user_name FROM lakespace_meta.lakespace_users")).fetchall()
    assert {row["user_name"] for row in users} == {"alice", "bob"}
    counts = {row["role_name"]: row["member_count"] for row in roles}
    assert counts["analyst"] == 2 and counts["reader"] == 1 and counts["public"] == 0
    assert [row["role_name"] for row in bobs] == ["analyst", "reader"]
    assert own == [{"user_name": "alice"}]
    # Nothing but names comes back.
    columns = await store.inspect(
        "SELECT p.proname, pg_get_function_result(p.oid) AS result FROM pg_proc p "
        "JOIN pg_namespace n ON n.oid=p.pronamespace "
        "WHERE n.nspname='lakespace_meta' AND p.proname LIKE 'directory\\_%%' ORDER BY 1")
    assert columns == [
        {"proname": "directory_roles", "result": "TABLE(role_name text, member_count bigint)"},
        {"proname": "directory_user_roles", "result": "TABLE(role_name text)"},
        {"proname": "directory_users", "result": "TABLE(user_name text)"},
    ]


@pytest.mark.parametrize("workload", ["query", "proxy", "task", "maintenance"])
async def test_other_workloads_and_service_actors_cannot_read_the_directory(store, workload):
    await store.create("bob", ["analyst"], "analyst")
    for statement in DIRECTORY:
        with pytest.raises(MetadataPermissionDenied):
            async with store.workload(workload, person("alice")) as conn:
                await conn.execute(statement)
        # A service actor on the web login is not a signed-in person.
        with pytest.raises(MetadataPermissionDenied):
            async with store.transaction(SIGN_IN_ACTOR) as (_, conn):
                await conn.execute(statement)


async def test_0126_reverts_and_reapplies(store):
    deployment = store.environment
    migrator = deployment.role_config("lakespace_meta_migrator")
    await deployment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    for version in range(VERSION, 126, -1):
        assert (await revert(migrator, version=version)).schema_version == version - 1
    assert (await revert(migrator, version=126)).schema_version == 125
    assert await store.inspect(
        "SELECT to_regprocedure('lakespace_meta.directory_users()') AS users, "
        "to_regprocedure('lakespace_meta.directory_roles()') AS roles, "
        "to_regprocedure('lakespace_meta.directory_user_roles(text)') AS user_roles") == [
        {"users": None, "roles": None, "user_roles": None}]
    assert (await migrate(migrator, app_version="d" * 40)).applied_versions == tuple(
        range(126, VERSION + 1))
    assert await store.inspect(
        "SELECT to_regprocedure('lakespace_meta.directory_users()') IS NOT NULL AS back") == [
        {"back": True}]
