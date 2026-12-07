"""Astro answer feedback (phone frame P8b): own Astro thread only, audited."""

from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.modules.assistant import router
from app.modules.assistant.schemas import MessageFeedbackRequest

ALICE = {"username": "alice", "session_id": "s-1", "active_role": "ANALYST"}


@pytest.mark.parametrize("feedback", ["like", "dislike", None])
async def test_feedback_is_saved_in_the_callers_thread_and_audited(monkeypatch, feedback):
    owned = AsyncMock(return_value={"thread_id": "t1", "agent_id": None})
    save = AsyncMock(return_value=True)
    audit = AsyncMock()
    monkeypatch.setattr(router, "_require_thread", owned)
    monkeypatch.setattr(router.assistant_repository, "set_feedback", save)
    monkeypatch.setattr(router, "write_audit_log", audit)

    result = await router.set_message_feedback(
        "t1", "m1", MessageFeedbackRequest(feedback=feedback), user=ALICE
    )

    assert result.feedback == feedback
    owned.assert_awaited_once_with("t1", "alice")
    save.assert_awaited_once_with("t1", "m1", feedback, user_name="alice")
    audit.assert_awaited_once()
    assert audit.call_args.kwargs["decision"] == (feedback or "clear")
    assert audit.call_args.kwargs["active_role"] == "ANALYST"


async def test_a_foreign_or_agent_thread_is_refused_before_any_write(monkeypatch):
    save = AsyncMock()
    audit = AsyncMock()
    monkeypatch.setattr(
        router, "_require_thread", AsyncMock(side_effect=HTTPException(status_code=404))
    )
    monkeypatch.setattr(router.assistant_repository, "set_feedback", save)
    monkeypatch.setattr(router, "write_audit_log", audit)

    with pytest.raises(HTTPException) as refused:
        await router.set_message_feedback(
            "t2", "m1", MessageFeedbackRequest(feedback="like"), user=ALICE
        )

    assert refused.value.status_code == 404
    save.assert_not_awaited()
    audit.assert_not_awaited()


async def test_an_unknown_message_is_not_found_and_not_audited(monkeypatch):
    audit = AsyncMock()
    monkeypatch.setattr(router, "_require_thread", AsyncMock(return_value={"agent_id": None}))
    monkeypatch.setattr(
        router.assistant_repository, "set_feedback", AsyncMock(return_value=False)
    )
    monkeypatch.setattr(router, "write_audit_log", audit)

    with pytest.raises(HTTPException) as missing:
        await router.set_message_feedback(
            "t1", "nope", MessageFeedbackRequest(feedback="dislike"), user=ALICE
        )

    assert missing.value.status_code == 404
    audit.assert_not_awaited()


def test_a_reopened_answer_carries_its_saved_feedback():
    row = {
        "message_id": "m1",
        "role": "assistant",
        "content": "Revenue fell.",
        "created_at": "2026-12-06T08:00:00+00:00",
        "steps": [],
        "feedback": "like",
    }
    assert router._message_view(row, ALICE).feedback == "like"
    assert router._message_view({**row, "feedback": "meh"}, ALICE).feedback is None
