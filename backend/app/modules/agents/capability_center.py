"""Studio Capabilities: the caller's skills, connectors and memory in one place.

Frames C1–C4 of the LakeStudio design. Everything here runs as the caller:

* **Skills** list the caller's own skills and the platform skills a Studio
  agent may load, each with the caller's on/off switch and how often a chat
  loaded it in the last 30 days (from the caller's run journal under the active
  role). Turning a skill off hides it from the caller's chats only.
* **Connectors** list the administrator-registered connectors and their
  tools. The caller can turn a connector, or one tool, off for their own chats;
  only an active ACCOUNTADMIN adds or changes connectors.
* **Memory** lists every memory the caller keeps under the active role, across
  agents, with where it came from and its scope ("All chats" or "This agent").

The switches are Studio preferences (``studio.*`` keys). No credential, query
result or other user's data is read or returned.
"""

from __future__ import annotations

import logging
import re
from datetime import datetime
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, Field

from app.common import roles
from app.modules.agents.memory import ALL_CHATS_AGENT, MANUAL_SOURCE

logger = logging.getLogger(__name__)

USAGE_DAYS = 30
_SKILL_NAME = re.compile(r'"skill_name"\s*:\s*"([^"\\]{1,128})"')
_TOOL_CALL = re.compile(r'"(?:tool_call_id|part_id)"\s*:\s*"([^"\\]{1,128})"')


class SkillCatalogItem(BaseModel):
    skill_id: str | None = None
    name: str
    description: str
    #: ``mine``: the caller's own; ``builtin``: a platform skill.
    source: Literal["mine", "shared", "builtin"]
    #: The team a shared skill comes from (none until skill sharing exists).
    shared_with: str | None = None
    read_only: bool
    enabled: bool
    #: Chats that loaded the skill in the last 30 days, under the active role.
    used_30d: int


class SkillCatalog(BaseModel):
    skills: list[SkillCatalogItem] = Field(default_factory=list)
    count: int = 0
    usage_days: int = USAGE_DAYS


class ConnectorTool(BaseModel):
    tool_id: str
    name: str
    description: str
    permission: Literal["allow", "never"]


class ConnectorView(BaseModel):
    server_id: str
    name: str
    description: str
    #: ``listed``: chats can use it; ``disabled``: the administrator turned it off.
    status: Literal["listed", "disabled"]
    #: The caller's own switch.
    enabled: bool
    tools: list[ConnectorTool] = Field(default_factory=list)


class ConnectorCatalog(BaseModel):
    connectors: list[ConnectorView] = Field(default_factory=list)
    count: int = 0
    can_manage: bool = False


class MemoryView(BaseModel):
    memory_id: str
    fact: str
    scope: Literal["all_chats", "this_agent"]
    agent_id: str | None = None
    agent_name: str | None = None
    #: ``chat``: saved from a conversation; ``manual``: added by the caller.
    source: Literal["chat", "manual"]
    source_thread_id: str | None = None
    source_title: str | None = None
    shared_definition: bool = False
    created_at: datetime
    updated_at: datetime


class MemoryPage(BaseModel):
    memories: list[MemoryView] = Field(default_factory=list)
    total: int = 0
    offset: int = 0
    limit: int = 50
    enabled: bool = True


class MemorySummary(BaseModel):
    """The composer's quiet indicator and the account menu's "N saved"."""

    count: int = 0
    enabled: bool = True


class MemoryCreate(BaseModel):
    fact: str = Field(min_length=1, max_length=500)
    scope: Literal["all_chats", "this_agent"] = "all_chats"
    agent_id: str | None = Field(default=None, max_length=64)


class MemoryUpdate(BaseModel):
    fact: str = Field(min_length=1, max_length=500)


def count_skill_uses(frames: list[tuple[str, str]]) -> dict[str, int]:
    """Skill loads per skill name, each tool call counted once."""
    seen: set[tuple[str, str, str]] = set()
    counts: dict[str, int] = {}
    for run_id, frame in frames:
        for match in _SKILL_NAME.finditer(frame):
            name = match.group(1)
            call = _TOOL_CALL.search(frame)
            key = (run_id, call.group(1) if call else frame, name)
            if key in seen:
                continue
            seen.add(key)
            counts[name] = counts.get(name, 0) + 1
    return counts


async def skill_usage(user: dict, role: str) -> dict[str, int]:
    from app.modules.agents.metadata_repository import agent_metadata

    try:
        async with agent_metadata(read_only=True) as repo:
            frames = await repo.skill_use_frames(user["username"], role, USAGE_DAYS)
    except Exception as exc:  # noqa: BLE001 - usage is advisory; the list still loads
        logger.warning("Skill usage unavailable: %s", type(exc).__name__)
        return {}
    return count_skill_uses(frames)


async def skill_catalog(user: dict, role: str) -> SkillCatalog:
    from app.modules.agents.repository import agent_repository
    from app.modules.agents.studio_service import studio_service
    from app.modules.assistant.skill_registry import skill_library

    owner = user["username"]
    own = await agent_repository.list_skills(owner_name=owner)
    preferences = await studio_service.get_preferences(user)
    disabled = set(preferences.disabled_skills)
    usage = await skill_usage(user, role)
    items = [
        SkillCatalogItem(
            skill_id=row["skill_id"],
            name=row["name"],
            description=row.get("description") or "",
            source="mine",
            read_only=False,
            enabled=row["name"] not in disabled,
            used_30d=usage.get(row["name"], 0),
        )
        for row in own
        if row.get("source", "user") != "builtin"
    ]
    items.extend(
        SkillCatalogItem(
            name=skill.name,
            description=skill.summary,
            source="builtin",
            read_only=True,
            enabled=skill.name not in disabled,
            used_30d=usage.get(skill.name, 0),
        )
        for skill in skill_library.skills
        if skill.for_agents
    )
    return SkillCatalog(skills=items, count=len(items))


async def connector_catalog(user: dict) -> ConnectorCatalog:
    from app.modules.agents.repository import agent_repository
    from app.modules.agents.studio_service import studio_service
    from app.modules.assistant.security import session_security

    preferences = await studio_service.get_preferences(user)
    off = set(preferences.disabled_connectors)
    servers = await agent_repository.list_mcp_servers(owner_name=INTERNAL_CONNECTOR_OWNER)
    tools = await agent_repository.list_tools(owner_name=INTERNAL_CONNECTOR_OWNER)
    by_server: dict[str, list[ConnectorTool]] = {}
    for tool in tools:
        source = str(tool.get("source") or "")
        if not source.startswith("mcp:") or not tool.get("is_enabled", True):
            continue
        by_server.setdefault(source.split(":", 1)[1], []).append(
            ConnectorTool(
                tool_id=tool["tool_id"],
                name=tool["name"],
                description=tool.get("description") or "",
                permission=preferences.connector_tools.get(tool["tool_id"], "allow"),
            )
        )
    views = [
        ConnectorView(
            server_id=server["server_id"],
            name=server["name"],
            description=server.get("description") or "",
            status="listed" if server.get("is_active") else "disabled",
            enabled=bool(server.get("is_active")) and server["server_id"] not in off,
            tools=sorted(by_server.get(server["server_id"], []), key=lambda tool: tool.name),
        )
        for server in servers
    ]
    return ConnectorCatalog(
        connectors=views,
        count=len(views),
        can_manage=roles.is_account_admin(session_security(user).active_role),
    )


#: The only owner whose connectors exist: registered by an active ACCOUNTADMIN.
INTERNAL_CONNECTOR_OWNER = "__lakespace__"


async def memory_page(user: dict, role: str, *, offset: int, limit: int) -> MemoryPage:
    from app.modules.agents.memory import governed_memories, memory_repository
    from app.modules.agents.repository import agent_repository
    from app.modules.agents.studio_service import studio_service
    from app.modules.assistant.repository import assistant_repository

    owner = user["username"]
    limit = min(max(limit, 1), 100)
    offset = max(offset, 0)
    rows, total = await memory_repository.list_all(
        user_name=owner, role_name=role, limit=limit, offset=offset
    )
    rows = await governed_memories(rows, user)
    agents = {
        agent["agent_id"]: agent.get("name") or ""
        for agent in await agent_repository.list_agents(owner_name=owner)
    }
    titles: dict[str, str] = {}
    for thread_id in {row["source_thread_id"] for row in rows}:
        if not thread_id or thread_id == MANUAL_SOURCE:
            continue
        try:
            thread = await assistant_repository.get_thread(thread_id, user_name=owner)
        except Exception:  # noqa: BLE001 - a missing title only shortens the label
            thread = None
        if thread and thread.get("title"):
            titles[thread_id] = str(thread["title"])
    preferences = await studio_service.get_preferences(user)
    return MemoryPage(
        memories=[memory_view(row, agents, titles) for row in rows],
        total=total,
        offset=offset,
        limit=limit,
        enabled=preferences.memory_enabled,
    )


def memory_view(row: dict, agents: dict[str, str], titles: dict[str, str]) -> MemoryView:
    agent_id = row["agent_id"]
    thread_id = row.get("source_thread_id") or None
    manual = thread_id == MANUAL_SOURCE
    knowledge = row.get("knowledge") or {}
    return MemoryView(
        memory_id=row["memory_id"],
        fact=row["fact"],
        scope="all_chats" if agent_id == ALL_CHATS_AGENT else "this_agent",
        agent_id=None if agent_id == ALL_CHATS_AGENT else agent_id,
        agent_name=None if agent_id == ALL_CHATS_AGENT else agents.get(agent_id),
        source="manual" if manual else "chat",
        source_thread_id=None if manual else thread_id,
        source_title=None if manual else titles.get(thread_id or ""),
        shared_definition=knowledge.get("visibility") == "DOMAIN",
        created_at=row["created_at"],
        updated_at=row["updated_at"],
    )


async def memory_summary(user: dict, role: str) -> MemorySummary:
    from app.modules.agents.memory import memory_repository
    from app.modules.agents.studio_service import studio_service

    preferences = await studio_service.get_preferences(user)
    count = await memory_repository.count_all(user_name=user["username"], role_name=role)
    return MemorySummary(count=count, enabled=preferences.memory_enabled)


async def add_memory(user: dict, role: str, body: MemoryCreate) -> str:
    from app.modules.agents.memory import memory_repository
    from app.modules.agents.repository import agent_repository
    from app.modules.intelligence.contracts import fingerprint

    owner = user["username"]
    fact = " ".join(body.fact.split())
    if body.scope == "this_agent":
        if not body.agent_id or not await agent_repository.get_agent(
            body.agent_id, owner_name=owner
        ):
            raise HTTPException(status_code=404, detail="Agent not found")
        agent_id = body.agent_id
    else:
        agent_id = ALL_CHATS_AGENT
    try:
        return await memory_repository.upsert(
            user_name=owner,
            agent_id=agent_id,
            role_name=role,
            fact_key=fingerprint(["manual", fact.lower()])[:64],
            fact=fact,
            source_quote=fact[:512],
            source_thread_id=MANUAL_SOURCE,
            existing_id=None,
        )
    except ValueError as exc:
        # Credential-shaped text and questions are refused; the text is not echoed.
        raise HTTPException(
            status_code=422,
            detail="Write the memory as one plain statement without passwords, keys or tokens.",
        ) from exc


async def edit_memory(user: dict, role: str, memory_id: str, body: MemoryUpdate) -> None:
    from app.modules.agents.memory import memory_repository

    owner = user["username"]
    row = await memory_repository.find(memory_id, user_name=owner, role_name=role)
    if row is None:
        raise HTTPException(status_code=404, detail="Memory not found")
    await memory_repository.edit(
        memory_id, user_name=owner, agent_id=row["agent_id"], role_name=role, fact=body.fact
    )


async def delete_memory(user: dict, role: str, memory_id: str) -> bool:
    from app.modules.agents.memory import memory_repository

    owner = user["username"]
    row = await memory_repository.find(memory_id, user_name=owner, role_name=role)
    if row is None:
        return False
    return await memory_repository.delete(
        memory_id, user_name=owner, agent_id=row["agent_id"], role_name=role
    )


#: Clearing works in pages; a person with more memories clears again.
CLEAR_LIMIT = 1000


async def clear_memory(user: dict, role: str) -> int:
    """Remove every memory the caller keeps under the active role."""
    from app.modules.agents.memory import memory_repository

    owner = user["username"]
    rows, _total = await memory_repository.list_all(
        user_name=owner, role_name=role, limit=500, offset=0
    )
    removed = 0
    while rows and removed < CLEAR_LIMIT:
        before = removed
        for row in rows:
            if await memory_repository.delete(
                row["memory_id"], user_name=owner, agent_id=row["agent_id"], role_name=role
            ):
                removed += 1
        if removed == before:
            break
        rows, _total = await memory_repository.list_all(
            user_name=owner, role_name=role, limit=500, offset=0
        )
    return removed


__all__ = [
    "ConnectorCatalog",
    "MemoryCreate",
    "MemoryPage",
    "MemorySummary",
    "MemoryUpdate",
    "SkillCatalog",
    "add_memory",
    "clear_memory",
    "connector_catalog",
    "count_skill_uses",
    "delete_memory",
    "edit_memory",
    "memory_page",
    "memory_summary",
    "skill_catalog",
]
