"""The StarRocks user import on PG17 (W5 R5): users arrive with their roles and
default role, no password and a forced change, as an accountadmin actor; a
rerun writes nothing; a stored user, accountadmin holders included, is never
changed; verify reads the store back; the imported user cannot sign in until
a password is set; and every creation is audited without a hash."""

from __future__ import annotations

import json
from contextlib import asynccontextmanager

import pytest

from app.modules.auth import starrocks_import as imp
from app.modules.auth.user_store import LakeSpaceSignIn, LakeSpaceUserRepository, SignInRefused
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_nova_users import ADMIN, PASSWORD, store  # noqa: F401

pytestmark = pytest.mark.metadata_pg


def transactions(fixture, read_only=False):
    @asynccontextmanager
    async def transaction(actor):
        async with fixture.web.transaction(actor, read_only=read_only) as connection:
            yield LakeSpaceUserRepository(connection, actor)

    return transaction


def user(name, roles, defaults=()):
    return {"user": name, "host": "%", "roles": list(roles), "default_roles": list(defaults)}


async def test_the_import_creates_users_once_without_a_password(store):  # noqa: F811
    # The administrator who runs it, and a holder who already signs in.
    await store.create("nova_admin", ["ACCOUNTADMIN"], "ACCOUNTADMIN")
    await store.create("boss", ["ACCOUNTADMIN"], "ACCOUNTADMIN")
    await imp.check_actor(transactions(store), ADMIN)

    planned = imp.plan(
        [
            user("root", ["root"]),
            user("ana", ["Analyst", "public", "db_admin"], ["ANALYST"]),
            user("chief", ["ACCOUNTADMIN"]),
            # In the store with a password and accountadmin; the export would
            # demote them. They are reported, never changed.
            user("boss", ["analyst"], ["analyst"]),
            user("multi", ["a", "b"], ["a", "b"]),
        ],
        {},
    )
    rows = await imp.apply(planned, transactions(store), ADMIN)
    result, ok = imp.report("apply", rows)
    assert not ok, result
    assert {r["user"]: r["status"] for r in rows} == {
        "root": "skipped", "ana": "created", "chief": "created", "boss": "mismatch",
        "multi": "held",
    }

    stored = await store.inspect(
        "SELECT user_name, password_hash IS NULL AS no_hash, must_change_password, locked, "
        "default_role FROM lakespace_meta.nova_users WHERE user_name IN ('ana','chief','boss') "
        "ORDER BY user_name"
    )
    assert stored == [
        {"user_name": "ana", "no_hash": True, "must_change_password": True, "locked": False,
         "default_role": "analyst"},
        {"user_name": "boss", "no_hash": False, "must_change_password": True,
         "locked": False, "default_role": "accountadmin"},
        {"user_name": "chief", "no_hash": True, "must_change_password": True,
         "locked": False, "default_role": "accountadmin"},
    ]
    roles = await store.inspect(
        "SELECT user_name, role_name FROM lakespace_meta.nova_user_roles "
        "WHERE user_name IN ('ana','boss') ORDER BY 1, 2"
    )
    assert [(r["user_name"], r["role_name"]) for r in roles] == [
        ("ana", "analyst"), ("ana", "public"), ("boss", "accountadmin"),
    ]

    # Without a password the imported user cannot sign in.
    with pytest.raises(SignInRefused):
        await LakeSpaceSignIn(store.web).authenticate("ana", PASSWORD)

    # A rerun creates nothing.
    again = await imp.apply(planned, transactions(store), ADMIN)
    assert {r["user"]: r["status"] for r in again if r["status"] != "held"} == {
        "root": "skipped", "ana": "present", "chief": "present", "boss": "mismatch",
    }
    created = await store.inspect(
        "SELECT object_name, user_name, active_role FROM lakespace_meta.audit_log "
        "WHERE object_type='nova_user' AND action='CREATE_USER' "
        "AND object_name IN ('ana','chief') ORDER BY object_name"
    )
    assert [(r["object_name"], r["user_name"], r["active_role"]) for r in created] == [
        ("ana", "nova_admin", "ACCOUNTADMIN"), ("chief", "nova_admin", "ACCOUNTADMIN"),
    ]
    text = json.dumps(await store.inspect("SELECT * FROM lakespace_meta.audit_log"), default=str)
    assert "$argon2" not in text and PASSWORD not in text

    # Verify reads the store back, read-only.
    ready = [p for p in planned if p.user in ("root", "ana", "chief")]
    rows = await imp.verify(ready, transactions(store, read_only=True), ADMIN)
    verified, ok = imp.report("verify", rows)
    assert ok and verified["result"] == "VERIFIED", verified
    assert verified["accountadmin_holders"] == ["chief"]


async def test_only_a_stored_accountadmin_may_run_it(store):  # noqa: F811
    with pytest.raises(imp.ImportRefused):
        await imp.check_actor(transactions(store), ADMIN)
    await store.create("nova_admin", ["analyst"], "analyst")
    with pytest.raises(imp.ImportRefused):
        await imp.check_actor(transactions(store), ADMIN)


async def test_a_role_the_policy_store_lacks_holds_the_user(store):  # noqa: F811
    # 0069: a user is granted only roles the policy store has, and the
    # import never creates one.
    await store.create("nova_admin", ["ACCOUNTADMIN"], "ACCOUNTADMIN")
    planned = imp.plan([user("ghosted", ["analyst", "ghost"], ["analyst"])], {})
    rows = await imp.apply(planned, transactions(store), ADMIN)
    assert [(r["status"], [f["code"] for f in r["findings"]]) for r in rows] == [
        ("held", ["role_not_in_store"]),
    ]
    assert await store.inspect(
        "SELECT user_name FROM lakespace_meta.nova_users WHERE user_name='ghosted' "
        "UNION ALL SELECT role_name FROM lakespace_meta.nova_roles WHERE role_name='ghost'"
    ) == []
