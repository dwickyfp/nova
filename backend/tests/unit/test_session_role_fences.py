"""A REVOKE ROLE run in SQL reaches open sessions through the outbox worker.

``change_role_grant`` (metadata 0137) records the users a SQL revoke took a
role from; the outbox worker claims each event, fences those users' role epoch
in the session store and records a receipt. These tests use fakeredis and a
repository double: the fence makes every open session report no active role
until it re-reads the store, redelivery changes nothing, a change already in
flight keeps its mark, a failed fence is deferred with backoff and retried,
and a lost lease neither records a receipt nor defers the newer claim.
The PG17 side is ``tests/integration/test_metadata_session_role_fences.py``.
"""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import fakeredis.aioredis
import pytest
from redis.exceptions import ConnectionError as RedisConnectionError

from app.core.metadata_db import MetadataConflict, MetadataReadOnlyMaintenance
from app.core.redis import ROLE_EPOCH_PREFIX, SessionStore
from app.modules.auth import session_role_fences as fences
from app.worker import outbox


@pytest.fixture
async def redis():
    client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    try:
        yield client
    finally:
        await client.aclose()


def _event(*users, attempt=1):
    return {"id": uuid4(), "user_names": list(users), "lease_holder": uuid4(),
            "lease_token": attempt, "attempt": attempt}


@pytest.fixture
def repository(monkeypatch):
    """The claim returns ``repo.events`` once; receipts and deferrals recorded."""
    repo = SimpleNamespace(events=[], applied=AsyncMock(), defer=AsyncMock(),
                           claims=0, actors=[])

    async def claim(holder, **_):
        repo.claims += 1
        events, repo.events = repo.events, []
        return events

    repo.claim = claim
    state = SimpleNamespace(open=False)

    @asynccontextmanager
    async def transaction(actor):
        assert not state.open  # Redis is never written inside a PG transaction
        state.open = True
        repo.actors.append(actor)
        try:
            yield object(), actor
        finally:
            state.open = False

    monkeypatch.setattr(fences, "metadata_transaction", transaction)
    monkeypatch.setattr(fences, "SessionRoleFenceRepository", lambda _connection: repo)
    return repo


async def _session(store, user="ana", active="analyst"):
    return await store.create(user, "", ["analyst", "reader"], default_role="reader",
                              active_role=active, role_epoch=await store.role_epoch(user))


async def test_the_fence_closes_every_open_session_of_the_named_users(redis, repository):
    store = SessionStore(redis)
    ana, bo, cy = (await _session(store, "ana"), await _session(store, "bo"),
                   await _session(store, "cy"))
    event = _event("ana", "bo")
    repository.events = [event]
    consumer = fences.SessionRoleFences(redis)
    assert await consumer.apply_batch(asyncio.Event()) == 1
    repository.applied.assert_awaited_once_with(event)
    repository.defer.assert_not_awaited()
    for sid in (ana, bo):
        state = await store.get(sid)
        assert state["roles_confirmed"] is False and state["active_role"] is None
    # A user the revoke did not reach keeps the session as it was.
    other = await store.get(cy)
    assert other["roles_confirmed"] is True and other["active_role"] == "analyst"
    assert await store.role_epoch("ana") == fences.fence_token(event)
    assert all(actor.principal_type == "SERVICE" and actor.principal == "lakespace-outbox"
               for actor in repository.actors)


async def test_redelivery_changes_nothing_once_the_session_has_re_read(redis, repository):
    store = SessionStore(redis)
    sid = await _session(store)
    event = _event("ana")
    repository.events = [event]
    consumer = fences.SessionRoleFences(redis)
    assert await consumer.apply_batch(asyncio.Event()) == 1
    # The session re-reads the store (refresh_session): analyst was revoked.
    epoch = await store.role_epoch("ana")
    assert await store.apply_roles(
        sid, "ana", roles=["reader"], default_role="reader", epoch=epoch) == (2, None)
    # At-least-once: the same event again (a lost receipt, a second worker).
    repository.events = [dict(event, lease_token=2, attempt=2)]
    assert await fences.SessionRoleFences(redis).apply_batch(asyncio.Event()) == 1
    state = await store.get(sid)
    assert (state["roles_confirmed"], state["roles"], state["active_role"],
            state["security_context_version"]) == (True, ["reader"], None, 2)


async def test_a_change_in_flight_keeps_its_mark(redis, repository):
    store = SessionStore(redis)
    sid = await _session(store)
    token = await store.begin_role_change(["ana"])  # an app-side change, not committed
    repository.events = [_event("ana")]
    assert await fences.SessionRoleFences(redis).apply_batch(asyncio.Event()) == 1
    assert await store.role_epoch("ana") == f"pending:{token}"
    assert (await store.get(sid))["active_role"] is None
    # Its own publication then moves the epoch on; the session still re-reads.
    assert await store.finish_role_change("ana", token)
    assert (await store.get(sid))["roles_confirmed"] is False


async def test_the_session_store_refuses_a_pending_or_empty_token(redis):
    store = SessionStore(redis)
    for token in ("", "pending:abc"):
        with pytest.raises(ValueError):
            await store.fence_role_change("ana", token)
    assert not await redis.exists(ROLE_EPOCH_PREFIX + "ana")
    with pytest.raises(RuntimeError):
        await SessionStore().fence_role_change("ana", "sql:1")


@pytest.mark.parametrize("failure", [RedisConnectionError("lost"), TimeoutError(), OSError()])
async def test_a_failed_fence_is_deferred_with_backoff_and_retried(redis, repository,
                                                                    monkeypatch, failure):
    calls = []

    async def fail_once(self, username, token):
        calls.append((username, token))
        if len(calls) == 1:
            raise failure
        return True

    monkeypatch.setattr(SessionStore, "fence_role_change", fail_once)
    event = _event("ana", attempt=3)
    repository.events = [event]
    consumer = fences.SessionRoleFences(redis)
    assert await consumer.apply_batch(asyncio.Event()) == 0
    repository.defer.assert_awaited_once_with(event, delay_seconds=8)
    repository.applied.assert_not_awaited()
    # The next claim applies the same fence.
    repository.events = [dict(event, lease_token=4, attempt=4)]
    assert await consumer.apply_batch(asyncio.Event()) == 1
    assert calls[0] == calls[1] == ("ana", fences.fence_token(event))
    repository.applied.assert_awaited_once()


def test_backoff_grows_and_is_capped():
    assert [fences.retry_delay(n) for n in (0, 1, 2, 3, 5, 9, 50)] == [2, 2, 4, 8, 30, 30, 30]


async def test_a_slow_fence_times_out_under_the_lease(redis, repository, monkeypatch):
    async def hang(self, username, token):
        await asyncio.Event().wait()

    monkeypatch.setattr(SessionStore, "fence_role_change", hang)
    monkeypatch.setattr(fences, "APPLY_SECONDS", 0.01)
    repository.events = [_event("ana")]
    assert await fences.SessionRoleFences(redis).apply_batch(asyncio.Event()) == 0
    repository.defer.assert_awaited_once()


def test_a_fence_cannot_outlive_its_lease():
    assert 0 < fences.APPLY_SECONDS < fences.LEASE_SECONDS


async def test_a_lost_lease_records_no_receipt_and_no_deferral(redis, repository):
    repository.applied.side_effect = MetadataConflict()
    repository.events = [_event("ana")]
    assert await fences.SessionRoleFences(redis).apply_batch(asyncio.Event()) == 0
    repository.defer.assert_not_awaited()


async def test_a_lost_lease_on_deferral_is_not_an_error(redis, repository, monkeypatch):
    monkeypatch.setattr(SessionStore, "fence_role_change",
                        AsyncMock(side_effect=RedisConnectionError()))
    repository.defer.side_effect = MetadataConflict()
    repository.events = [_event("ana")]
    assert await fences.SessionRoleFences(redis).apply_batch(asyncio.Event()) == 0


async def test_shutdown_leaves_the_claim_to_expire(redis, repository):
    stop = asyncio.Event()
    stop.set()
    repository.events = [_event("ana")]
    assert await fences.SessionRoleFences(redis).apply_batch(stop) == 0
    repository.applied.assert_not_awaited()
    assert not await redis.exists(ROLE_EPOCH_PREFIX + "ana")


def test_the_token_is_the_event_and_the_repository_needs_a_transaction():
    event = _event("ana")
    assert fences.fence_token(event) == fences.fence_token(dict(event, lease_token=9))
    assert fences.fence_token(event) != fences.fence_token(_event("ana"))
    idle = SimpleNamespace(info=SimpleNamespace(transaction_status=None))
    with pytest.raises(ValueError):
        fences.SessionRoleFenceRepository(idle)


async def test_the_outbox_worker_runs_the_fences(monkeypatch):
    worker = outbox.OutboxPublisher(SimpleNamespace(xadd=AsyncMock()))
    stop = asyncio.Event()
    monkeypatch.setattr(outbox, "POLL_SECONDS", 0.01)

    async def nothing_to_publish(_stop):
        return 0

    async def fence(_stop):
        stop.set()
        return 0

    monkeypatch.setattr(worker, "publish_batch", nothing_to_publish)
    monkeypatch.setattr(worker.fences, "apply_batch", fence)
    await asyncio.wait_for(worker.run_forever(stop), 1)
    assert stop.is_set()

    # Maintenance pauses both without ending the worker.
    calls = []

    async def maintenance(_stop):
        calls.append(1)
        if len(calls) > 1:
            stop.set()
        raise MetadataReadOnlyMaintenance()

    stop.clear()
    monkeypatch.setattr(worker.fences, "apply_batch", maintenance)
    await asyncio.wait_for(worker.run_forever(stop), 1)
    assert len(calls) == 2
