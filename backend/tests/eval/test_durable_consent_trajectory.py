"""A paused turn answered from another web process runs its action once.

The loop asks for approval through a durable broker (ledger double shared by
two brokers, as two web processes share PostgreSQL). The decision is taken by
the other process; the holder is woken, claims the approval and runs the tool
once. A replayed approval returns the recorded state and runs nothing; a denial
taken elsewhere ends with the call denied and no run; an expired request ends
the turn as cancelled with no run.
"""

from __future__ import annotations

import asyncio
import json

from app.modules.assistant.consent import ConsentBroker
from app.modules.assistant.service import AssistantLoop, LoopContext
from app.modules.assistant.state import AssistantThread
from app.modules.assistant.tools import ToolRegistry
from tests.benchmark.harness import text_frame, tool_call_frame
from tests.eval.harness import EvalTool, TurnResult
from tests.eval.test_harness_guards_trajectory import RecordingProvider
from tests.unit.test_assistant_consent_ownership import _signed_in
from tests.unit.test_assistant_durable_consent import LedgerDouble, WakeupDouble


async def _paused_turn(decide_elsewhere):
    ledger, wakeups = LedgerDouble(), WakeupDouble()
    holder = ConsentBroker(ledger, wakeups=wakeups, poll_seconds=5.0, holder="web-1")
    other = ConsentBroker(ledger, wakeups=wakeups, poll_seconds=5.0, holder="web-2")
    tool = EvalTool("query_execute", classification="destructive")
    registry = ToolRegistry()
    registry.register(tool)
    provider = RecordingProvider([
        tool_call_frame("wire-1", sql="DELETE FROM staging_rows"), text_frame("Done"),
    ])
    user = _signed_in("alice")
    outcomes: list = []

    def resolve(invocation, classification):
        future = holder.open(
            invocation.tool_call_id, thread_id="durable-thread", user=user,
            classification=classification, tool_name=invocation.tool_name,
        )

        async def answer() -> None:
            for _ in range(100):
                if await other.pending(invocation.tool_call_id, user=user) is not None:
                    break
                await asyncio.sleep(0)
            outcomes.append(await decide_elsewhere(other, invocation.tool_call_id, user, ledger))

        asyncio.ensure_future(answer())
        return future

    thread = AssistantThread("durable-thread", "alice", "Durable consent")
    async with asyncio.timeout(5):
        frames = [frame async for frame in AssistantLoop(
            provider=provider, registry=registry,
        ).run(thread=thread, user_content="Clear the staging rows",
              context=LoopContext("alice", thread_id="durable-thread"), resolve_consent=resolve)]
    return tool, ledger, outcomes, other, TurnResult(frames=frames)


def _statuses(result):
    return [json.loads(frame.split("data: ", 1)[1])["status"]
            for frame in result.frames if frame.startswith("event: tool_status\n")]


async def test_an_approval_taken_in_another_process_runs_the_action_once():
    async def approve(other, call_id, user, _ledger):
        return await other.decide(call_id, True, user=user)

    tool, ledger, outcomes, other, result = await _paused_turn(approve)

    assert result.finish_reason == "stop"
    assert len(tool.runs) == 1
    assert outcomes[0].applied and outcomes[0].status == "approved"
    assert [row["state"] for row in ledger.rows.values()] == ["consumed"]
    assert ledger.claims == 1
    replay = await other.decide(tool.runs[0].tool_call_id, True, user=_signed_in("alice"))
    assert (replay.status, replay.applied) == ("approved", False)
    assert len(tool.runs) == 1


async def test_a_denial_taken_in_another_process_runs_nothing():
    async def deny(other, call_id, user, _ledger):
        return await other.decide(call_id, False, user=user)

    tool, ledger, outcomes, _, result = await _paused_turn(deny)

    assert tool.runs == []
    assert outcomes[0].status == "denied"
    assert [row["state"] for row in ledger.rows.values()] == ["denied"]
    resolved = [json.loads(f.split("data: ", 1)[1]) for f in result.frames
                if f.startswith("event: input_resolved\n")]
    assert [item.get("status") for item in resolved] == ["denied"]


async def test_an_expired_request_cancels_the_turn_without_running():
    async def expire(other, call_id, user, ledger):
        [row] = ledger.rows.values()
        ledger.lapse(row["request"].consent_id)
        row["state"] = "expired"
        await other._wakeups.publish(row["request"].consent_id)
        return None

    tool, ledger, _, _, result = await _paused_turn(expire)

    assert tool.runs == []
    assert result.finish_reason == "cancelled"
    assert "cancelled" in _statuses(result)
