"""A REVOKE ROLE run in SQL fences open web sessions, on PG17 (0137).

``change_role_grant`` records, in the revoke's own transaction, the users a
revoke took a role from: the user for ``REVOKE ROLE r FROM USER u``; every
holder of p or of a role that inherits p at any depth for ``REVOKE ROLE r
FROM ROLE p``. A grant, a revoke that changed nothing and a refused revoke
record nothing, and the event rolls back with its transaction. Only the
outbox login reads and leases events, under forced RLS; no login inserts or
deletes them; claims are fenced by lease token and a receipt is immutable.
The outbox worker's consumer then fences the users' sessions, which re-read
the store as the user. The migration reverses.
"""

from __future__ import annotations

import asyncio
from uuid import uuid4

import psycopg
import pytest
from fakeredis.aioredis import FakeRedis

from app.core.metadata_db import MetadataConflict
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_runtime import install_metadata_db, uninstall_metadata_db
from app.core.redis import session_store
from app.modules.access_control.security_context import SecurityContext
from app.modules.auth import session_role_fences as fences
from app.modules.auth import session_roles
from tests.integration.test_metadata_admin_roles_any_case import _directory
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import (  # noqa: F401
    ADMIN,
    store,
)
from tests.integration.test_metadata_policy_sql_role_grants import (
    CHANGE,
    ENGINE,
    change,
    refused,
    user,
)

pytestmark = pytest.mark.metadata_pg

MIGRATION = 137
OUTBOX = SecurityContext("lakespace-outbox", "LAKESPACE_WORKER", principal_type="SERVICE")
TABLE = "lakespace_meta.lakespace_session_role_fences"


async def events(store):  # noqa: F811
    return await store.inspect(
        f"SELECT user_names, cause, role_name, grantee, store_revision, applied_at FROM {TABLE} "
        "ORDER BY created_at, id")


async def _hierarchy(store):  # noqa: F811
    """lead inherits senior inherits analyst; ana holds lead, bo senior, cy reader."""
    for role in ("analyst", "senior", "lead", "reader", "viewer"):
        await store.create(role)
    await change(store, True, "analyst", "role", "senior")
    await change(store, True, "senior", "role", "lead")
    await user(store, "ana", ["lead", "viewer"], "lead")
    await user(store, "bo", ["senior"], "senior")
    await user(store, "cy", ["reader", "analyst"], "reader")


async def test_a_revoke_from_a_user_records_that_user(store):  # noqa: F811
    await _hierarchy(store)
    assert await change(store, True, "analyst", "user", "ana") == "granted"
    assert await events(store) == []  # a grant needs no fence
    assert await change(store, False, "analyst", "user", "ana") == "revoked"
    [event] = await events(store)
    assert (event["user_names"], event["cause"], event["role_name"], event["grantee"],
            event["applied_at"]) == (["ana"], "REVOKE_ROLE_FROM_USER", "analyst", "ana", None)
    assert event["store_revision"] == await store.revision()
    # Nothing changed, or refused: nothing recorded.
    assert await change(store, False, "analyst", "user", "ana") == "not_granted"
    await refused(store, "2BP01", CHANGE, (False, "lead", "user", "ana"))
    await refused(store, "42704", CHANGE, (False, "ghost", "user", "ana"))
    assert len(await events(store)) == 1


async def test_a_revoke_from_a_role_records_everyone_who_reached_it(store):  # noqa: F811
    await _hierarchy(store)
    # senior loses analyst: bo holds senior, ana holds lead which inherits it.
    assert await change(store, False, "analyst", "role", "senior") == "revoked"
    [event] = await events(store)
    assert (event["user_names"], event["cause"], event["role_name"], event["grantee"]) == (
        ["ana", "bo"], "REVOKE_ROLE_FROM_ROLE", "analyst", "senior")
    assert await change(store, False, "analyst", "role", "senior") == "not_granted"
    # A role nobody holds: the revoke records no event.
    await store.create("orphan")
    await change(store, True, "viewer", "role", "orphan")
    await change(store, False, "viewer", "role", "orphan")
    assert len(await events(store)) == 1


async def test_the_event_rolls_back_with_the_revoke(store):  # noqa: F811
    await _hierarchy(store)
    start = await store.revision()

    class Abort(Exception):
        pass

    with pytest.raises(Abort):
        async with store.environment.actor_transaction(ENGINE, ADMIN) as connection:
            cursor = await connection.execute(CHANGE, (False, "viewer", "user", "ana"))
            assert (await cursor.fetchone())["outcome"] == "revoked"
            raise Abort
    assert await events(store) == []
    assert await store.revision() == start
    rows = await store.inspect(
        "SELECT 1 FROM lakespace_meta.lakespace_user_roles WHERE user_name='ana' "
        "AND role_name='viewer'")
    assert len(rows) == 1


async def test_only_the_outbox_login_reads_and_leases_events(store):  # noqa: F811
    await _hierarchy(store)
    await change(store, False, "viewer", "user", "ana")
    for login in ("lakespace_meta_web", ENGINE, "lakespace_meta_query",
                  "lakespace_meta_maintenance", "lakespace_meta_proxy"):
        await refused(store, "42501", f"SELECT * FROM {TABLE}", login=login)
    for sql in (f"INSERT INTO {TABLE} (user_names,cause,role_name,grantee,store_revision) "
                "VALUES ('{x}','REVOKE_ROLE_FROM_USER','r','x',1)",
                f"DELETE FROM {TABLE}",
                f"UPDATE {TABLE} SET user_names='{{eve}}'"):
        await refused(store, "42501", sql, actor=OUTBOX, login="lakespace_meta_outbox")
        await refused(store, "42501", sql, login=ENGINE)
    # The outbox login as a USER actor sees nothing (job_worker('outbox')).
    async with store.environment.actor_transaction("lakespace_meta_outbox", ADMIN) as connection:
        cursor = await connection.execute(f"SELECT count(*) AS n FROM {TABLE}")
        assert (await cursor.fetchone())["n"] == 0
    async with store.environment.actor_transaction("lakespace_meta_outbox", OUTBOX) as connection:
        cursor = await connection.execute(f"SELECT user_names FROM {TABLE}")
        assert [r["user_names"] for r in await cursor.fetchall()] == [["ana"]]
    grants = await store.inspect(
        "SELECT grantee, privilege_type FROM information_schema.role_table_grants "
        "WHERE table_schema='lakespace_meta' AND table_name='lakespace_session_role_fences' "
        "AND grantee LIKE 'lakespace_meta_%%' AND grantee<>'lakespace_meta_owner'")
    assert {(g["grantee"], g["privilege_type"]) for g in grants} == {
        ("lakespace_meta_outbox", "SELECT")}


async def test_claims_are_fenced_and_a_receipt_is_final(store):  # noqa: F811
    await _hierarchy(store)
    await change(store, False, "viewer", "user", "ana")
    outbox = await store.database("outbox")

    async def repo_call(method, *args, **kwargs):
        async with outbox.transaction(OUTBOX) as connection:
            return await getattr(fences.SessionRoleFenceRepository(connection), method)(
                *args, **kwargs)

    first, second = uuid4(), uuid4()
    claims = await asyncio.gather(repo_call("claim", first), repo_call("claim", second))
    [claimed] = [row for rows in claims for row in rows]  # claimed once
    assert claimed["attempt"] == 1 and claimed["lease_token"] == 1
    # A live lease is not claimed again.
    assert await repo_call("claim", uuid4()) == []
    # The lease lapses; a newer claim fences the first holder out.
    await store.environment.admin.execute(
        f"UPDATE {TABLE} SET lease_expires_at=clock_timestamp()-interval '1 second'")
    [newer] = await repo_call("claim", second)
    assert newer["lease_token"] == 2 and newer["attempt"] == 2
    with pytest.raises(MetadataConflict):
        await repo_call("applied", claimed)
    with pytest.raises(MetadataConflict):
        await repo_call("defer", claimed, delay_seconds=1)
    await repo_call("applied", newer)
    [event] = await events(store)
    assert event["applied_at"] is not None
    assert await repo_call("claim", uuid4()) == []
    with pytest.raises(MetadataConflict):
        await repo_call("applied", newer)
    # The table itself refuses any change to a receipt.
    with pytest.raises(psycopg.Error) as caught:
        async with store.environment.actor_transaction(
                "lakespace_meta_outbox", OUTBOX) as connection:
            await connection.execute(f"UPDATE {TABLE} SET applied_at=NULL, "
                                     "applied_lease_token=NULL")
    assert caught.value.sqlstate == "23514"


async def test_a_deferred_event_waits_then_applies(store):  # noqa: F811
    await _hierarchy(store)
    await change(store, False, "viewer", "user", "ana")
    outbox = await store.database("outbox")
    async with outbox.transaction(OUTBOX) as connection:
        [row] = await fences.SessionRoleFenceRepository(connection).claim(uuid4())
    async with outbox.transaction(OUTBOX) as connection:
        await fences.SessionRoleFenceRepository(connection).defer(row, delay_seconds=1)
    async with outbox.transaction(OUTBOX) as connection:
        assert await fences.SessionRoleFenceRepository(connection).claim(uuid4()) == []
    await asyncio.sleep(1.1)
    async with outbox.transaction(OUTBOX) as connection:
        [again] = await fences.SessionRoleFenceRepository(connection).claim(uuid4())
    assert again["id"] == row["id"] and again["attempt"] == 2


async def test_the_outbox_worker_fences_the_sessions_of_a_sql_revoke(store, monkeypatch):  # noqa: F811
    await _hierarchy(store)
    web, outbox = await store.database("web"), await store.database("outbox")
    monkeypatch.setattr(session_roles, "metadata_db", lambda: web)
    async with FakeRedis(decode_responses=True) as redis:
        monkeypatch.setattr(session_store, "_redis", redis)

        async def signed_in(name, roles, default, active):
            epoch = await session_store.role_epoch(name)
            return await session_store.create(name, "", sorted(roles), default_role=default,
                                              active_role=active, role_epoch=epoch)

        on_viewer = await signed_in("ana", ("lead", "viewer"), "lead", "viewer")
        on_lead = await signed_in("ana", ("lead", "viewer"), "lead", "lead")
        cy = await signed_in("cy", ("analyst", "reader"), "reader", "analyst")
        # The SQL revoke on the gateway's login: the web session cannot see it.
        assert await change(store, False, "viewer", "user", "ana") == "revoked"
        assert (await session_store.get(on_viewer))["active_role"] == "viewer"

        install_metadata_db(outbox)
        try:
            consumer = fences.SessionRoleFences(redis)
            assert await consumer.apply_batch(asyncio.Event()) == 1
            # Delivered once: nothing left to claim.
            assert await consumer.apply_batch(asyncio.Event()) == 0
        finally:
            uninstall_metadata_db(outbox)
        [event] = await events(store)
        assert event["applied_at"] is not None

        # Fail closed until each session re-reads the store as the user.
        for sid in (on_viewer, on_lead):
            state = await session_store.get(sid)
            assert state["roles_confirmed"] is False and state["active_role"] is None
        assert (await session_store.get(cy))["active_role"] == "analyst"
        refreshed = await session_roles.refresh_session(
            on_viewer, await session_store.get(on_viewer))
        assert (refreshed["roles"], refreshed["active_role"], refreshed["roles_confirmed"],
                refreshed["security_context_version"]) == (["lead"], None, True, 2)
        kept = await session_roles.refresh_session(on_lead, await session_store.get(on_lead))
        assert (kept["roles"], kept["active_role"], kept["security_context_version"]) == (
            ["lead"], "lead", 2)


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
            "SELECT to_regclass('lakespace_meta.lakespace_session_role_fences') IS NOT NULL "
            "AS fences, position('lakespace_session_role_fences' IN pg_get_functiondef("
            "'lakespace_meta.change_role_grant(boolean,text,text,text)'::regprocedure)) > 0 "
            "AS records, has_function_privilege('lakespace_meta_engine', "
            "'lakespace_meta.change_role_grant(boolean,text,text,text)', 'EXECUTE') AS engine")
        return await cursor.fetchone()

    assert await state() == {"fences": True, "records": True, "engine": True}
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    assert (await revert(migrator, version=MIGRATION, directory=directory)).schema_version == (
        MIGRATION - 1)
    assert await state() == {"fences": False, "records": False, "engine": True}
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    # The 0136 function still revokes, without an event.
    await environment.admin.execute("SET session_replication_role=replica")
    try:
        await environment.admin.execute(
            "INSERT INTO lakespace_meta.lakespace_roles (role_name,created_by,updated_by) "
            "VALUES ('analyst','t','t'),('reader','t','t')")
        await environment.admin.execute(
            "INSERT INTO lakespace_meta.lakespace_users (user_name,default_role,created_by,"
            "updated_by) VALUES ('ana','reader','t','t')")
        await environment.admin.execute(
            "INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name,granted_by) "
            "VALUES ('ana','reader','t'),('ana','analyst','t')")
    finally:
        await environment.admin.execute("SET session_replication_role=origin")
    async with environment.actor_transaction(ENGINE, ADMIN) as connection:
        cursor = await connection.execute(CHANGE, (False, "analyst", "user", "ana"))
        assert (await cursor.fetchone())["outcome"] == "revoked"
