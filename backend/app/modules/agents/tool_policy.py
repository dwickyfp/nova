"""Platform tool policy: which tools agents may call and how calls are approved.

A security admin sets one policy per tool (migration 0091, frames 13, 13a
and 13c): whether agents may call it, how a call is approved (every time,
once per chat, or not asked) and which roles may approve it. A tool without a
policy keeps the default: allowed, read tools run without asking and anything
else asks every time.

Each agent run loads the policies once, drops tools an admin turned off from
the registry (so the model is never offered them) and hands the rest to the
consent gate (``app.modules.assistant.tool_gate``). "Don't ask" never skips
approval for a write tool on a shared agent: the person asking must approve
what an agent someone else configured does on their behalf.

An MCP tool its server marks destructive (irreversible) is off until an admin
allows it, and then it asks every time, whatever the policy says.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any, Literal

logger = logging.getLogger(__name__)

AskMode = Literal["every_time", "once_per_chat", "never"]
ASK_MODES: tuple[AskMode, ...] = ("every_time", "once_per_chat", "never")

#: Built-in agent tools that change something outside the answer. Every other
#: built-in tool only reads, under the role of the person asking.
WRITE_BUILTINS = frozenset({
    "schedule_automation", "execute_business_action", "knowledge_propose",
    "investigation_update", "analysis_workspace",
})


@dataclass(frozen=True, slots=True)
class ToolPolicy:
    allowed: bool = True
    ask_mode: AskMode | None = None
    approver_roles: tuple[str, ...] = ()


def tool_key(tool: Any) -> str:
    """``mcp:<tool_id>`` for a connector tool, ``builtin:<name>`` otherwise."""
    record = getattr(tool, "tool", None)
    if isinstance(record, dict) and record.get("tool_id") and str(tool.name).startswith("mcp_"):
        return f"mcp:{record['tool_id']}"
    return f"builtin:{tool.name}"


def irreversible(tool: Any) -> bool:
    """An MCP tool its server marks destructive."""
    record = getattr(tool, "tool", None)
    hints = record.get("annotations") if isinstance(record, dict) else None
    return isinstance(hints, dict) and hints.get("destructiveHint") is True


def policy_from_row(row: dict[str, Any]) -> ToolPolicy:
    mode = row.get("ask_mode")
    return ToolPolicy(
        allowed=bool(row.get("allowed", True)),
        ask_mode=mode if mode in ASK_MODES else "every_time",
        approver_roles=tuple(str(role) for role in row.get("approver_roles") or ()),
    )


async def load_tool_policies() -> dict[str, ToolPolicy]:
    from app.modules.agents.metadata_repository import agent_metadata

    async with agent_metadata(read_only=True) as store:
        rows = await store.tool_policies()
    return {str(row["tool_key"]): policy_from_row(row) for row in rows}


async def apply_tool_policies(registry: Any, agent: dict[str, Any]) -> None:
    """Drop tools an admin turned off and attach the policies to ``registry``.

    When the policies cannot be read, every tool that is not pure asks every
    time for this run: an outage never turns approval off.
    """
    try:
        policies = await load_tool_policies()
    except Exception:  # noqa: BLE001 - fail toward asking, below
        logger.warning("Tool policies unavailable; every call asks this run", exc_info=True)
        registry.tool_policies = {
            name: ToolPolicy(ask_mode="every_time") for name in registry.names()
        }
        registry.shared_agent = True
        return
    attached: dict[str, ToolPolicy] = {}
    for name in list(registry.names()):
        tool = registry.get(name)
        policy = policies.get(tool_key(tool))
        if irreversible(tool):
            if policy is None or not policy.allowed:
                registry.discard(name)
                continue
            policy = ToolPolicy(ask_mode="every_time", approver_roles=policy.approver_roles)
        if policy is None:
            continue
        if not policy.allowed:
            registry.discard(name)
            continue
        attached[name] = policy
    registry.tool_policies = attached
    registry.shared_agent = str(agent.get("visibility") or "private") != "private"
