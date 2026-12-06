"""Astro run states the panel draws (frames A2, A3, A3b).

A2: a new conversation is named with the model's short summary of the first
question, and keeps the question itself when that call fails. A3: calls the
model proposed together wait as "queued" behind the one running. A3b: a call
to a tool that just failed says that the failed step was retried.
"""

from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any

import pytest

from app.modules.assistant import events
from app.modules.assistant import router as assistant_router
from app.modules.assistant.events_v2 import StudioStreamEncoder
from app.modules.assistant.service import AssistantLoop
from app.modules.assistant.tools import ToolInvocation
from app.modules.assistant.tools.query_execute import QueryExecuteTool


def _data(frame: str) -> dict[str, Any]:
    line = next(item for item in frame.splitlines() if item.startswith("data:"))
    return json.loads(line[5:].strip())


def _name(frame: str) -> str:
    return frame.splitlines()[0].removeprefix("event:").strip()


# ── A2: the summary title ─────────────────────────────────────────


@pytest.mark.asyncio
async def test_a_new_conversation_takes_the_models_summary_title(monkeypatch) -> None:
    from app.modules.agents import router as agents_router

    asked: dict[str, Any] = {}
    renamed: list[str] = []

    async def generate(question: str, *, provider_id: str | None, model: str | None) -> str:
        asked.update(question=question, provider_id=provider_id, model=model)
        return "Revenue vs finance report, Q3"

    async def rename(thread_id: str, title: str, *, user_name: str) -> None:
        renamed.append(title)

    monkeypatch.setattr(agents_router, "_generate_thread_title", generate)
    monkeypatch.setattr(assistant_router.assistant_repository, "rename_thread", rename)

    title = await assistant_router._summary_title(
        "t1", "Why is my Q3 revenue 4.2% higher than the finance report?",
        user_name="alice", provider_id="p1", model="m1",
    )

    assert title == "Revenue vs finance report, Q3"
    assert renamed == ["Revenue vs finance report, Q3"]
    # The person's chosen model writes the title.
    assert asked["provider_id"] == "p1" and asked["model"] == "m1"


@pytest.mark.asyncio
async def test_the_question_stays_the_title_when_the_model_call_fails(monkeypatch) -> None:
    from app.modules.agents import router as agents_router

    renamed: list[str] = []

    async def resolve(**_: Any) -> None:
        raise RuntimeError("provider unavailable")

    async def rename(thread_id: str, title: str, *, user_name: str) -> None:
        renamed.append(title)

    # The real title call, with its provider failing: it falls back to the question.
    monkeypatch.setattr(agents_router.assistant_provider, "resolve", resolve)
    monkeypatch.setattr(assistant_router.assistant_repository, "rename_thread", rename)

    question = "Why is my Q3 revenue higher?"
    title = await assistant_router._summary_title(
        "t1", question, user_name="alice", provider_id=None, model=None,
    )

    # ``_title_from`` already stored the question: nothing is renamed and no event is sent.
    assert title is None
    assert renamed == []
    assert agents_router._thread_title(question) == assistant_router._title_from(question)


def test_the_title_event_names_the_thread() -> None:
    frame = events.thread_title("t1", "Revenue vs finance report, Q3")
    assert _name(frame) == events.EVENT_THREAD_TITLE
    assert _data(frame) == {"thread_id": "t1", "title": "Revenue vs finance report, Q3"}


# ── A3: queued calls ─────────────────────────────────────────────


def _call(call_id: str, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
    return {"id": call_id, "function": {"name": name, "arguments": json.dumps(arguments)}}


def test_calls_proposed_together_wait_as_queued() -> None:
    tool = QueryExecuteTool()
    loop = SimpleNamespace(_registry=SimpleNamespace(get={tool.name: tool}.get))
    calls = [
        _call("c2", tool.name, {"sql": "SELECT 1", "purpose": "refunds in returns"}),
        _call("c3", "not_offered", {}),
    ]

    def parse(call: dict[str, Any]) -> ToolInvocation | None:
        return ToolInvocation(
            call["id"], call["function"]["name"], json.loads(call["function"]["arguments"]),
        )

    frames = AssistantLoop._queued_frames(loop, calls, parse, {tool.name})  # type: ignore[arg-type]

    # Only a call that will run has a card; it keeps its id so it turns into the running card.
    assert len(frames) == 1
    view = _data(frames[0])
    assert _name(frames[0]) == events.EVENT_TOOL_CALL
    assert view["tool_call_id"] == "c2"
    assert view["status"] == "queued"
    assert view["purpose"] == "refunds in returns"
    assert view["sql_preview"] == ""


def test_protocol_v2_shows_a_queued_call_as_a_pending_tool() -> None:
    translator = StudioStreamEncoder("r1")
    view = {"tool_call_id": "c2", "tool_name": "query_execute", "status": "queued"}
    frames = translator.translate(events.format_sse(events.EVENT_TOOL_CALL, view))
    statuses = [_data(frame).get("status") for frame in frames if "status" in _data(frame)]
    assert statuses == ["pending"]


# ── A3b: retried calls ───────────────────────────────────────────


async def _relay(frames: list[str]) -> list[str]:
    async def source():
        for frame in frames:
            yield frame

    return [frame async for frame in assistant_router._with_retries(source())]


def _view(call_id: str, status: str, purpose: str | None = None) -> str:
    return events.format_sse(events.EVENT_TOOL_CALL, {
        "tool_call_id": call_id, "tool_name": "query_execute", "status": status,
        "purpose": purpose,
    })


@pytest.mark.asyncio
async def test_a_call_after_the_same_tool_failed_is_a_retry() -> None:
    out = await _relay([
        _view("c1", "pending"),
        events.tool_status("c1", "failed", reason="Stopped after 30 s"),
        _view("c2", "pending", "refunds, Q3 only"),
        events.tool_status("c2", "done"),
    ])
    retries = [_data(frame) for frame in out if _name(frame) == events.EVENT_TOOL_RETRY]
    assert retries == [
        {"failed_tool_call_id": "c1", "tool_call_id": "c2", "purpose": "refunds, Q3 only"},
    ]
    # The retry follows the new card, so both cards exist when it arrives.
    names = [_name(frame) for frame in out]
    assert names.index(events.EVENT_TOOL_RETRY) == 3


@pytest.mark.asyncio
async def test_a_queued_call_or_a_success_is_not_a_retry() -> None:
    out = await _relay([
        _view("c1", "pending"),
        events.tool_status("c1", "done"),
        _view("c2", "queued"),
        _view("c2", "pending"),
    ])
    assert not [frame for frame in out if _name(frame) == events.EVENT_TOOL_RETRY]


@pytest.mark.asyncio
async def test_a_retry_is_reported_once() -> None:
    out = await _relay([
        _view("c1", "pending"),
        events.tool_status("c1", "failed"),
        _view("c2", "pending"),
        _view("c2", "running"),
        _view("c3", "pending"),
    ])
    assert len([frame for frame in out if _name(frame) == events.EVENT_TOOL_RETRY]) == 1
