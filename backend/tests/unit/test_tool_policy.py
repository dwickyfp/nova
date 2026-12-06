"""Admin tool policy (0078): the consent gate and the per-run registry."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from app.modules.agents import tool_policy
from app.modules.agents.tool_policy import ToolPolicy, apply_tool_policies, tool_key
from app.modules.assistant.state import AssistantThread
from app.modules.assistant.tool_gate import (
    approver_refusal,
    needs_tool_consent,
    remember_approval,
)
from app.modules.assistant.tools import ToolRegistry


def tool(name="create_issue", **extra):
    return SimpleNamespace(name=name, requires_consent=True, **extra)


def thread():
    return AssistantThread(thread_id="t", user_name="ana", title="t")


def test_without_a_policy_reads_run_and_writes_ask():
    assert needs_tool_consent(tool(), "read_only", thread()) is False
    assert needs_tool_consent(tool(), "write", thread()) is True


@pytest.mark.parametrize(("mode", "classification", "shared", "asks"), [
    ("every_time", "read_only", False, True),
    ("never", "write", False, False),
    ("never", "read_only", True, False),
    # A write tool on a shared agent always asks the person, whatever the policy.
    ("never", "write", True, True),
])
def test_policy_modes(mode, classification, shared, asks):
    policy = ToolPolicy(ask_mode=mode)
    assert needs_tool_consent(tool(), classification, thread(), policy=policy,
                              shared_agent=shared) is asks


def test_once_per_chat_asks_until_approved_in_that_chat():
    policy = ToolPolicy(ask_mode="once_per_chat")
    chat, other = thread(), thread()
    assert needs_tool_consent(tool(), "write", chat, policy=policy) is True
    remember_approval(tool(), chat, policy)
    assert needs_tool_consent(tool(), "write", chat, policy=policy) is False
    assert needs_tool_consent(tool(), "write", other, policy=policy) is True
    # Every-time approvals are not remembered.
    remember_approval(tool("x"), other, ToolPolicy(ask_mode="every_time"))
    assert "x" not in other.consent.approved_tools


def test_only_listed_roles_approve():
    policy = ToolPolicy(ask_mode="every_time", approver_roles=("ANALYST", "DATA_ENG"))
    assert approver_refusal(policy, {"active_role": "ANALYST"}) is None
    refusal = approver_refusal(policy, {"active_role": "VIEWER"})
    assert refusal and "ANALYST, DATA_ENG" in refusal
    assert approver_refusal(ToolPolicy(), {"active_role": "VIEWER"}) is None
    assert approver_refusal(None, {}) is None


def test_tool_keys():
    assert tool_key(tool("semantic_query")) == "builtin:semantic_query"
    mcp = tool("mcp_ab12", tool={"tool_id": "ab-12"})
    assert tool_key(mcp) == "mcp:ab-12"


class Named:
    def __init__(self, name, **extra):
        self.name = name
        self.__dict__.update(extra)


def registry(*tools):
    reg = ToolRegistry()
    for item in tools:
        reg.register(item)
    return reg


def test_turned_off_tools_leave_the_registry(monkeypatch):
    async def policies():
        return {"builtin:web_search": ToolPolicy(allowed=False),
                "mcp:t1": ToolPolicy(ask_mode="never")}

    monkeypatch.setattr(tool_policy, "load_tool_policies", policies)
    reg = registry(Named("web_search"), Named("semantic_query"),
                   Named("mcp_t1", tool={"tool_id": "t1"}))
    asyncio.run(apply_tool_policies(reg, {"visibility": "shared"}))
    assert set(reg.names()) == {"semantic_query", "mcp_t1"}
    assert reg.tool_policies == {"mcp_t1": ToolPolicy(ask_mode="never")}
    assert reg.shared_agent is True


def test_unreadable_policies_make_every_call_ask(monkeypatch):
    async def broken():
        raise RuntimeError("metadata down")

    monkeypatch.setattr(tool_policy, "load_tool_policies", broken)
    reg = registry(Named("semantic_query"))
    asyncio.run(apply_tool_policies(reg, {"visibility": "private"}))
    policy = reg.tool_policies["semantic_query"]
    assert needs_tool_consent(tool("semantic_query"), "read_only", thread(), policy=policy)


def test_irreversible_tools_need_an_admin_and_always_ask(monkeypatch):
    merge = Named("mcp_m1", tool={"tool_id": "m1", "annotations": {"destructiveHint": True}})

    async def none():
        return {}

    monkeypatch.setattr(tool_policy, "load_tool_policies", none)
    reg = registry(merge)
    asyncio.run(apply_tool_policies(reg, {"visibility": "private"}))
    assert list(reg.names()) == []

    async def allowed():
        return {"mcp:m1": ToolPolicy(ask_mode="never", approver_roles=("ANALYST",))}

    monkeypatch.setattr(tool_policy, "load_tool_policies", allowed)
    reg = registry(merge)
    asyncio.run(apply_tool_policies(reg, {"visibility": "private"}))
    assert reg.tool_policies["mcp_m1"] == ToolPolicy(ask_mode="every_time",
                                                     approver_roles=("ANALYST",))
    assert needs_tool_consent(tool("mcp_m1"), "destructive", thread(),
                              policy=reg.tool_policies["mcp_m1"])
