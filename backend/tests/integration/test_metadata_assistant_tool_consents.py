"""Durable tool-call consent on PG17 (revision 0133).

Compare-and-swap decisions, at-most-once claims under concurrency, row
security by the whole login stamp, direct-SQL grant refusal, lease expiry
after a restart, transition guards, audit without values, two brokers that
share the store as two web processes would, and the reviewed reversal.
"""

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
    MetadataPermissionDenied,
)
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_runtime import install_metadata_db, uninstall_metadata_db
from app.core.metadata_schema import load_migrations
from app.modules.access_control.security_context import SecurityContext
from app.modules.assistant.consent import (
    ConsentApproval,
    ConsentBroker,
    ConsentHeldElsewhereError,
)
from app.modules.assistant.consent_ledger import (
    APPROVED,
    CONSUMED,
    DENIED,
    EXPIRED,
    PENDING,
    SECURE_INPUT_ELSEWHERE,
    ConsentLedger,
    ConsentLedgerConflict,
    ConsentRequest,
)
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg
SECRET = "Canary-consent-5c1f"
TABLE = "lakespace_meta.assistant_tool_consents"


def _user(name="consent-alice", *, role="ANALYST", version=5, session=None):
    return {"username": name, "active_role": role, "assigned_roles": [role, "ANALYST", "VIEWER"],
            "session_id": session or "login-" + name, "security_context_version": version}


def _actor(**changes):
    return SecurityContext.from_session(_user(**changes))


def _request(call_id="call-1", **changes):
    values = {
        "consent_id": str(uuid4()), "tool_call_id": call_id, "thread_id": "thread-1",
        "tool_name": "query_execute", "classification": "write",
        "summary": "write call to query_execute", "holder": "holder-a",
        "timeout_seconds": 300.0, "secure_fields": (), "chat_scope_offered": True,
    }
    values.update(changes)
    return ConsentRequest(**values)


class Store:
    def __init__(self, env, epoch):
        self.environment = env
        self.epoch = epoch

    @asynccontextmanager
    async def installed(self, workload="web"):
        database = MetadataDatabase(self.environment.role_config("lakespace_meta_" + workload))
        await database.open(schema_version=len(load_migrations()), metadata_epoch=self.epoch)
        install_metadata_db(database)
        try:
            yield database
        finally:
            uninstall_metadata_db(database)
            await database.close()

    async def admin(self, query, params=()):
        cursor = await self.environment.admin.execute(query, params)
        return await cursor.fetchall() if cursor.description else None


@pytest_asyncio.fixture
async def store(environment):  # noqa: F811
    await environment.bootstrap()
    await migrate(environment.role_config("lakespace_meta_migrator"), app_version="d" * 40)
    epoch = str(uuid4())
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=false", (epoch,),
    )
    return Store(environment, epoch)


async def test_a_decision_is_recorded_once_and_claimed_once(store):
    ledger, actor = ConsentLedger(), _actor()
    request = _request()
    async with store.installed():
        await ledger.record(request, actor=actor)
        with pytest.raises(ConsentLedgerConflict):
            await ledger.record(_request(), actor=actor)

        first = await ledger.decide("call-1", actor=actor, approve=True, scope="chat",
                                    always_allow_read_only=True)
        assert first.applied and first.record.state == APPROVED
        assert (first.record.decision_scope, first.record.always_allow_read_only) == ("chat", True)
        again = await ledger.decide("call-1", actor=actor, approve=False)
        assert not again.applied and again.record.state == APPROVED

        claims = await asyncio.gather(*(
            ledger.claim(request.consent_id, actor=actor) for _ in range(8)
        ))
        assert claims.count(True) == 1
        record = await ledger.find("call-1", actor=actor)
        assert (record.state, record.revision) == (CONSUMED, 3)
        assert not await ledger.claim(request.consent_id, actor=actor)
        # The same id may be asked again once the earlier request is settled.
        await ledger.record(_request(), actor=actor)


async def test_concurrent_decisions_from_two_processes_apply_exactly_one(store):
    actor = _actor()
    async with store.installed():
        await ConsentLedger().record(_request(), actor=actor)
    other_web = MetadataDatabase(store.environment.role_config("lakespace_meta_web"))
    await other_web.open(schema_version=len(load_migrations()), metadata_epoch=store.epoch)
    try:
        async def decide(database, approve):
            async with database.transaction(actor) as conn:
                cursor = await conn.execute(
                    f"UPDATE {TABLE} SET state=%s WHERE tool_call_id='call-1' AND state='pending' "
                    "AND clock_timestamp()<expires_at AND clock_timestamp()<holder_until "
                    "RETURNING state", (APPROVED if approve else DENIED,),
                )
                return await cursor.fetchone()

        async with store.installed() as web:
            outcomes = await asyncio.gather(
                *(decide(web if i % 2 else other_web, i % 2 == 0) for i in range(10))
            )
        assert sum(outcome is not None for outcome in outcomes) == 1
    finally:
        await other_web.close()
    [row] = await store.admin(f"SELECT state, revision FROM {TABLE}")
    assert row["state"] in (APPROVED, DENIED) and row["revision"] == 2


@pytest.mark.parametrize("other", [
    {"name": "consent-mallory"}, {"role": "VIEWER"}, {"version": 6}, {"session": "login-other"},
])
async def test_another_login_role_or_version_sees_and_changes_nothing(store, other):
    ledger = ConsentLedger()
    async with store.installed():
        await ledger.record(_request(), actor=_actor())
        stranger = _actor(**other)
        assert await ledger.find("call-1", actor=stranger) is None
        outcome = await ledger.decide("call-1", actor=stranger, approve=True)
        assert outcome.record is None and not outcome.applied
        assert await ledger.refuse("call-1", actor=stranger, reason=SECURE_INPUT_ELSEWHERE) is None
        [row] = await store.admin(f"SELECT consent_id::text FROM {TABLE}")
        assert not await ledger.claim(row["consent_id"], actor=stranger)
    [row] = await store.admin(f"SELECT state, refusal_reason FROM {TABLE}")
    assert (row["state"], row["refusal_reason"]) == (PENDING, None)


async def test_direct_sql_outside_the_grants_is_refused(store):
    actor = _actor()
    async with store.installed():
        await ConsentLedger().record(_request(), actor=actor)
    for statement in (
        f"UPDATE {TABLE} SET principal='consent-mallory'",
        f"UPDATE {TABLE} SET summary='changed'",
        f"DELETE FROM {TABLE}",
    ):
        async with store.installed() as web:
            with pytest.raises(MetadataPermissionDenied):
                async with web.transaction(actor) as conn:
                    await conn.execute(statement)
    for workload in ("query", "automation", "task", "scheduler"):
        async with store.installed(workload) as database:
            with pytest.raises(MetadataPermissionDenied):
                async with database.transaction(actor, read_only=True) as conn:
                    await conn.execute(f"SELECT count(*) FROM {TABLE}")
    # The stamp comes from the bound actor; the web login cannot name another.
    async with store.installed() as web:
        with pytest.raises(MetadataPermissionDenied):
            async with web.transaction(actor) as conn:
                await conn.execute(
                    f"INSERT INTO {TABLE} (consent_id,tool_call_id,thread_id,principal,tool_name,"
                    "classification,summary,holder,holder_until,expires_at) VALUES "
                    "(gen_random_uuid(),'forged','t','consent-mallory','x','write','s','h',"
                    "clock_timestamp()+interval '30 seconds',"
                    "clock_timestamp()+interval '1 minute')",
                )


async def test_settled_requests_reject_further_transitions(store):
    actor = _actor()
    ledger = ConsentLedger()
    async with store.installed() as web:
        await ledger.record(_request(), actor=actor)
        await ledger.decide("call-1", actor=actor, approve=False)
        for change in ("state='approved'", "state='consumed'", "state='pending'",
                       "refusal_reason='upload_elsewhere'", "decision_scope='chat'"):
            with pytest.raises(MetadataConflict):
                async with web.transaction(actor) as conn:
                    await conn.execute(f"UPDATE {TABLE} SET {change}")
        with pytest.raises(MetadataIntegrityViolation):
            async with web.transaction(actor) as conn:
                await conn.execute(
                    f"INSERT INTO {TABLE} (consent_id,tool_call_id,thread_id,tool_name,"
                    "classification,summary,holder,holder_until,expires_at) VALUES "
                    "(gen_random_uuid(),'long','t','x','write','s','h',"
                    "clock_timestamp()+interval '30 seconds',clock_timestamp()+interval '2 hours')",
                )
    [row] = await store.admin(f"SELECT state FROM {TABLE}")
    assert row["state"] == DENIED


async def test_a_lapsed_holder_lease_expires_the_request(store):
    actor = _actor()
    ledger = ConsentLedger()
    request = _request()
    async with store.installed():
        await ledger.record(request, actor=actor)
        # The process that held the conversation restarted: no lease renewal.
        await store.admin(
            f"ALTER TABLE {TABLE} DISABLE TRIGGER assistant_tool_consents_validate")
        await store.admin(f"UPDATE {TABLE} SET holder_until=created_at+interval '1 millisecond'")
        await store.admin(
            f"ALTER TABLE {TABLE} ENABLE TRIGGER assistant_tool_consents_validate")
        outcome = await ledger.decide("call-1", actor=actor, approve=True)
        assert not outcome.applied and outcome.record.state == EXPIRED
        assert not await ledger.claim(request.consent_id, actor=actor)
        assert (await ledger.find("call-1", actor=actor)).effective_state == EXPIRED
        # A reused id after the restart is accepted.
        await ledger.record(_request(), actor=actor)


async def test_two_brokers_sharing_the_store_run_an_approval_once_and_keep_secrets(store):
    user = _user()
    ledger = ConsentLedger()
    holder = ConsentBroker(ledger, poll_seconds=0.05, holder="process-a")
    other = ConsentBroker(ledger, poll_seconds=0.05, holder="process-b")
    async with store.installed():
        future = holder.open("call-2", thread_id="thread-1", user=user, classification="write",
                             tool_name="provision_user", summary="write call to provision_user",
                             secure_fields=("password",))
        for _ in range(100):
            if await other.pending("call-2", user=user) is not None:
                break
            await asyncio.sleep(0.02)
        with pytest.raises(ConsentHeldElsewhereError):
            await other.decide("call-2", ConsentApproval({"password": SECRET}), user=user)
        approval = ConsentApproval({"password": SECRET})
        assert (await holder.decide("call-2", approval, user=user)).applied
        assert await asyncio.wait_for(future, 5) is approval
        replay = await other.decide("call-2", True, user=user)
        assert (replay.status, replay.applied) == ("approved", False)

        remote = holder.open("call-3", thread_id="thread-1", user=user, classification="write",
                             tool_name="query_execute")
        for _ in range(100):
            if await other.pending("call-3", user=user) is not None:
                break
            await asyncio.sleep(0.02)
        assert (await other.decide("call-3", True, user=user)).applied
        assert await asyncio.wait_for(remote, 5) is True

    rows = await store.admin(
        f"SELECT tool_call_id, state, refusal_reason, row_to_json(c)::text AS stored "
        f"FROM {TABLE} c ORDER BY created_at")
    assert [(r["tool_call_id"], r["state"]) for r in rows] == [
        ("call-2", CONSUMED), ("call-3", CONSUMED)]
    assert rows[0]["refusal_reason"] == SECURE_INPUT_ELSEWHERE
    audit = await store.admin(
        "SELECT action, metadata_key::text AS detail FROM lakespace_meta.audit_log "
        "WHERE metadata_table='assistant_tool_consents' ORDER BY event_time")
    actions = [row["action"] for row in audit]
    assert actions.count("TOOL_CONSENT_REQUESTED") == 2
    assert "TOOL_CONSENT_REFUSED" in actions and actions.count("TOOL_CONSENT_CONSUMED") == 2
    stored = " ".join(row["stored"] for row in rows) + " ".join(row["detail"] for row in audit)
    assert SECRET not in stored


async def test_the_revision_reverts_and_reapplies(store):
    migrator = store.environment.role_config("lakespace_meta_migrator")
    version = len(load_migrations())
    await store.admin("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    # Later revisions are reverted first; 0133 is the last one reverted.
    for later in range(version, 133, -1):
        assert (await revert(migrator, version=later)).schema_version == later - 1
    result = await revert(migrator, version=133)
    assert result.schema_version == 132
    [row] = await store.admin("SELECT to_regclass(%s) IS NULL AS gone", (TABLE,))
    assert row["gone"]
    result = await migrate(migrator, app_version="d" * 40)
    assert result.schema_version == version
