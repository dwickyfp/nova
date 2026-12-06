"""Redis state written under ``nova:`` keeps working after the R5c rename.

Sessions, worksheet state, data tokens, delegated and job sessions move to the
``lakespace:`` key on first read, keeping value and TTL, so nobody signs in
again. Notebook runtime keys move by the startup sweep. Rebrand R5d removes
both paths and these tests.
"""

from __future__ import annotations

import asyncio
import logging

import pytest
from fakeredis.aioredis import FakeRedis

from app.core import legacy_redis_keys
from app.core.redis import SESSION_PREFIX, WORKSHEET_SESSION_PREFIX, session_store
from app.core.security import encrypt_password
from app.modules.access_control import data_tokens
from app.modules.migration import jobs as migration_jobs
from app.modules.ml_engine import jobs as ml_jobs
from app.modules.notebooks.runtime import state
from app.modules.notebooks.runtime.key_sweep import SWEEP_DONE, SWEEP_LOCK, sweep_legacy_keys
from app.modules.task_orchestration.credentials import SessionCredentialProvider
from app.proxy.protocol import scramble_native_password

OLD = "nova:"  # rebrand-r5c: keep


@pytest.fixture
async def redis(monkeypatch):
    fake = FakeRedis(decode_responses=True)
    monkeypatch.setattr(session_store, "_redis", fake)
    try:
        yield fake
    finally:
        await fake.aclose()


def _old(key: str) -> str:
    return OLD + key.removeprefix("lakespace:")


async def _age(redis, *keys: str) -> None:
    """Make keys look as if an old-version process had written them."""
    for key in keys:
        await redis.rename(key, _old(key))


async def _signed_in(redis) -> str:
    session_id = await session_store.create(
        "alice", encrypt_password("pw"), ["analyst", "finance"],
        default_role="analyst", active_role="analyst",
    )
    await _age(redis, SESSION_PREFIX + session_id)
    await redis.expire(_old(SESSION_PREFIX + session_id), 1234)
    return session_id


def test_only_lakespace_keys_have_an_old_name():
    assert legacy_redis_keys.legacy_key("lakespace:session:1") == OLD + "session:1"
    assert legacy_redis_keys.legacy_key("other:session:1") is None
    assert SESSION_PREFIX == "lakespace:session:"


async def test_a_session_from_before_the_upgrade_stays_signed_in_and_keeps_its_ttl(redis):
    session_id = await _signed_in(redis)

    session = await session_store.get(session_id)

    assert session is not None and session["username"] == "alice"
    assert await redis.exists(SESSION_PREFIX + session_id)
    assert not await redis.exists(_old(SESSION_PREFIX + session_id))
    assert 0 < await redis.ttl(SESSION_PREFIX + session_id) <= 1234


async def test_a_new_key_is_never_overwritten_by_the_old_one(redis):
    await redis.hset(_old(SESSION_PREFIX + "s"), mapping={"username": "old"})
    await redis.hset(SESSION_PREFIX + "s", mapping={"username": "new"})

    assert not await legacy_redis_keys.adopt(redis, SESSION_PREFIX + "s")
    assert await redis.hget(SESSION_PREFIX + "s", "username") == "new"


async def test_refresh_role_switch_and_logout_reach_an_old_session(redis):
    session_id = await _signed_in(redis)
    await session_store.refresh(session_id)
    assert await redis.ttl(SESSION_PREFIX + session_id) > 1234

    session_id = await _signed_in(redis)
    assert await session_store.set_active_role(session_id, "finance") == 2

    session_id = await _signed_in(redis)
    await redis.hset(_old(WORKSHEET_SESSION_PREFIX + session_id), "f1", "x")
    await session_store.delete(session_id)
    assert not await redis.keys(f"*{session_id}*")


async def test_worksheet_state_written_before_the_upgrade_is_kept(redis):
    key = WORKSHEET_SESSION_PREFIX + "s"
    await redis.hset(_old(key), mapping={"f1": "one", "f2": "two"})

    assert await session_store.get_worksheet_state("s", "f1") == "one"
    await redis.rename(key, _old(key))
    await session_store.set_worksheet_state("s", "f3", "three")

    assert await redis.hgetall(key) == {"f1": "one", "f2": "two", "f3": "three"}


async def test_a_data_token_minted_before_the_upgrade_still_logs_in(redis):
    session_id = await session_store.create(
        "alice", encrypt_password("pw"), ["analyst"],
        default_role="analyst", active_role="analyst",
    )
    session = await data_tokens.resolve_session(session_id)
    issued = await data_tokens.mint(
        session, purpose=data_tokens.TASK, ttl=1800, max_per_principal=4, subject="run-1",
    )
    await _age(redis, *await redis.keys("lakespace:task:*"), SESSION_PREFIX + session_id)
    await redis.hset(_old(data_tokens.TASK.subject_key_prefix + "run-1"), "status", "READY")

    scramble = b"s" * 20
    binding = await data_tokens.match(
        "alice", scramble, scramble_native_password(issued.token, scramble),
        purpose=data_tokens.TASK,
    )
    assert binding is not None
    assert (await data_tokens.verify_binding(binding)).username == "alice"
    reused = await data_tokens.mint(
        session, purpose=data_tokens.TASK, ttl=1800, max_per_principal=4, subject="run-1",
    )
    assert reused.token == issued.token

    await data_tokens.revoke_subject(data_tokens.TASK, "run-1")
    assert not await redis.keys("*task:token:*")


async def test_a_delegated_session_from_before_the_upgrade_resolves_and_ends(redis):
    session_id = await data_tokens.create_delegated_session("alice", "analyst", 600)
    key = data_tokens.DELEGATED_PREFIX + session_id.removeprefix(data_tokens.DELEGATED)
    await _age(redis, key)

    assert (await data_tokens.resolve_session(session_id)).username == "alice"
    await data_tokens.end_delegated_session(session_id)
    assert not await redis.exists(key, _old(key))


@pytest.mark.parametrize("jobs", [ml_jobs, migration_jobs])
async def test_a_queued_job_keeps_its_owner_session(redis, jobs):
    key = f"{jobs._SESSION_KEY_PREFIX}job-1"
    await redis.set(_old(key), "session-1", ex=900)

    assert await jobs.job_session_id(redis, "job-1") == "session-1"
    assert 0 < await redis.ttl(key) <= 900
    await jobs.clear_job_session(redis, "job-1")
    assert not await redis.exists(key, _old(key))


async def test_a_task_owner_signed_in_before_the_upgrade_is_found(redis):
    await _signed_in(redis)
    assert await SessionCredentialProvider(redis).password_for("alice") == "pw"


async def _old_runtime(redis) -> None:
    await redis.hset(_old(state.rt_key("rt-1")), mapping={"status": "READY"})
    await redis.expire(_old(state.rt_key("rt-1")), 3600)
    await redis.sadd(_old(state.RUNTIMES), "rt-1")
    await redis.set(_old(state.lease_key("rt-1")), "worker-1", px=60_000)


async def test_the_notebook_sweep_moves_every_runtime_key_and_keeps_ttls(redis):
    await _old_runtime(redis)

    result = await sweep_legacy_keys(redis, batch=1)

    assert (result.moved, result.skipped) == (3, 0)
    assert not await redis.keys(OLD + "*")
    assert await redis.smembers(state.RUNTIMES) == {"rt-1"}
    assert await redis.hget(state.rt_key("rt-1"), "status") == "READY"
    assert 3000 < await redis.ttl(state.rt_key("rt-1")) <= 3600
    assert 50_000 < await redis.pttl(state.lease_key("rt-1")) <= 60_000
    assert await redis.ttl(state.RUNTIMES) == -1


async def test_the_notebook_sweep_is_idempotent(redis):
    await _old_runtime(redis)
    await sweep_legacy_keys(redis)
    before = {key: await redis.type(key) for key in await redis.keys("*")}

    again = await sweep_legacy_keys(redis)

    assert (again.moved, again.skipped) == (0, 0)
    assert {key: await redis.type(key) for key in await redis.keys("*")} == before


async def test_the_notebook_sweep_keeps_an_existing_target_and_logs_no_value(redis, caplog):
    await redis.set(_old(state.lease_key("rt-1")), "old-secret-owner")
    await redis.set(state.lease_key("rt-1"), "new-owner")

    with caplog.at_level(logging.WARNING):
        result = await sweep_legacy_keys(redis)

    assert (result.moved, result.skipped) == (0, 1)
    assert await redis.get(state.lease_key("rt-1")) == "new-owner"
    assert _old(state.lease_key("rt-1")) in caplog.text
    assert "old-secret-owner" not in caplog.text and "new-owner" not in caplog.text


async def test_web_and_worker_wait_for_one_sweep(redis, monkeypatch):
    await _old_runtime(redis)
    scans = 0
    original_scan = redis.scan_iter

    async def scan_under_lock(**kwargs):
        nonlocal scans
        scans += 1
        assert await redis.exists(SWEEP_LOCK)
        await asyncio.sleep(0.02)
        async for key in original_scan(**kwargs):
            yield key

    monkeypatch.setattr(redis, "scan_iter", scan_under_lock)
    results = await asyncio.gather(sweep_legacy_keys(redis), sweep_legacy_keys(redis))
    assert sorted(result.moved for result in results) == [0, 3]
    assert scans == 1
    assert await redis.exists(SWEEP_DONE)
    assert not await redis.exists(SWEEP_LOCK)
