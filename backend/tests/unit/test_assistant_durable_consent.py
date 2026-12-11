"""Durable tool-call consent: the broker's contract with its PostgreSQL ledger.

The ledger double keeps the SQL's compare-and-swap rules (pending -> decided
once, approved -> consumed once, row visibility by the full login stamp) so
these tests pin the broker's side: what it records, when it claims, how a
decision taken in another process reaches the holder, and that secure input
and uploads never reach the ledger. The SQL itself is exercised on PG17 by
``tests/integration/test_metadata_assistant_tool_consents.py``.
"""

from __future__ import annotations

import asyncio
import io

import pytest
from fastapi import HTTPException

from app.modules.access_control.security_context import SecurityContext
from app.modules.assistant import router as assistant_router
from app.modules.assistant.consent import (
    ConsentApproval,
    ConsentBroker,
    ConsentConflictError,
    ConsentDecisionConflictError,
    ConsentExpiredError,
    ConsentHeldElsewhereError,
    settled_result,
)
from app.modules.assistant.consent_ledger import (
    APPROVED,
    CONSUMED,
    DENIED,
    EXPIRED,
    PENDING,
    SECURE_INPUT_ELSEWHERE,
    UPLOAD_ELSEWHERE,
    ConsentLedgerConflict,
    ConsentRecord,
    ConsentRequest,
    DecisionOutcome,
)
from app.modules.assistant.schemas import ConsentDecisionRequest

SECRET = "correct horse battery staple"


def _user(name: str = "alice", *, role: str = "analyst", version: int = 1,
          session: str | None = None) -> dict:
    return {
        "username": name, "session_id": session or f"session-{name}",
        "active_role": role, "roles": [role, "other"], "assigned_roles": [role, "other"],
        "security_context_version": version,
    }


def _stamp(actor: SecurityContext) -> tuple:
    return (actor.principal, actor.active_role, actor.security_context_version, actor.session_id)


class LedgerDouble:
    """In-memory ledger with the migration's transition and visibility rules."""

    lease_seconds = 30.0

    def __init__(self) -> None:
        self.rows: dict[str, dict] = {}
        self.recorded: list[ConsentRequest] = []
        self.fail_record = False
        self.claims = 0

    def _visible(self, actor: SecurityContext):
        return [row for row in self.rows.values() if row["stamp"] == _stamp(actor)]

    def _record(self, row: dict) -> ConsentRecord:
        request: ConsentRequest = row["request"]
        return ConsentRecord(
            consent_id=request.consent_id, tool_call_id=request.tool_call_id,
            thread_id=request.thread_id, run_id=request.run_id, principal=row["stamp"][0],
            tool_name=request.tool_name, classification=request.classification,
            secure_fields=request.secure_fields, upload_required=request.upload_required,
            chat_scope_offered=request.chat_scope_offered, state=row["state"],
            decision_scope=row["scope"], always_allow_read_only=row["always"],
            refusal_reason=row["refusal"], revision=row["revision"],
            live=row["state"] == PENDING and row["live"], unexpired=row["live"],
        )

    def lapse(self, consent_id: str) -> None:
        """The holder's lease lapsed (restart) and the request expired."""
        self.rows[consent_id]["live"] = False

    def _set(self, row: dict, state: str, **changes) -> None:
        row.update(state=state, revision=row["revision"] + 1, **changes)

    async def record(self, request: ConsentRequest, *, actor: SecurityContext) -> None:
        await asyncio.sleep(0)
        if self.fail_record:
            raise RuntimeError("metadata unavailable")
        for row in self._visible(actor):
            if row["request"].tool_call_id == request.tool_call_id and row["state"] == PENDING:
                if row["live"]:
                    raise ConsentLedgerConflict(request.tool_call_id)
                self._set(row, EXPIRED)
        self.recorded.append(request)
        self.rows[request.consent_id] = {
            "request": request, "stamp": _stamp(actor), "state": PENDING, "scope": None,
            "always": False, "refusal": None, "revision": 1, "live": True,
        }

    def _latest(self, tool_call_id: str, actor: SecurityContext) -> dict | None:
        matches = [r for r in self._visible(actor) if r["request"].tool_call_id == tool_call_id]
        return matches[-1] if matches else None

    async def find(self, tool_call_id, *, actor):
        row = self._latest(tool_call_id, actor)
        return self._record(row) if row else None

    async def observe(self, consent_id, *, actor, renew):
        row = self.rows.get(consent_id)
        if row is None or row["stamp"] != _stamp(actor):
            return None
        return self._record(row)

    async def decide(self, tool_call_id, *, actor, approve, scope=None,
                     always_allow_read_only=False, consent_id=None):
        await asyncio.sleep(0)
        if consent_id is not None:
            row = self.rows.get(consent_id)
            row = row if row is not None and row["stamp"] == _stamp(actor) else None
        else:
            pending = [r for r in self._visible(actor)
                       if r["request"].tool_call_id == tool_call_id and r["state"] == PENDING]
            row = pending[-1] if pending else self._latest(tool_call_id, actor)
        if row is None:
            return DecisionOutcome(None, applied=False)
        if row["state"] == PENDING and row["live"]:
            self._set(row, APPROVED if approve else DENIED,
                      scope=(scope or "once") if approve else None,
                      always=bool(always_allow_read_only and approve))
            return DecisionOutcome(self._record(row), applied=True)
        if row["state"] == PENDING:
            self._set(row, EXPIRED)
        return DecisionOutcome(self._record(row), applied=False)

    async def refuse(self, tool_call_id, *, actor, reason):
        row = self._latest(tool_call_id, actor)
        if row is None:
            return None
        if row["state"] == PENDING and row["live"]:
            row["refusal"] = reason
        return self._record(row)

    async def claim(self, consent_id, *, actor):
        self.claims += 1
        row = self.rows.get(consent_id)
        if row is None or row["stamp"] != _stamp(actor) or not row["live"]:
            return False
        if row["state"] in (APPROVED, PENDING):
            self._set(row, CONSUMED)
            return True
        return False

    async def expire(self, consent_id, *, actor):
        row = self.rows.get(consent_id)
        if row is None or row["stamp"] != _stamp(actor):
            return
        if row["state"] in (PENDING, APPROVED):
            self._set(row, EXPIRED)


class WakeupDouble:
    def __init__(self) -> None:
        self.published: list[str] = []
        self.signal = asyncio.Event()

    async def publish(self, consent_id: str) -> None:
        self.published.append(consent_id)
        self.signal.set()

    async def wait(self, timeout_seconds: float) -> bool:
        try:
            await asyncio.wait_for(self.signal.wait(), timeout_seconds)
        except TimeoutError:
            return False
        self.signal.clear()
        return True


def _brokers(*, poll: float = 5.0):
    """Two web processes sharing one PostgreSQL ledger and one wakeup stream."""
    ledger, wakeups = LedgerDouble(), WakeupDouble()
    holder = ConsentBroker(ledger, wakeups=wakeups, poll_seconds=poll, holder="holder")
    other = ConsentBroker(ledger, wakeups=wakeups, poll_seconds=poll, holder="other")
    return ledger, wakeups, holder, other


def _open(broker: ConsentBroker, call_id: str = "call-1", **options):
    return broker.open(
        call_id, thread_id="thread-1", user=options.pop("user", _user()),
        classification=options.pop("classification", "write"),
        tool_name="query_execute", summary="write call to query_execute", **options,
    )


async def _recorded(ledger: LedgerDouble, count: int = 1) -> None:
    for _ in range(50):
        if len(ledger.recorded) >= count:
            return
        await asyncio.sleep(0)
    raise AssertionError("the request was not recorded")


@pytest.mark.asyncio
async def test_a_request_is_recorded_before_it_can_be_decided_and_runs_once() -> None:
    ledger, _, holder, _ = _brokers()
    future = _open(holder)
    await _recorded(ledger)
    [request] = ledger.recorded
    assert (request.tool_call_id, request.thread_id, request.tool_name, request.holder) == (
        "call-1", "thread-1", "query_execute", "holder")

    result = await holder.decide("call-1", True, user=_user())

    assert (result.status, result.applied) == ("approved", True)
    assert await future is True
    assert ledger.rows[request.consent_id]["state"] == CONSUMED


@pytest.mark.asyncio
async def test_a_repeated_decision_returns_the_recorded_state_and_a_different_one_is_refused():
    ledger, _, holder, _ = _brokers()
    future = _open(holder)
    await _recorded(ledger)
    assert (await holder.decide("call-1", True, user=_user())).applied
    assert await future is True

    again = await holder.decide("call-1", True, user=_user())
    assert (again.status, again.applied) == ("approved", False)
    with pytest.raises(ConsentDecisionConflictError):
        await holder.decide("call-1", False, user=_user())
    [row] = ledger.rows.values()
    assert (row["state"], row["revision"]) == (CONSUMED, 3)
    assert ledger.claims == 1


@pytest.mark.parametrize("other", [
    _user("mallory"),
    _user(role="other"),
    _user(version=2),
    _user(session="session-elsewhere"),
])
@pytest.mark.asyncio
async def test_another_login_role_or_security_version_cannot_decide(other) -> None:
    ledger, _, holder, remote = _brokers()
    future = _open(holder)
    await _recorded(ledger)

    for broker in (holder, remote):
        assert await broker.decide("call-1", True, user=other) is None
        assert await broker.pending("call-1", user=other) is None
        assert await broker.status("call-1", user=other) is None
    [row] = ledger.rows.values()
    assert row["state"] == PENDING
    assert not future.done()
    holder.cancel_all()
    assert await future is None
    assert row["state"] == EXPIRED


@pytest.mark.asyncio
async def test_a_decision_taken_in_another_process_wakes_the_holder_once() -> None:
    ledger, wakeups, holder, other = _brokers(poll=5.0)
    future = _open(holder, chat_scopes=frozenset({"sales"}),
                   on_grant=lambda scope, always: grants.append((scope, always)))
    grants: list[tuple[str, bool]] = []
    await _recorded(ledger)
    view = await other.pending("call-1", user=_user())
    assert view is not None and not view.local and view.chat_scope_offered

    first, second = await asyncio.gather(
        other.decide("call-1", True, user=_user(), scope="chat", always_allow_read_only=True),
        other.decide("call-1", True, user=_user()),
    )

    assert sorted((first.applied, second.applied)) == [False, True]
    # Woken by Redis well before the 5 s poll.
    assert await asyncio.wait_for(future, 1.0) is True
    assert wakeups.published
    assert grants == [("chat", True)]
    [row] = ledger.rows.values()
    assert row["state"] == CONSUMED and ledger.claims == 1
    replay = await other.decide("call-1", True, user=_user())
    assert (replay.status, replay.applied) == ("approved", False)


@pytest.mark.asyncio
async def test_without_a_wakeup_the_holder_finds_the_decision_by_polling() -> None:
    ledger = LedgerDouble()
    holder = ConsentBroker(ledger, poll_seconds=0.01, holder="holder")
    other = ConsentBroker(ledger, poll_seconds=0.01, holder="other")
    future = _open(holder)
    await _recorded(ledger)
    assert (await other.decide("call-1", False, user=_user())).status == "denied"
    assert await asyncio.wait_for(future, 1.0) is False
    assert [row["state"] for row in ledger.rows.values()] == [DENIED]


@pytest.mark.asyncio
async def test_concurrent_approve_and_deny_apply_exactly_one() -> None:
    ledger, _, holder, other = _brokers(poll=0.01)
    future = _open(holder)
    await _recorded(ledger)

    outcomes = await asyncio.gather(
        holder.decide("call-1", True, user=_user()),
        other.decide("call-1", False, user=_user()),
        return_exceptions=True,
    )

    applied = [o for o in outcomes if not isinstance(o, BaseException) and o.applied]
    refused = [o for o in outcomes if isinstance(o, ConsentDecisionConflictError)]
    assert len(applied) == 1 and len(refused) == 1
    result = await asyncio.wait_for(future, 1.0)
    [row] = ledger.rows.values()
    if applied[0].status == "approved":
        assert result is True and row["state"] == CONSUMED
    else:
        assert result is False and row["state"] == DENIED
    assert ledger.claims <= 1


@pytest.mark.asyncio
async def test_secure_input_stays_in_memory_and_is_refused_elsewhere() -> None:
    ledger, _, holder, other = _brokers()
    future = _open(holder, secure_fields=("password",))
    await _recorded(ledger)

    with pytest.raises(ConsentHeldElsewhereError):
        await other.decide("call-1", ConsentApproval({"password": SECRET}), user=_user())
    [row] = ledger.rows.values()
    assert (row["state"], row["refusal"]) == (PENDING, SECURE_INPUT_ELSEWHERE)
    assert not future.done()

    approval = ConsentApproval({"password": SECRET})
    assert (await holder.decide("call-1", approval, user=_user())).applied
    assert await future is approval
    assert row["state"] == CONSUMED
    assert SECRET not in repr(ledger.rows) + repr(ledger.recorded)


@pytest.mark.asyncio
async def test_an_upload_reaching_another_process_is_refused_and_not_kept() -> None:
    ledger, _, holder, other = _brokers()
    _open(holder, upload_required=True)
    await _recorded(ledger)
    upload = ("report.csv", io.BytesIO(b"secret,rows\n"), "text/csv")
    with pytest.raises(ConsentHeldElsewhereError):
        await other.decide("call-1", ConsentApproval(upload=upload), user=_user())
    [row] = ledger.rows.values()
    assert (row["state"], row["refusal"]) == (PENDING, UPLOAD_ELSEWHERE)
    assert b"secret" not in repr(ledger.rows).encode()
    holder.cancel_all()


@pytest.mark.asyncio
async def test_a_route_reports_a_remote_secure_decision_as_needing_the_conversation(
    monkeypatch,
) -> None:
    ledger, _, holder, other = _brokers()
    _open(holder, secure_fields=("password",))
    await _recorded(ledger)
    monkeypatch.setattr(assistant_router, "consent_broker", other)
    with pytest.raises(HTTPException) as refused:
        await assistant_router.resolve_tool_call(
            "call-1",
            ConsentDecisionRequest(decision="allow_once", secure_input={"password": SECRET}),
            user=_user(),
        )
    assert refused.value.status_code == 409
    assert "open conversation" in refused.value.detail
    holder.cancel_all()


@pytest.mark.asyncio
async def test_a_stream_that_ends_or_times_out_expires_the_request() -> None:
    ledger, _, holder, _ = _brokers()
    ended = _open(holder, "call-ended")
    timed_out = _open(holder, "call-timeout")
    await _recorded(ledger, 2)

    holder.resolve("call-ended", None, user=_user())
    assert await ended is None
    with pytest.raises(TimeoutError):
        await asyncio.wait_for(timed_out, 0.05)
    for _ in range(20):
        await asyncio.sleep(0)
    assert sorted(row["state"] for row in ledger.rows.values()) == [EXPIRED, EXPIRED]
    with pytest.raises(ConsentExpiredError):
        await holder.decide("call-ended", True, user=_user())


@pytest.mark.asyncio
async def test_after_a_restart_a_decision_on_the_lapsed_request_is_refused() -> None:
    ledger, _, holder, _ = _brokers()
    _open(holder)
    await _recorded(ledger)
    # The holding process is gone: nobody renews the lease.
    [row] = ledger.rows.values()
    ledger.lapse(row["request"].consent_id)
    restarted = ConsentBroker(ledger, holder="restarted")

    assert await restarted.pending("call-1", user=_user()) is None
    with pytest.raises(ConsentExpiredError):
        await restarted.decide("call-1", True, user=_user())
    assert row["state"] == EXPIRED
    assert await restarted.status("call-1", user=_user()) == EXPIRED
    holder.clear()


@pytest.mark.asyncio
async def test_an_approval_that_cannot_be_claimed_never_runs() -> None:
    ledger, _, holder, other = _brokers(poll=0.01)
    future = _open(holder)
    await _recorded(ledger)
    [row] = ledger.rows.values()
    assert (await other.decide("call-1", True, user=_user())).applied
    ledger.lapse(row["request"].consent_id)
    assert await asyncio.wait_for(future, 1.0) is None
    assert row["state"] != CONSUMED


@pytest.mark.asyncio
async def test_a_request_that_cannot_be_recorded_is_refused() -> None:
    ledger, _, holder, _ = _brokers()
    ledger.fail_record = True
    future = _open(holder)
    assert await future is None
    assert await holder.decide("call-1", True, user=_user()) is None


@pytest.mark.asyncio
async def test_a_live_duplicate_in_the_ledger_is_a_conflict() -> None:
    ledger, _, holder, other = _brokers()
    first = _open(holder)
    await _recorded(ledger)
    second = _open(other)
    with pytest.raises(ConsentConflictError):
        await second
    assert not first.done()
    holder.cancel_all()
    assert await first is None


def test_a_repeated_decision_is_judged_against_the_recorded_state() -> None:
    assert settled_result(CONSUMED, approve=True).status == "approved"
    assert settled_result(DENIED, approve=False).status == "denied"
    with pytest.raises(ConsentDecisionConflictError):
        settled_result(DENIED, approve=True)
    with pytest.raises(ConsentExpiredError):
        settled_result(EXPIRED, approve=False)


def test_the_record_never_carries_arguments_or_values() -> None:
    fields = set(ConsentRequest.__dataclass_fields__)
    assert not fields & {"arguments", "secure_input", "upload", "sql", "password"}
    ConsentRequest(
        consent_id="c", tool_call_id="t", thread_id="th", tool_name="provision_user",
        classification="write", summary="write call to provision_user", holder="h",
        timeout_seconds=300, secure_fields=("password",),
    )
