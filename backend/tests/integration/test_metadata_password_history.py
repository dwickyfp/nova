"""Password history in the user store on PG17 (0134).

A new password may not be one of the user's last three: the current one and
the two before it. The store keeps only those three verifiers, records each
new password in the same transaction, and returns them only through
``user_password_history`` to the user themself or an administrator who may
change that user. Administrative sets and the user's own change both refuse
a repeat with one generic answer; two changes racing on the same history
cannot both pass; no login reads a verifier directly and no audit event
carries one; the revision reverts and reapplies, carrying in each user's
current verifier.
"""

from __future__ import annotations

from contextlib import AsyncExitStack

import pytest
from fakeredis.aioredis import FakeRedis

from app.core import metadata_scope
from app.core.metadata_db import (
    MetadataConflict,
    MetadataIntegrityViolation,
    MetadataPermissionDenied,
)
from app.core.metadata_migrations import migrate, revert
from app.core.redis import session_store
from app.modules.access_control.security_context import SecurityContext
from app.modules.auth import session_roles
from app.modules.auth.passwords import PASSWORD_REUSED, PasswordReused, hash_password
from app.modules.auth.user_store import SIGN_IN_ACTOR, LakeSpaceSignIn
from app.modules.users import lakespace_users
from app.modules.users.lakespace_users import LakeSpaceUserAdmin
from app.modules.users.schemas import UserUpdate
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_lakespace_users import (  # noqa: F401
    ADMIN,
    VERSION,
    person,
    store,
)

pytestmark = pytest.mark.metadata_pg

HISTORY = "lakespace_meta.lakespace_user_password_history"
FIRST, SECOND, THIRD, FOURTH = (f"history passphrase {n}" for n in range(1, 5))
USER_ADMIN = SecurityContext("ua", "user_admin", session_id="login-ua")


async def _stored(store, name):  # noqa: F811
    return await store.inspect(
        f"SELECT password_hash FROM {HISTORY} WHERE user_name=%s ORDER BY sequence", (name,))


async def _set(store, name, password, actor=ADMIN, *, must_change=False):  # noqa: F811
    async with store.transaction(actor) as (users, _):
        row = await users.user(name)
        return await users.set_password(name, password, expected_revision=int(row["revision"]),
                                        must_change_password=must_change)


async def _change_own(store, name, current, new):  # noqa: F811
    async with store.transaction(person(name)) as (users, _):
        return await users.change_own_password(current, new)


async def test_creation_records_the_first_password_and_only_the_last_three_are_kept(store):  # noqa: F811
    await store.create("ana", ["analyst"], "analyst", password=FIRST)
    [first] = await _stored(store, "ana")
    [current] = await store.inspect(
        "SELECT password_hash FROM lakespace_meta.lakespace_users WHERE user_name='ana'")
    assert first["password_hash"] == current["password_hash"]
    for password in (SECOND, THIRD, FOURTH):
        await _set(store, "ana", password)
    stored = await _stored(store, "ana")
    assert len(stored) == 3
    [current] = await store.inspect(
        "SELECT password_hash FROM lakespace_meta.lakespace_users WHERE user_name='ana'")
    assert stored[-1]["password_hash"] == current["password_hash"]
    # FIRST has left the last three: it may be used again.
    await _set(store, "ana", FIRST)


async def test_an_administrator_cannot_set_one_of_the_last_three(store):  # noqa: F811
    await store.create("ana", ["analyst"], "analyst", password=FIRST)
    await _set(store, "ana", SECOND)
    await _set(store, "ana", THIRD)
    refusals = []
    for repeated in (FIRST, SECOND, THIRD):  # the oldest, the middle and the current one
        with pytest.raises(PasswordReused) as refused:
            await _set(store, "ana", repeated)
        refusals.append(str(refused.value))
    # One answer whichever matched.
    assert refusals == [PASSWORD_REUSED] * 3
    assert len(await _stored(store, "ana")) == 3


async def test_the_user_cannot_reuse_their_current_or_recent_passwords(store):  # noqa: F811
    await store.create("ana", ["analyst"], "analyst", password=FIRST)
    with pytest.raises(PasswordReused):
        await _change_own(store, "ana", FIRST, FIRST)
    await _change_own(store, "ana", FIRST, SECOND)
    with pytest.raises(PasswordReused):
        await _change_own(store, "ana", SECOND, FIRST)
    await _change_own(store, "ana", SECOND, THIRD)
    await _change_own(store, "ana", THIRD, FOURTH)
    await _change_own(store, "ana", FOURTH, FIRST)  # three changes later


async def test_the_users_page_refuses_a_repeated_password(store, monkeypatch):  # noqa: F811
    monkeypatch.setattr(lakespace_users, "metadata_db", lambda: store.web)
    monkeypatch.setattr(metadata_scope, "metadata_db", lambda: store.web)
    monkeypatch.setattr(session_roles, "metadata_db", lambda: store.web)
    await store.create("ana", ["analyst"], "analyst", password=FIRST)
    async with FakeRedis(decode_responses=True) as redis:
        monkeypatch.setattr(session_store, "_redis", redis)
        with pytest.raises(PasswordReused):
            await LakeSpaceUserAdmin().update(ADMIN, "ana", UserUpdate(password=FIRST))
        assert await LakeSpaceUserAdmin().update(
            ADMIN, "ana", UserUpdate(password=SECOND)) == ["SET PASSWORD"]


async def test_a_rehash_at_sign_in_records_nothing(store):  # noqa: F811
    await store.create("ana", ["analyst"], "analyst", password=FIRST,
                       must_change_password=False)
    before = await _stored(store, "ana")
    async with store.transaction(SIGN_IN_ACTOR) as (users, _):
        credential = await users.credential("ana")
        outcome = await users.record_sign_in(
            "ana", revision=int(credential["revision"]), succeeded=True,
            rehash=hash_password(FIRST),
        )
    assert outcome == "signed_in"
    assert await _stored(store, "ana") == before
    # The rehashed password still signs in and still counts as a recent one.
    await LakeSpaceSignIn(store.web).authenticate("ana", FIRST)
    with pytest.raises(PasswordReused):
        await _change_own(store, "ana", FIRST, FIRST)


async def test_two_changes_on_the_same_history_cannot_both_pass(store):  # noqa: F811
    await store.create("ana", ["analyst"], "analyst", password=FIRST)
    [row] = await store.inspect("SELECT revision FROM lakespace_meta.lakespace_users "
                                "WHERE user_name='ana'")
    revision = int(row["revision"])
    async with AsyncExitStack() as stack:
        first, _ = await stack.enter_async_context(store.transaction(ADMIN))
        second, _ = await stack.enter_async_context(store.transaction(ADMIN))
        # Both check SECOND against the same history and pass.
        await first._refuse_reused("ana", SECOND, revision)
        await second._refuse_reused("ana", SECOND, revision)
        await first.set_password("ana", SECOND, expected_revision=revision)
        # The second ends first (nothing written), then the first commits.
        await stack.pop_all().aclose()
    async with store.transaction(ADMIN) as (late, _):
        # The second change names the history it checked; that history has moved on.
        with pytest.raises(MetadataConflict):
            await late._change("ana", "password_hash=%s", (hash_password(SECOND),), revision)
    # Interleaved in one transaction: the check passed, another change committed,
    # and the write is a conflict, never a second success.
    async with store.transaction(ADMIN) as (stale, _):
        current = int((await stale.user("ana"))["revision"])
        await stale._refuse_reused("ana", THIRD, current)
        await _set(store, "ana", FOURTH)
        with pytest.raises(MetadataConflict):
            await stale._change("ana", "password_hash=%s", (hash_password(THIRD),), current)
    # The user's own change, racing an administrator's, is a conflict too.
    async with store.transaction(person("ana")) as (own, _):
        credential = await own.credential("ana")
        await _set(store, "ana", THIRD)
        with pytest.raises(MetadataConflict):
            await own._refuse_reused("ana", FIRST, int(credential["revision"]))
    assert len(await _stored(store, "ana")) == 3


async def test_a_verifier_already_in_the_history_is_refused_by_the_store(store):  # noqa: F811
    await store.create("ana", ["analyst"], "analyst", password=FIRST)
    # Writing the stored verifier back, bypassing the application's check.
    [current] = await store.inspect(f"SELECT password_hash FROM {HISTORY} WHERE user_name='ana'")
    await _set(store, "ana", SECOND)
    with pytest.raises(MetadataIntegrityViolation):
        async with store.transaction(ADMIN) as (_, connection):
            await connection.execute(
                "UPDATE lakespace_meta.lakespace_users SET password_hash=%s WHERE user_name='ana'",
                (current["password_hash"],))


async def test_only_the_user_or_an_allowed_administrator_reads_the_history(store):  # noqa: F811
    async with store.transaction(ADMIN) as (_, connection):
        await connection.execute("SELECT lakespace_meta.create_role('user_admin',NULL)")
    await store.create("ana", ["analyst"], "analyst", password=FIRST)
    await store.create("ua", ["user_admin"], "user_admin")
    await store.create("root_admin", ["accountadmin"], "accountadmin")
    query = "SELECT verifiers, revision FROM lakespace_meta.user_password_history(%s)"
    for actor, name in ((person("ana"), "ana"), (ADMIN, "ana"), (USER_ADMIN, "ana"),
                        (ADMIN, "root_admin")):
        async with store.transaction(actor) as (_, connection):
            [row] = await (await connection.execute(query, (name,))).fetchall()
            assert row["verifiers"] and row["revision"] >= 1
    # Another user, a user administrator asking about an accountadmin holder,
    # and the sign-in service are refused.
    for actor, name in ((person("bob"), "ana"), (USER_ADMIN, "root_admin"),
                        (SIGN_IN_ACTOR, "ana")):
        with pytest.raises(MetadataPermissionDenied):
            async with store.transaction(actor) as (_, connection):
                await connection.execute(query, (name,))


@pytest.mark.parametrize("workload", ["web", "proxy", "query", "maintenance"])
async def test_no_login_reads_the_table(store, workload):  # noqa: F811
    await store.create("ana", ["analyst"], "analyst", password=FIRST)
    login = "lakespace_meta_" + workload
    [grants] = await store.inspect(
        "SELECT has_table_privilege(%s,%s,'SELECT') OR has_table_privilege(%s,%s,'INSERT') "
        "OR has_table_privilege(%s,%s,'UPDATE') OR has_table_privilege(%s,%s,'DELETE') AS any",
        (login, HISTORY) * 4)
    assert grants["any"] is False
    with pytest.raises(MetadataPermissionDenied):
        async with store.workload(workload, ADMIN) as connection:
            await connection.execute(f"SELECT * FROM {HISTORY}")
    if workload != "web":
        with pytest.raises(MetadataPermissionDenied):
            async with store.workload(workload, ADMIN) as connection:
                await connection.execute(
                    "SELECT * FROM lakespace_meta.user_password_history('ana')")


async def test_no_audit_event_or_error_carries_a_verifier(store):  # noqa: F811
    await store.create("ana", ["analyst"], "analyst", password=FIRST)
    await _set(store, "ana", SECOND)
    with pytest.raises(PasswordReused) as refused:
        await _set(store, "ana", FIRST)
    assert "argon2" not in str(refused.value) and FIRST not in str(refused.value)
    events = await store.inspect(
        "SELECT metadata_key::text AS key, coalesce(error_message,'') AS error "
        "FROM lakespace_meta.audit_log WHERE object_name='ana'")
    assert events
    text = " ".join(row["key"] + row["error"] for row in events)
    assert "$argon2" not in text and FIRST not in text and SECOND not in text


async def test_the_revision_reverts_and_reapplies(store):  # noqa: F811
    await store.create("ana", ["analyst"], "analyst", password=FIRST)
    await _set(store, "ana", SECOND)
    await store.create("nopass", ["analyst"], "analyst", password=None)
    migrator = store.environment.role_config("lakespace_meta_migrator")
    await store.environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET maintenance=true")
    for version in range(VERSION, 134, -1):
        assert (await revert(migrator, version=version)).schema_version == version - 1
    assert (await revert(migrator, version=134)).schema_version == 133
    assert await store.inspect(f"SELECT to_regclass('{HISTORY}') IS NULL AS gone") == [
        {"gone": True}]
    assert await store.inspect(
        "SELECT to_regprocedure('lakespace_meta.user_password_history(text)') AS f") == [
        {"f": None}]
    assert (await migrate(migrator, app_version="d" * 40)).schema_version == VERSION
    # Reapplied: each user with a password carries in the current verifier only.
    rows = await store.inspect(
        f"SELECT h.user_name, h.password_hash=u.password_hash AS current FROM {HISTORY} h "
        "JOIN lakespace_meta.lakespace_users u USING (user_name) ORDER BY h.user_name")
    assert rows == [{"user_name": "ana", "current": True}]
