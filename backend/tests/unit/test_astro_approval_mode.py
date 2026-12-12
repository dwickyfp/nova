"""Astro panel approval mode (frames A1, A3b, A6c).

"Need approval" is the default: read-only queries ask too. "Always allow
read-only" runs a SELECT without asking but still asks for writes, and a
statement the classifier cannot call read-only asks. An admin tool policy
(0091) decides on its own, so the chat's mode never loosens it.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.modules.assistant import router as assistant_router
from app.modules.assistant.schemas import ConsentDecisionRequest, MessageRequest
from app.modules.assistant.state import AssistantThread
from app.modules.assistant.tool_gate import needs_tool_consent
from app.modules.assistant.tools import ToolInvocation
from app.modules.assistant.tools.query_execute import QueryExecuteTool
from tests.unit.single_engine import starrocks_path


def _thread(mode: str | None = None) -> AssistantThread:
    thread = AssistantThread(thread_id="t1", user_name="alice", title="Q3")
    if mode is not None:
        thread.consent.read_only_mode = mode  # type: ignore[assignment]
    return thread


def _classify(sql: str) -> str:
    tool = QueryExecuteTool()
    return tool.classification_for(ToolInvocation("c1", tool.name, {"sql": sql}))


@starrocks_path
def test_the_panel_asks_before_read_only_queries_by_default() -> None:
    request = MessageRequest(content="Why is Q3 higher?")
    assert request.approval_mode == "need_approval"
    tool = QueryExecuteTool()
    classification = _classify("SELECT SUM(amount) FROM sales_db.orders")
    assert classification == "read_only"
    assert needs_tool_consent(tool, classification, _thread("ask")) is True


@starrocks_path
def test_always_allow_read_only_runs_a_select_but_still_asks_for_writes() -> None:
    tool = QueryExecuteTool()
    thread = _thread("allow")
    assert needs_tool_consent(tool, _classify("SELECT 1"), thread) is False
    assert needs_tool_consent(tool, "destructive", thread) is True
    assert needs_tool_consent(tool, "session_change", thread) is True
    assert needs_tool_consent(tool, _classify("USE ROLE FINANCE"), thread) is True


def test_a_statement_that_is_not_clearly_read_only_asks() -> None:
    tool = QueryExecuteTool()
    thread = _thread("allow")
    for sql in ("DELETE FROM sales_db.orders", "CALL refresh_all()", "SELECT 1; DROP TABLE t"):
        classification = _classify(sql)
        assert classification != "read_only", sql
        assert needs_tool_consent(tool, classification, thread) is True, sql


def test_the_admin_tool_policy_is_the_ceiling() -> None:
    tool = QueryExecuteTool()
    thread = _thread("allow")
    every_time = SimpleNamespace(ask_mode="every_time", approver_roles=())
    assert needs_tool_consent(tool, "read_only", thread, policy=every_time) is True
    once = SimpleNamespace(ask_mode="once_per_chat", approver_roles=())
    assert needs_tool_consent(tool, "read_only", thread, policy=once) is True


def test_other_callers_keep_running_read_only_calls() -> None:
    # Studio agents never set the mode, so they keep today's behaviour.
    assert needs_tool_consent(QueryExecuteTool(), "read_only", _thread()) is False


def _signed_in(username: str) -> dict:
    return {
        "username": username, "session_id": "session-" + username,
        "active_role": "analyst", "roles": ["analyst"],
        "assigned_roles": ["analyst"], "security_context_version": 1,
    }


@pytest.mark.asyncio
async def test_the_approval_checkbox_allows_read_only_for_this_chat_only(monkeypatch) -> None:
    from app.modules.assistant.consent import ConsentBroker

    mine, other = _thread("ask"), AssistantThread(thread_id="t2", user_name="alice", title="Other")
    other.consent.read_only_mode = "ask"
    threads = {"t1": mine, "t2": other}
    broker = ConsentBroker()
    store = SimpleNamespace(get=lambda thread_id, user_name: threads.get(thread_id))
    monkeypatch.setattr(assistant_router, "consent_broker", broker)
    monkeypatch.setattr(assistant_router, "thread_store", store)
    future = broker.open(
        "c1", thread_id="t1", user=_signed_in("alice"),
        on_grant=assistant_router.consent_grant("t1", "alice", frozenset()),
    )

    response = await assistant_router.resolve_tool_call(
        "c1",
        ConsentDecisionRequest(decision="allow_once", always_allow_read_only=True),
        user=_signed_in("alice"),
    )

    assert response.status == "approved"
    assert await future is True
    assert mine.consent.read_only_mode == "allow"
    assert other.consent.read_only_mode == "ask"
    assert needs_tool_consent(QueryExecuteTool(), "destructive", mine) is True


@pytest.mark.asyncio
async def test_a_foreign_call_cannot_change_the_mode(monkeypatch) -> None:
    from app.modules.assistant.consent import ConsentBroker

    mine = _thread("ask")
    broker = ConsentBroker()
    monkeypatch.setattr(assistant_router, "consent_broker", broker)
    monkeypatch.setattr(
        assistant_router, "thread_store", SimpleNamespace(get=lambda *a, **k: mine)
    )
    broker.open(
        "c1", thread_id="t1", user=_signed_in("bob"),
        on_grant=assistant_router.consent_grant("t1", "bob", frozenset()),
    )
    with pytest.raises(HTTPException) as refused:
        await assistant_router.resolve_tool_call(
            "c1",
            ConsentDecisionRequest(decision="allow_once", always_allow_read_only=True),
            user=_signed_in("alice"),
        )
    assert refused.value.status_code == 404
    assert mine.consent.read_only_mode == "ask"
    broker.cancel_all()


def test_a_call_purpose_is_redacted_and_bounded() -> None:
    from app.modules.assistant.service import _call_purpose

    assert _call_purpose(ToolInvocation("c1", "query_execute", {"sql": "SELECT 1"})) is None
    spaced = ToolInvocation("c1", "query_execute", {"purpose": "  gross and\n discounts "})
    assert _call_purpose(spaced) == "gross and discounts"
    long = _call_purpose(ToolInvocation("c1", "query_execute", {"purpose": "x" * 200}))
    assert long is not None and len(long) == 80 and long.endswith("…")
    secret = _call_purpose(
        ToolInvocation("c1", "query_execute", {"purpose": "use password='hunter2' here"})
    )
    assert secret is not None and "hunter2" not in secret
