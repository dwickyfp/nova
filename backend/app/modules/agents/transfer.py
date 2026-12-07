"""Give an agent to another person (frame 10d, Transfer ownership).

Only the owner, or a security admin, transfers an agent. A transfer never
widens access: the recipient's own roles must already reach every source the
agent reads (the gateway, the same check Verify Access uses), and anything that
belongs to the current owner alone (their custom tools, MCP servers and
skills not shared with one of the recipient's roles) or that cannot be
checked for another person refuses the transfer by name. The recipient is
looked up in the user service that is active now. The move itself is one
PostgreSQL function (0089) that runs from the configuration revision this
check read, so a concurrent edit refuses.
"""

from __future__ import annotations

from dataclasses import dataclass

from fastapi import HTTPException

from app.common.audit import write_audit_log
from app.modules.access_control.security_context import SecurityContext

_REQUIRED = {"table": "SELECT", "database": "USAGE", "function": "EXECUTE"}


@dataclass(frozen=True, slots=True)
class Gap:
    kind: str
    name: str

    def __str__(self) -> str:
        return f"{self.kind.replace('_', ' ')} {self.name}"


async def _recipient_roles(recipient: str) -> list[str]:
    from app.modules.users.service import user_service

    for person in await user_service.list_users():
        if str(person.get("username") or "") == recipient:
            return [str(role) for role in person.get("roles") or [] if role]
    raise HTTPException(400, f"No user is named {recipient}")


async def _owner_only(agent: dict, caller: str, roles: list[str]) -> list[Gap]:
    """Tools and skills the recipient could not use after the transfer.

    Custom tools and MCP servers belong to their owner. A personal skill moves
    only when it is shared with one of the recipient's roles (0090); built-in
    skills are everyone's.
    """
    from app.modules.agents.registry import KNOWN_TOOLS
    from app.modules.agents.repository import agent_repository
    from app.modules.assistant.skill_registry import skill_library

    gaps = [Gap("tool", str(tool)) for tool in agent.get("default_tools") or []
            if tool not in KNOWN_TOOLS]
    skills = {str(name) for name in (*(agent.get("default_skills") or []),
                                     *(agent.get("discoverable_skills") or []))
              if skill_library.get(str(name)) is None}
    if skills:
        reachable: set[str] = set()
        if agent.get("owner_name") == caller:
            own = {row["skill_id"]: row["name"]
                   for row in await agent_repository.list_skills(owner_name=caller)
                   if row["name"] in skills}
            shared = await agent_repository.skill_roles(list(own))
            reachable = {name for skill_id, name in own.items()
                         if set(shared.get(skill_id, [])) & set(roles)}
        gaps.extend(Gap("skill", name) for name in sorted(skills - reachable))
    return gaps


async def _unreachable(agent: dict, roles: list[str], recipient: str) -> list[Gap]:
    from app.modules.access_control.service import access_control_service
    from app.modules.agents.access import resolve_agent_dependencies

    gaps: list[Gap] = []
    for kind, name in await resolve_agent_dependencies(agent):
        if kind == "semantic_view":
            continue  # its tables are listed as their own dependencies
        if kind not in _REQUIRED:
            gaps.append(Gap(kind, name))  # cannot be checked for another person
            continue
        resource = f"{name}.*" if kind == "database" else name
        granted = False
        for role in roles:
            effective = await access_control_service.effective_access(
                principal=recipient, active_role=role, resource=resource)
            privileges = {str(v).upper() for v in effective.get("object_access", [])}
            if _REQUIRED[kind] in privileges or "ALL" in privileges:
                granted = True
                break
        if not granted:
            gaps.append(Gap(kind, name))
    return gaps


async def transfer_agent(agent_id: str, recipient: str, user: dict) -> dict:
    """Move the agent to ``recipient`` and return the stored agent."""
    from app.modules.agents.metadata_repository import agent_metadata

    recipient = recipient.strip()
    if not recipient:
        raise HTTPException(400, "Name the person who receives the agent")
    security = SecurityContext.from_session(user)
    async with agent_metadata(read_only=True) as store:
        agent = await store.transfer_subject(agent_id)
    if agent is None:
        raise HTTPException(404, "Agent not found")
    owner = str(agent["owner_name"])
    if recipient == owner:
        raise HTTPException(400, f"{recipient} already owns this agent")
    roles = await _recipient_roles(recipient)
    gaps = await _owner_only(agent, security.principal, roles)
    gaps += await _unreachable(agent, roles, recipient)
    if gaps:
        named = ", ".join(str(gap) for gap in gaps[:6])
        more = f" and {len(gaps) - 6} more" if len(gaps) > 6 else ""
        raise HTTPException(
            409, f"{recipient}'s roles do not reach everything this agent uses: {named}{more}. "
                 "A transfer never widens access.")
    async with agent_metadata() as store:
        revision = await store.transfer_agent(
            agent_id, recipient, expected_config_revision=agent.get("config_revision"))
    await write_audit_log(
        event_type="AGENT",
        action="TRANSFER_OWNERSHIP",
        object_type="AGENT",
        object_name=agent_id,
        sql_text=f"from {owner} to {recipient}",
        user_name=security.principal,
        status="SUCCESS",
        session_id=user.get("session_id"),
        active_role=security.active_role,
    )
    return {"agent_id": agent_id, "owner_name": recipient, "previous_owner": owner,
            "config_revision": revision}
