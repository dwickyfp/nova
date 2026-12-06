"""The shared schema and consent boundary for loop and supervised operations."""

import asyncio

from app.modules.assistant.intelligence import validate_json_arguments
from app.modules.assistant.tools import requires_consent


def validate_tool_invocation(tool, invocation, schema=None):
    return validate_json_arguments(schema or tool.parameters, invocation.arguments)


def needs_tool_consent(tool, classification, thread, *, user=None, policy=None,
                       shared_agent=False, scopes=frozenset()) -> bool:
    """Whether this call waits for the person's approval.

    Without an admin policy (0089) a read call runs and anything else asks.
    With one: "every_time" always asks, "once_per_chat" asks until the tool is
    approved once in this chat, and "never" asks only for a write call on a
    shared agent, which always needs the person asking to approve it.

    ``scopes`` are the call's chat-grant keys (P9). A chat grant covers a
    read-only call under no policy or "once_per_chat"; it never loosens
    "every_time", so it stays under the admin's ceiling.
    """
    if not requires_consent(tool):
        return False
    mode = getattr(policy, "ask_mode", None)
    if mode is None:
        return not thread.consent.covers(classification, user=user, scopes=scopes)
    if mode == "never":
        return bool(shared_agent) and classification != "read_only"
    if mode == "once_per_chat":
        if classification == "read_only" and scopes and scopes <= thread.consent.chat_grants:
            return False
        return tool.name not in thread.consent.approved_tools
    return True


def approver_refusal(policy, user) -> str | None:
    """A reason the person asking may not approve this call, else ``None``."""
    roles = tuple(getattr(policy, "approver_roles", ()) or ())
    if not roles:
        return None
    active = str((user or {}).get("active_role") or "")
    if active in roles:
        return None
    return "Only " + ", ".join(roles) + " can approve this tool. Switch role to approve it."


def remember_approval(tool, thread, policy) -> None:
    if getattr(policy, "ask_mode", None) == "once_per_chat":
        thread.consent.approved_tools.add(tool.name)


async def resolve_tool_consent(
    tool,
    invocation,
    classification,
    thread,
    resolve_consent,
    *,
    timeout_seconds=300,
    user=None,
    policy=None,
    shared_agent=False,
):
    if not needs_tool_consent(tool, classification, thread, user=user, policy=policy,
                              shared_agent=shared_agent):
        return True
    return await asyncio.wait_for(
        resolve_consent(invocation, classification),
        timeout=timeout_seconds,
    )
