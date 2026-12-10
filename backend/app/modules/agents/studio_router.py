"""LakeStudio + registry API router.

Mounted at ``/api/v1/agents`` alongside the agent CRUD router. Grouped here:
the Skill Registry, the Tools Registry (builtin + MCP), and the standalone
Studio's Settings/Capabilities.

  GET    /studio/settings                 → identity + preferences
  PATCH  /studio/settings                 → update preferences
  GET    /studio/capabilities             → agents, skills, tools for the sidebar
  GET    /tools                           → list tools (builtin seeded + MCP)
  POST   /tools                           → register a tool by hand
  PATCH  /tools/{tool_id}                 → enable/disable
  DELETE /tools/{tool_id}                 → delete a non-builtin tool
  GET    /mcp-servers                     → list MCP servers
  POST   /mcp-servers                     → add a server
  PATCH  /mcp-servers/{server_id}         → update
  DELETE /mcp-servers/{server_id}         → delete (and its tools)
  POST   /mcp-servers/{server_id}/discover→ connect and register tools

Every route requires ``get_current_user``. Personal tools are owner-scoped;
platform MCP connectors are managed by the active ACCOUNTADMIN role.
"""

# ruff: noqa: B008 — `Depends(...)` is FastAPI's DI idiom in this codebase.

from __future__ import annotations

import asyncio
import json
import logging
import re
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from app.common import roles
from app.common.audit import write_audit_log
from app.common.crypto import EncryptionError, encrypt
from app.common.responses import SanitizingJSONResponse
from app.core.deps import get_current_user
from app.core.metadata_db import MetadataPermissionDenied
from app.core.metadata_scope import metadata_transaction
from app.modules.agents import (
    capability_center,
    mcp_client,
    mcp_oauth,
    observability,
    tool_catalog,
)
from app.modules.agents.access import access_fingerprint, has_verified_access
from app.modules.agents.artifact_repository import artifact_repository
from app.modules.agents.personal_skills import (
    SkillDocumentRequest,
    parse_skill_document,
    save_skill,
)
from app.modules.agents.repository import agent_repository
from app.modules.agents.schemas import (
    AccessCheckItem,
    AccessCheckResponse,
    AgentRoleAddRequest,
    AgentRoleListResponse,
    AgentRoleView,
    AgentView,
    CustomToolCreateRequest,
    CustomToolListResponse,
    CustomToolUpdateRequest,
    CustomToolView,
    McpDiscoverResponse,
    McpOAuthCallbackRequest,
    McpOAuthCallbackResponse,
    McpOAuthConnection,
    McpOAuthProbeRequest,
    McpOAuthProbeResponse,
    McpOAuthStartResponse,
    McpServerCreateRequest,
    McpServerListResponse,
    McpServerUpdateRequest,
    McpServerView,
    McpSignInRequest,
    SkillListResponse,
    SkillView,
    ToolCreateRequest,
    ToolListResponse,
    ToolToggleRequest,
    ToolView,
)
from app.modules.agents.sharing import ShareCreate
from app.modules.agents.studio_schemas import (
    AccessCheckRequest,
    DashboardComputeRequest,
    RoleListResponse,
    SessionListResponse,
    SessionView,
    StudioCapabilities,
    StudioPreferences,
    StudioPreferencesUpdate,
    StudioSettingsResponse,
    ThreadTraceResponse,
    UsageSummary,
)
from app.modules.agents.studio_service import studio_service
from app.modules.agents.tools.custom_tool import validate_custom_tool_definition
from app.modules.assistant.security import session_security
from app.modules.query.service import query_service

logger = logging.getLogger(__name__)

router = APIRouter()


# ── Studio settings ────────────────────────────────────────────


@router.get("/studio/settings", response_model=StudioSettingsResponse)
async def get_studio_settings(user: dict = Depends(get_current_user)):
    """Identity (username, roles, warehouses) plus Studio preferences."""
    return await studio_service.settings(user)


@router.patch("/studio/settings", response_model=StudioPreferences)
async def update_studio_settings(
    body: StudioPreferencesUpdate,
    user: dict = Depends(get_current_user),
):
    try:
        return await studio_service.update_preferences(
            user, body.model_dump(exclude_unset=True)
        )
    except MetadataPermissionDenied as exc:
        # The Capabilities switches are new preference keys; until the metadata
        # update that admits them is applied, saving one is refused by RLS.
        raise HTTPException(
            503, "This setting cannot be saved yet. Ask your administrator to update LakeSpace."
        ) from exc


async def _verified_agents(agents: list[dict], *, role: str, user: dict) -> list[dict]:
    """Agents the caller may use, checked again on every request.

    Each agent's check is independent, so a few run at a time. A caller served
    by one delegated connection is checked in order, since its statements
    cannot overlap. The first failing check still decides, in list order.
    """
    from app.modules.query.service import delegated_connection_for

    if delegated_connection_for(user["username"]) is not None:
        return [a for a in agents if await has_verified_access(a, role_name=role, user=user)]
    limit = asyncio.Semaphore(2)

    async def check(agent: dict) -> bool:
        async with limit:
            return await has_verified_access(agent, role_name=role, user=user)

    results = await asyncio.gather(*(check(a) for a in agents), return_exceptions=True)
    for result in results:
        if isinstance(result, BaseException):
            raise result
    return [agent for agent, allowed in zip(agents, results, strict=True) if allowed is True]


@router.get("/studio/capabilities", response_model=StudioCapabilities)
async def get_studio_capabilities(user: dict = Depends(get_current_user)):
    """What the caller can use, for the Studio Capabilities view."""
    owner = user["username"]
    agents = await agent_repository.list_agents(owner_name=owner)
    role = session_security(user).active_role
    agents = await _verified_agents(agents, role=role, user=user)
    skills = await agent_repository.list_skills(owner_name=owner)
    await _seed_builtin_tools(owner)
    tools = await _visible_registry_tools(owner)
    return StudioCapabilities(
        runtime=studio_service.runtime_capabilities(),
        agents=[
            {"name": a["name"], "description": a["description"], "agent_id": a["agent_id"]}
            for a in agents
        ],
        skills=[
            {
                "name": s["name"],
                "description": s["description"],
                "source": "user",
            }
            for s in skills
        ],
        tools=[
            {
                "name": t["name"],
                "description": t["description"],
                "source": t["source"],
                "is_enabled": t["is_enabled"],
            }
            for t in tools
        ],
        connectors=[
            {
                "server_id": s["server_id"],
                "name": s["name"],
                "description": s["description"],
                "is_active": s["is_active"],
                "last_status": s.get("last_status"),
            }
            for s in await agent_repository.list_mcp_servers(owner_name=INTERNAL_CONNECTOR_OWNER)
        ],
    )


@router.get("/studio/skills", response_model=SkillListResponse)
async def list_personal_skills(user: dict = Depends(get_current_user)):
    rows = await agent_repository.list_skills(owner_name=user["username"])
    return SkillListResponse(skills=[SkillView(**row) for row in rows], count=len(rows))


@router.post("/studio/skill-author", response_model=AgentView)
async def ensure_skill_author(user: dict = Depends(get_current_user)):
    from app.modules.agents.skill_author import skill_author_config

    return AgentView(**skill_author_config(user["username"]))


@router.post("/studio/skills", response_model=SkillView, status_code=201)
async def upload_personal_skill(body: SkillDocumentRequest, user: dict = Depends(get_current_user)):
    from app.modules.agents.personal_skills import check_files

    try:
        fields = parse_skill_document(body.document)
        files = check_files(body.document, body.files)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return SkillView(**await save_skill(fields, user=user, files=files))


@router.post("/studio/skills/verify")
async def verify_personal_skill(
    body: SkillDocumentRequest, user: dict = Depends(get_current_user)
) -> dict[str, object]:
    from app.modules.agents.personal_skills import check_files
    from app.modules.assistant.skill_registry import skill_library

    try:
        fields = parse_skill_document(body.document)
        check_files(body.document, body.files)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    if skill_library.get(fields["name"]):
        raise HTTPException(409, "That name is reserved by a built-in skill.")
    existing = await agent_repository.list_skills(owner_name=user["username"])
    if any(row["name"] == fields["name"] for row in existing):
        raise HTTPException(409, "You already have a skill with this name.")
    from app.modules.agents.personal_skills import verify_checks

    role = session_security(user).active_role
    return {
        "name": fields["name"],
        "description": fields["description"],
        "checks": await verify_checks(fields, user, role),
    }


@router.put("/studio/skills/{skill_id}", response_model=SkillView)
async def update_personal_skill(
    skill_id: str, body: SkillDocumentRequest, user: dict = Depends(get_current_user)
):
    from app.modules.agents.personal_skills import check_files

    try:
        fields = parse_skill_document(body.document)
        files = check_files(body.document, body.files)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return SkillView(**await save_skill(fields, user=user, skill_id=skill_id, files=files))


# ── Studio Capabilities (C1–C4): skills, connectors, memory ───────────────


@router.get("/studio/capabilities/skills", response_model=capability_center.SkillCatalog)
async def capability_skills(user: dict = Depends(get_current_user)):
    """The caller's skills and the built-in skills, with their switch and 30-day use."""
    return await capability_center.skill_catalog(user, session_security(user).active_role)


@router.get(
    "/studio/capabilities/connectors", response_model=capability_center.ConnectorCatalog
)
async def capability_connectors(user: dict = Depends(get_current_user)):
    """Administrator-registered connectors, their tools and the caller's switches."""
    return await capability_center.connector_catalog(user)


@router.get("/studio/memories", response_model=capability_center.MemoryPage)
async def list_studio_memories(
    offset: int = 0, limit: int = 50, user: dict = Depends(get_current_user)
):
    """Every memory the caller keeps under the active role, across agents."""
    return await capability_center.memory_page(
        user, session_security(user).active_role, offset=offset, limit=limit
    )


@router.get("/studio/memories/summary", response_model=capability_center.MemorySummary)
async def studio_memory_summary(user: dict = Depends(get_current_user)):
    """How many things Astro remembers, and whether chats use memory."""
    return await capability_center.memory_summary(user, session_security(user).active_role)


@router.post("/studio/memories", status_code=201)
async def add_studio_memory(
    body: capability_center.MemoryCreate, user: dict = Depends(get_current_user)
) -> dict[str, str]:
    memory_id = await capability_center.add_memory(
        user, session_security(user).active_role, body
    )
    await _audit_memory(user, "CREATE", memory_id)
    return {"memory_id": memory_id}


@router.patch("/studio/memories/{memory_id}", status_code=204)
async def edit_studio_memory(
    memory_id: str,
    body: capability_center.MemoryUpdate,
    user: dict = Depends(get_current_user),
) -> None:
    await capability_center.edit_memory(user, session_security(user).active_role, memory_id, body)
    await _audit_memory(user, "UPDATE", memory_id)


@router.delete("/studio/memories/{memory_id}", status_code=204)
async def delete_studio_memory(memory_id: str, user: dict = Depends(get_current_user)) -> None:
    if not await capability_center.delete_memory(
        user, session_security(user).active_role, memory_id
    ):
        raise HTTPException(404, "Memory not found")
    await _audit_memory(user, "DELETE", memory_id)


@router.delete("/studio/memories")
async def clear_studio_memories(user: dict = Depends(get_current_user)) -> dict[str, int]:
    """Clear all memory: every memory under the active role, in every chat and agent."""
    role = session_security(user).active_role
    removed = await capability_center.clear_memory(user, role)
    await _audit_memory(user, "DELETE_ALL", role)
    return {"removed": removed}


async def _audit_memory(user: dict, action: str, object_name: str) -> None:
    await write_audit_log(
        event_type="AGENT_MEMORY",
        user_name=user["username"],
        action=action,
        object_type="AGENT_MEMORY",
        object_name=object_name,
        status="SUCCESS",
        session_id=user.get("session_id"),
        active_role=user.get("active_role"),
    )


def _current_role(user: dict) -> str | None:
    """Use only a role granted to the current authenticated session."""
    granted = user.get("roles") or []
    active = user.get("active_role")
    if active and active in granted:
        return active
    return None


# ── Tools Registry ─────────────────────────────────────────────


async def _seed_builtin_tools(owner: str) -> None:
    """Ensure the builtin catalog exists for ``owner`` (idempotent).

    Only a missing builtin, or one whose description or schema changed in a
    release, is written. Reads stay a single query, and a builtin the owner
    switched off keeps its switch.
    """
    stored = {
        tool["name"]: tool
        for tool in await agent_repository.list_tools(owner_name=owner)
        if tool["source"] == "builtin"
    }
    for row in tool_catalog.builtin_rows():
        current = stored.get(row["name"])
        if current is None:
            await agent_repository.upsert_tool(owner_name=owner, fields=row)
        elif (current["description"], current["input_schema"]) != (
            row["description"],
            row["input_schema"],
        ):
            await agent_repository.upsert_tool(
                owner_name=owner, fields={**row, "is_enabled": current["is_enabled"]}
            )


@router.get("/tools", response_model=ToolListResponse)
async def list_tools(user: dict = Depends(get_current_user)):
    await _seed_builtin_tools(user["username"])
    tools = await _visible_registry_tools(user["username"])
    views = [ToolView(**t) for t in tools]
    return ToolListResponse(tools=views, count=len(views))


class ToolPolicyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    allowed: bool = True
    ask_mode: Literal["every_time", "once_per_chat", "never"] = "every_time"
    approver_roles: list[Annotated[str, Field(pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")]] = (
        Field(default_factory=list, max_length=16))


_TOOL_KEY = re.compile(r"^(builtin:[a-z_][a-z0-9_]{0,63}|mcp:[A-Za-z0-9_-]{1,64})$")


@router.get("/tool-policies")
async def list_tool_policies(user: dict = Depends(get_current_user)):
    """Every tool's approval policy, each built-in tool's effect, and for a
    security admin the calls, errors and selecting agents of the last 7 days."""
    from app.modules.agents.tool_policy import WRITE_BUILTINS
    from app.modules.catalog.access import is_security_admin

    async with metadata_transaction(session_security(user), read_only=True):
        policies = await agent_repository.tool_policies()
        stats = await agent_repository.tool_usage_stats() if is_security_admin(user) else None
    builtins = [
        {"name": row["name"], "description": row["description"],
         "effect": "write" if row["name"] in WRITE_BUILTINS else "read"}
        for row in tool_catalog.builtin_rows()
    ]
    return {"policies": policies, "builtins": builtins, "stats": stats}


@router.put("/tool-policies/{tool_key}")
async def set_tool_policy(tool_key: str, body: ToolPolicyRequest,
                          user: dict = Depends(get_current_user)):
    """Set one tool's policy: security admins only, audited."""
    if not _TOOL_KEY.fullmatch(tool_key):
        raise HTTPException(422, "Unknown tool")
    try:
        async with metadata_transaction(session_security(user)):
            saved = await agent_repository.set_tool_policy(
                tool_key, allowed=body.allowed, ask_mode=body.ask_mode,
                approver_roles=list(dict.fromkeys(body.approver_roles)))
    except MetadataPermissionDenied:
        await write_audit_log(event_type="TOOL_POLICY", user_name=user["username"],
                              action="set", object_type="TOOL", object_name=tool_key,
                              status="DENIED", decision="denied",
                              active_role=user.get("active_role"))
        raise HTTPException(403, "Only a security admin sets tool policies") from None
    await write_audit_log(
        event_type="TOOL_POLICY", user_name=user["username"],
        action="allow" if body.allowed else "disallow",
        object_type="TOOL", object_name=tool_key, status="SUCCESS",
        active_role=user.get("active_role"),
        decision=f"{body.ask_mode}; approvers: {', '.join(body.approver_roles) or 'any'}"[:256],
    )
    return saved


async def _visible_registry_tools(owner: str) -> list[dict]:
    personal = await agent_repository.list_tools(owner_name=owner)
    if owner == INTERNAL_CONNECTOR_OWNER:
        return [tool for tool in personal if tool["source"].startswith("mcp:")]
    shared = await agent_repository.list_tools(owner_name=INTERNAL_CONNECTOR_OWNER)
    return personal + [tool for tool in shared if tool["source"].startswith("mcp:")]


async def _tool_for_mutation(tool_id: str, user: dict) -> dict:
    tool = await agent_repository.get_tool(tool_id, owner_name=user["username"])
    if tool is None:
        tool = await agent_repository.get_tool(tool_id, owner_name=INTERNAL_CONNECTOR_OWNER)
    if tool is None:
        raise HTTPException(status_code=404, detail="Tool not found")
    if tool["owner_name"] == INTERNAL_CONNECTOR_OWNER:
        if not tool["source"].startswith("mcp:"):
            raise HTTPException(status_code=404, detail="Tool not found")
        _require_connector_admin(user)
    return tool


@router.post("/tools", response_model=ToolView, status_code=201)
async def create_tool(
    body: ToolCreateRequest,
    user: dict = Depends(get_current_user),
):
    created = await agent_repository.upsert_tool(
        owner_name=user["username"], fields=body.model_dump()
    )
    return ToolView(**created)


@router.patch("/tools/{tool_id}", response_model=ToolView)
async def toggle_tool(
    tool_id: str,
    body: ToolToggleRequest,
    user: dict = Depends(get_current_user),
):
    tool = await _tool_for_mutation(tool_id, user)
    updated = await agent_repository.set_tool_enabled(
        tool_id, owner_name=tool["owner_name"], enabled=body.is_enabled
    )
    if updated is None:
        raise HTTPException(status_code=404, detail="Tool not found")
    if tool["owner_name"] == INTERNAL_CONNECTOR_OWNER:
        await _audit_tool_change(user, tool_id, body.is_enabled)
    return ToolView(**updated)


@router.delete("/tools/{tool_id}", status_code=204)
async def delete_tool(tool_id: str, user: dict = Depends(get_current_user)):
    tool = await _tool_for_mutation(tool_id, user)
    if tool["source"] == "builtin":
        raise HTTPException(
            status_code=409,
            detail="Builtin tools cannot be deleted; disable them instead.",
        )
    # A tool with no delete method: disable it. Kept simple and safe.
    await agent_repository.set_tool_enabled(tool_id, owner_name=tool["owner_name"], enabled=False)
    if tool["owner_name"] == INTERNAL_CONNECTOR_OWNER:
        await _audit_tool_change(user, tool_id, False)
    return None


async def _audit_tool_change(user: dict, tool_id: str, enabled: bool) -> None:
    await write_audit_log(
        event_type="MCP_TOOL_CONFIG", user_name=user["username"],
        action="ENABLE" if enabled else "DISABLE", object_type="MCP_TOOL",
        object_name=tool_id, status="SUCCESS", session_id=user.get("session_id"),
        active_role=user.get("active_role"),
    )


# ── MCP servers ────────────────────────────────────────────────

INTERNAL_CONNECTOR_OWNER = "__lakespace__"


def _require_connector_admin(user: dict) -> None:
    if not roles.is_account_admin(user.get("active_role")):
        raise HTTPException(403, "MCP connectors require the active ACCOUNTADMIN role.")


async def _audit_connector(
    user: dict, action: str, server_id: str, status: str = "SUCCESS"
) -> None:
    await write_audit_log(
        event_type="MCP_CONNECTOR",
        user_name=user["username"],
        action=action,
        object_type="MCP_CONNECTOR",
        object_name=server_id,
        status=status,
        session_id=user.get("session_id"),
    )


_MAX_AUTH_HEADERS = 8
#: The stored-registration rule the metadata trigger enforces; checked here
#: first so the administrator gets a plain message instead of a constraint error.
_ENDPOINT_URL = re.compile(r"^https?://[^/@?#]+(/[^@]*)?$")


def _check_registration(transport: str, endpoint: str | None, command: str | None) -> None:
    """Refuse a registration the metadata store would reject, with a plain reason."""
    if transport == "stdio":
        if not (command or "").strip():
            raise HTTPException(422, "Enter the command that starts the stdio server.")
        return
    if not _ENDPOINT_URL.fullmatch(endpoint or ""):
        raise HTTPException(
            422,
            "Enter the endpoint as an http:// or https:// address, for example "
            "https://tools.example.com/mcp. Put a key or token in Auth headers, "
            "not in the address.",
        )


_HEADER_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,63}")
#: Headers LakeSpace sets itself for the MCP exchange; a connector cannot override them.
_RESERVED_HEADERS = frozenset({
    "accept", "connection", "content-length", "content-type", "cookie", "host",
    "mcp-protocol-version", "mcp-session-id", "transfer-encoding", "upgrade",
})


def _encrypted_auth_headers(headers: dict[str, str]) -> dict[str, object]:
    """Validate write-only auth headers and return the encrypted columns.

    Messages name the rule, never a value. An encryption failure refuses the
    request: a header is never stored in the clear.
    """
    if len(headers) > _MAX_AUTH_HEADERS:
        raise HTTPException(422, f"Add at most {_MAX_AUTH_HEADERS} auth headers.")
    seen: set[str] = set()
    clean: dict[str, str] = {}
    for name, value in headers.items():
        name = name.strip()
        if not _HEADER_NAME.fullmatch(name) or name.lower() in _RESERVED_HEADERS:
            raise HTTPException(
                422,
                "Use a header name of letters, numbers and hyphens that LakeSpace does not set "
                "itself (for example Authorization or X-Api-Key).",
            )
        if name.lower() in seen:
            raise HTTPException(422, "Each auth header can be set once.")
        if not value or len(value) > 4096 or any(c in value for c in "\r\n\x00"):
            raise HTTPException(
                422, f"The value of {name} must be 1 to 4096 characters on one line."
            )
        seen.add(name.lower())
        clean[name] = value
    if not clean:
        return {"auth_headers": None, "auth_header_names": []}
    try:
        ciphertext = encrypt(json.dumps(clean))
    except EncryptionError as exc:
        raise HTTPException(503, "Auth headers cannot be stored securely right now.") from exc
    return {"auth_headers": ciphertext, "auth_header_names": sorted(clean, key=str.lower)}


async def _signed_in_servers() -> set[str]:
    try:
        return {row["server_id"] for row in await agent_repository.mcp_oauth_connections()}
    except Exception:  # noqa: BLE001 - status only; a call still checks the sign-in
        logger.warning("Could not read MCP sign-ins")
        return set()


def _server_view(server: dict, user: dict, signed_in: set[str] | None = None) -> McpServerView:
    """The view of a server: administrators see its setup, everyone their own sign-in."""
    admin = roles.is_account_admin(user.get("active_role"))
    shown = dict(server)
    if not admin:
        shown.update(endpoint=None, command=None, args=[], auth_header_names=[])
    shown["oauth"] = mcp_oauth.public_config(server) if admin else None
    shown["signed_in"] = (
        server["server_id"] in signed_in
        if server.get("auth_mode") == "oauth" and signed_in is not None else None
    )
    return McpServerView(**shown)


@router.get("/mcp-servers", response_model=McpServerListResponse)
async def list_mcp_servers(user: dict = Depends(get_current_user)):
    servers = await agent_repository.list_mcp_servers(owner_name=INTERNAL_CONNECTOR_OWNER)
    signed_in = (
        await _signed_in_servers() if any(s.get("auth_mode") == "oauth" for s in servers)
        else set()
    )
    views = [_server_view(s, user, signed_in) for s in servers]
    return McpServerListResponse(servers=views, count=len(views))


@router.post("/mcp-servers", response_model=McpServerView, status_code=201)
async def create_mcp_server(
    body: McpServerCreateRequest,
    user: dict = Depends(get_current_user),
):
    _require_connector_admin(user)
    _check_registration(body.transport, body.endpoint, body.command)
    fields = body.model_dump(exclude={"auth_headers"})
    if body.auth_headers:
        fields.update(_encrypted_auth_headers(body.auth_headers))
    created = await agent_repository.create_mcp_server(
        owner_name=INTERNAL_CONNECTOR_OWNER, fields=fields
    )
    await _audit_connector(user, "CREATE", created["server_id"])
    return _server_view(created, user)


async def _require_server(server_id: str, owner: str) -> dict:
    server = await agent_repository.get_mcp_server(server_id, owner_name=owner)
    if server is None:
        raise HTTPException(status_code=404, detail="MCP server not found")
    return server


@router.patch("/mcp-servers/{server_id}", response_model=McpServerView)
async def update_mcp_server(
    server_id: str,
    body: McpServerUpdateRequest,
    user: dict = Depends(get_current_user),
):
    _require_connector_admin(user)
    stored = await _require_server(server_id, INTERNAL_CONNECTOR_OWNER)
    fields = body.model_dump(exclude_unset=True, exclude={"auth_headers"})
    if {"transport", "endpoint", "command"} & fields.keys():
        merged = {**stored, **fields}
        _check_registration(
            str(merged.get("transport") or "http"), merged.get("endpoint"), merged.get("command")
        )
    if body.auth_headers is not None:
        fields.update(_encrypted_auth_headers(body.auth_headers))
    updated = await agent_repository.update_mcp_server(
        server_id, owner_name=INTERNAL_CONNECTOR_OWNER, fields=fields
    )
    if updated is None:
        raise HTTPException(status_code=404, detail="MCP server not found")
    await _audit_connector(user, "UPDATE", server_id)
    return _server_view(updated, user)


@router.delete("/mcp-servers/{server_id}", status_code=204)
async def delete_mcp_server(server_id: str, user: dict = Depends(get_current_user)):
    _require_connector_admin(user)
    if not await agent_repository.delete_mcp_server(server_id, owner_name=INTERNAL_CONNECTOR_OWNER):
        raise HTTPException(status_code=404, detail="MCP server not found")
    await _audit_connector(user, "DELETE", server_id)
    return None


@router.post("/mcp-servers/{server_id}/discover", response_model=McpDiscoverResponse)
async def discover_mcp_server(
    server_id: str,
    user: dict = Depends(get_current_user),
):
    """Connect to the server and register the tools it exposes.

    Discovery records each tool's description, schema and the server's
    annotation hints (information only). LakeSpace does not start stdio servers.
    """
    _require_connector_admin(user)
    owner = INTERNAL_CONNECTOR_OWNER
    server = await _require_server(server_id, owner)

    try:
        person_auth = None
        if server.get("auth_mode") == "oauth":
            try:
                person_auth = await mcp_oauth.authorization(server, agent_repository)
            except mcp_oauth.OAuthError as exc:
                raise mcp_client.McpError(str(exc)) from None
        discovered = await mcp_client.list_tools(server, person_auth=person_auth)
    except mcp_client.McpError as exc:
        await agent_repository.update_mcp_server(
            server_id, owner_name=owner, fields={"last_status": "error"}
        )
        await _audit_connector(user, "DISCOVER", server_id, "FAILED")
        return McpDiscoverResponse(ok=False, status="error", error=str(exc))

    source = f"mcp:{server_id}"
    # Rediscovery refreshes descriptions, schemas and hints but keeps an
    # administrator's on/off switch; a tool the server no longer offers is
    # switched off, not left callable.
    known = {
        tool["name"]: tool
        for tool in await agent_repository.list_tools(owner_name=owner)
        if tool["source"] == source
    }
    offered = {tool["name"] for tool in discovered}
    for tool in discovered:
        current = known.get(tool["name"])
        await agent_repository.upsert_tool(
            owner_name=owner,
            fields={
                "name": tool["name"],
                "description": tool["description"],
                "source": source,
                "input_schema": tool["input_schema"],
                "is_enabled": True if current is None else bool(current["is_enabled"]),
                "annotations": tool.get("annotations") or {},
            },
        )
    for name, tool in known.items():
        if name not in offered and tool["is_enabled"]:
            await agent_repository.set_tool_enabled(
                tool["tool_id"], owner_name=owner, enabled=False
            )
    await agent_repository.update_mcp_server(
        server_id, owner_name=owner, fields={"last_status": "connected"}
    )
    await _audit_connector(user, "DISCOVER", server_id)
    return McpDiscoverResponse(ok=True, status="connected", tools_discovered=len(discovered))


# ── MCP sign-in (0093) ─────────────────────────────────────────
#
# Administrators choose how each server is signed in to. With OAuth each person
# signs in for themselves; tokens stay encrypted in the metadata store and are
# never part of a response, a log line or an error.


async def _audit_sign_in(user: dict, action: str, server_id: str, status: str = "SUCCESS",
                         detail: str | None = None) -> None:
    await write_audit_log(
        event_type="MCP_SIGN_IN",
        user_name=user["username"],
        action=action,
        object_type="MCP_CONNECTOR",
        object_name=server_id,
        status=status,
        session_id=user.get("session_id"),
        active_role=user.get("active_role"),
        error_message=detail if status == "FAILED" else None,
        decision=detail if status != "FAILED" else None,
    )


@router.post("/mcp-servers/oauth/probe", response_model=McpOAuthProbeResponse)
async def probe_mcp_oauth(body: McpOAuthProbeRequest, user: dict = Depends(get_current_user)):
    """Whether an endpoint offers OAuth sign-in, and whether LakeSpace can register itself."""
    _require_connector_admin(user)
    _check_registration("http", body.endpoint, None)
    try:
        found = await mcp_oauth.discover(body.endpoint)
    except mcp_oauth.OAuthError as exc:
        return McpOAuthProbeResponse(ok=False, error=str(exc))
    return McpOAuthProbeResponse(
        ok=True, issuer=found["issuer"],
        dynamic_registration=bool(found.get("registration_endpoint")),
        scopes_supported=found.get("scopes_supported") or [])


@router.put("/mcp-servers/{server_id}/sign-in", response_model=McpServerView)
async def set_mcp_sign_in(
    server_id: str, body: McpSignInRequest, request: Request,
    user: dict = Depends(get_current_user),
):
    """Choose no sign-in, one shared token, or OAuth for each person."""
    _require_connector_admin(user)
    server = await _require_server(server_id, INTERNAL_CONNECTOR_OWNER)
    fields: dict[str, object] = {"auth_mode": body.mode}
    if body.mode == "token":
        if body.auth_headers is not None:
            fields.update(_encrypted_auth_headers(body.auth_headers))
        fields.update(oauth_config=None, oauth_client_secret=None)
    elif body.mode == "none":
        fields.update(auth_headers=None, auth_header_names=[], oauth_config=None,
                      oauth_client_secret=None)
    else:
        if (server.get("transport") or "http") != "http":
            raise HTTPException(422, "OAuth sign-in needs an HTTP (Streamable) server.")
        try:
            redirect_uri = mcp_oauth.check_redirect_uri(
                body.redirect_uri or "", request.headers.get("origin"))
            fields.update(await mcp_oauth.configure(
                server, redirect_uri=redirect_uri, client_id=body.client_id,
                client_secret=body.client_secret, scopes=body.scopes,
                authorization_endpoint=body.authorization_endpoint,
                token_endpoint=body.token_endpoint))
        except mcp_oauth.OAuthError as exc:
            await _audit_sign_in(user, "CONFIGURE", server_id, "FAILED", str(exc))
            raise HTTPException(422, str(exc)) from None
        # One way in: a server on OAuth keeps no shared token.
        fields.update(auth_headers=None, auth_header_names=[])
    updated = await agent_repository.update_mcp_server(
        server_id, owner_name=INTERNAL_CONNECTOR_OWNER, fields=fields)
    if updated is None:
        raise HTTPException(status_code=404, detail="MCP server not found")
    await _audit_sign_in(user, "CONFIGURE", server_id, detail=f"mode {body.mode}")
    return _server_view(updated, user, await _signed_in_servers())


@router.post("/mcp-servers/{server_id}/oauth/start", response_model=McpOAuthStartResponse)
async def start_mcp_oauth(server_id: str, user: dict = Depends(get_current_user)):
    """Begin the caller's own sign-in; the browser goes to the returned address."""
    server = await _require_server(server_id, INTERNAL_CONNECTOR_OWNER)
    if not server.get("is_active"):
        raise HTTPException(409, "This server is turned off.")
    try:
        url = await mcp_oauth.start(server, agent_repository)
    except mcp_oauth.OAuthError as exc:
        raise HTTPException(422, str(exc)) from None
    await _audit_sign_in(user, "START", server_id)
    return McpOAuthStartResponse(authorization_url=url)


@router.post("/mcp-servers/oauth/callback", response_model=McpOAuthCallbackResponse)
async def finish_mcp_oauth(
    body: McpOAuthCallbackRequest, user: dict = Depends(get_current_user)
):
    """Finish the caller's sign-in with the code the authorization server returned."""

    async def server_of(server_id: str) -> dict | None:
        return await agent_repository.get_mcp_server(server_id,
                                                     owner_name=INTERNAL_CONNECTOR_OWNER)

    try:
        server = await mcp_oauth.complete(body.state, body.code, agent_repository,
                                          servers=server_of, issuer=body.iss)
    except mcp_oauth.OAuthError as exc:
        await _audit_sign_in(user, "FINISH", "unknown", "FAILED", str(exc))
        raise HTTPException(422, str(exc)) from None
    await _audit_sign_in(user, "FINISH", server["server_id"])
    return McpOAuthCallbackResponse(server_id=server["server_id"], name=server["name"])


@router.get("/mcp-servers/oauth/connections", response_model=list[McpOAuthConnection])
async def list_mcp_sign_ins(user: dict = Depends(get_current_user)):
    """The servers the caller is signed in to (never a token)."""
    return [McpOAuthConnection(**row) for row in await agent_repository.mcp_oauth_connections()]


@router.delete("/mcp-servers/{server_id}/oauth", status_code=204)
async def sign_out_of_mcp(server_id: str, user: dict = Depends(get_current_user)):
    """Forget the caller's own sign-in to one server."""
    removed = await agent_repository.mcp_oauth_disconnect(server_id)
    await _audit_sign_in(user, "SIGN_OUT", server_id, detail=f"{removed} sign-in")
    return None


# ── Available roles (for the Access dropdown) ──────────────────


@router.get("/roles", response_model=RoleListResponse)
async def list_available_roles(user: dict = Depends(get_current_user)):
    """Every role in the policy store, for an Access picker.

    Any authenticated user may read the names: they are not secrets, and the
    Access tab needs the full list to offer a dropdown rather than free text.
    The caller's own roles are returned separately by ``/studio/settings``.
    """
    from app.common.metadata_actors import session_actor
    from app.modules.users import directory

    try:
        names = sorted(await directory.roles(session_actor(user)))
    except Exception:  # noqa: BLE001 - an empty list is a safe fallback
        logger.warning("Could not list roles for the Access picker")
        return RoleListResponse(roles=[], count=0)
    return RoleListResponse(roles=names, count=len(names))


# ── Agent access roles + Verify Access ─────────────────────────
#
# These are agent-scoped, so they live under /{agent_id}. Declared in the studio
# router, which is included before the agent router; the dynamic agent routes in
# the agent router do not define these sub-paths, so there is no collision.


@router.get("/{agent_id}/access", response_model=AgentRoleListResponse)
async def list_agent_access(agent_id: str, user: dict = Depends(get_current_user)):
    agent = await _require_agent(agent_id, user["username"])
    roles = await agent_repository.list_agent_roles(agent_id, owner_name=user["username"])
    fingerprint = await access_fingerprint(agent)
    views = []
    for grant in roles:
        valid = grant.get("verified_fingerprint") == fingerprint
        if valid:
            valid = await has_verified_access(agent, role_name=grant["role_name"], user=user)
        views.append(
            AgentRoleView(
                role_name=grant["role_name"],
                grant_type=grant["grant_type"],
                verified=valid,
                verified_at=grant.get("verified_at") if valid else None,
            )
        )
    return AgentRoleListResponse(roles=views, count=len(views))


@router.post("/{agent_id}/access", response_model=AgentRoleView, status_code=201)
async def add_agent_access(
    agent_id: str,
    body: AgentRoleAddRequest,
    user: dict = Depends(get_current_user),
):
    await _require_agent(agent_id, user["username"])
    from app.common.metadata_actors import session_actor
    from app.modules.users import directory

    if body.role_name not in await directory.roles(session_actor(user)):
        raise HTTPException(status_code=422, detail="Role does not exist")
    await agent_repository.add_agent_role(
        agent_id,
        owner_name=user["username"],
        role_name=body.role_name,
        grant_type=body.grant_type,
    )
    await write_audit_log(
        event_type="AGENT_ACCESS",
        user_name=user["username"],
        action="GRANT",
        object_type="AGENT",
        object_name=agent_id,
        status="SUCCESS",
        session_id=user.get("session_id"),
        active_role=user.get("active_role"),
    )
    return AgentRoleView(role_name=body.role_name, grant_type=body.grant_type)


@router.delete("/{agent_id}/access/{role_name}", status_code=204)
async def remove_agent_access(
    agent_id: str,
    role_name: str,
    user: dict = Depends(get_current_user),
):
    await _require_agent(agent_id, user["username"])
    if not await agent_repository.remove_agent_role(
        agent_id, owner_name=user["username"], role_name=role_name
    ):
        raise HTTPException(status_code=404, detail="Role not granted on this agent")
    await write_audit_log(
        event_type="AGENT_ACCESS",
        user_name=user["username"],
        action="REVOKE",
        object_type="AGENT",
        object_name=agent_id,
        status="SUCCESS",
        session_id=user.get("session_id"),
        active_role=user.get("active_role"),
    )
    return None


@router.post("/{agent_id}/access/verify", response_model=AccessCheckResponse)
async def verify_agent_access(
    agent_id: str,
    body: AccessCheckRequest,
    user: dict = Depends(get_current_user),
):
    """Check a role can reach everything this agent uses.

    Resolves the agent's dependencies and checks each against LakeSpace-managed
    policy store state. Native StarRocks marker-role grants are not consulted.
    """
    from app.modules.agents.access import verify_access

    agent = await _require_agent(agent_id, user["username"])
    grants = await agent_repository.list_agent_roles(agent_id, owner_name=user["username"])
    if body.role_name not in {grant["role_name"] for grant in grants}:
        raise HTTPException(status_code=422, detail="Assign the role before verifying access")
    try:
        items = await verify_access(
            agent=agent,
            role_name=body.role_name,
            username=user["username"],
            encrypted_password=user.get("encrypted_password", ""),
            session_id=user.get("session_id"),
            security_context_version=int(user.get("security_context_version") or 1),
            assigned_roles=tuple(user.get("assigned_roles") or user.get("roles") or ()),
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    all_granted = all(item.granted for item in items)
    await agent_repository.set_agent_role_verification(
        agent_id,
        owner_name=user["username"],
        role_name=body.role_name,
        fingerprint=await access_fingerprint(agent) if all_granted else None,
    )
    await write_audit_log(
        event_type="AGENT_ACCESS",
        user_name=user["username"],
        action="VERIFY",
        object_type="AGENT",
        object_name=agent_id,
        status="SUCCESS" if all_granted else "DENIED",
        session_id=user.get("session_id"),
        active_role=user.get("active_role"),
    )
    return AccessCheckResponse(
        role_name=body.role_name,
        all_granted=all_granted,
        items=[AccessCheckItem(**item.__dict__) for item in items],
        checked_at=datetime.now(),
    )


# ── Custom tools ───────────────────────────────────────────────


@router.get("/custom-tools", response_model=CustomToolListResponse)
async def list_custom_tools(user: dict = Depends(get_current_user)):
    tools = await agent_repository.list_custom_tools(owner_name=user["username"])
    views = [CustomToolView(**t) for t in tools]
    return CustomToolListResponse(tools=views, count=len(views))


@router.post("/custom-tools", response_model=CustomToolView, status_code=201)
async def create_custom_tool(
    body: CustomToolCreateRequest,
    user: dict = Depends(get_current_user),
):
    fields = body.model_dump()
    errors = validate_custom_tool_definition(fields)
    if errors:
        raise HTTPException(status_code=422, detail={"errors": errors})
    await _require_unique_custom_tool_name(user["username"], fields["name"])
    created = await agent_repository.create_custom_tool(owner_name=user["username"], fields=fields)
    await write_audit_log(
        event_type="CUSTOM_TOOL",
        user_name=user["username"],
        action="create",
        object_type="CUSTOM_TOOL",
        object_name=created["tool_id"],
        status="SUCCESS",
        session_id=user.get("session_id"),
    )
    return CustomToolView(**created)


@router.get("/custom-tools/{tool_id}", response_model=CustomToolView)
async def get_custom_tool(tool_id: str, user: dict = Depends(get_current_user)):
    tool = await agent_repository.get_custom_tool(tool_id, owner_name=user["username"])
    if tool is None:
        raise HTTPException(status_code=404, detail="Custom tool not found")
    return CustomToolView(**tool)


@router.put("/custom-tools/{tool_id}", response_model=CustomToolView)
async def update_custom_tool(
    tool_id: str,
    body: CustomToolUpdateRequest,
    user: dict = Depends(get_current_user),
):
    existing = await _require_custom_tool(tool_id, user["username"])
    changes = body.model_dump(exclude_unset=True)
    candidate = {**existing, **changes}
    errors = validate_custom_tool_definition(candidate)
    if errors:
        raise HTTPException(status_code=422, detail={"errors": errors})
    if candidate["name"] != existing["name"]:
        await _require_unique_custom_tool_name(
            user["username"], candidate["name"], except_tool_id=tool_id
        )
    updated = await agent_repository.update_custom_tool(
        tool_id, owner_name=user["username"], fields=changes
    )
    if updated is None:
        raise HTTPException(status_code=404, detail="Custom tool not found")
    if updated["name"] != existing["name"]:
        old_key = f"custom:{existing['name']}"
        new_key = f"custom:{updated['name']}"
        agents = await agent_repository.list_agents(owner_name=user["username"])
        for agent in agents:
            selected = agent.get("default_tools") or []
            if old_key in selected:
                await agent_repository.update_agent(
                    agent["agent_id"],
                    owner_name=user["username"],
                    fields={
                        "default_tools": [new_key if tool == old_key else tool for tool in selected]
                    },
                )
    await write_audit_log(
        event_type="CUSTOM_TOOL",
        user_name=user["username"],
        action="update",
        object_type="CUSTOM_TOOL",
        object_name=tool_id,
        status="SUCCESS",
        session_id=user.get("session_id"),
    )
    return CustomToolView(**updated)


@router.delete("/custom-tools/{tool_id}", status_code=204)
async def delete_custom_tool(tool_id: str, user: dict = Depends(get_current_user)):
    if not await agent_repository.delete_custom_tool(tool_id, owner_name=user["username"]):
        raise HTTPException(status_code=404, detail="Custom tool not found")
    await write_audit_log(
        event_type="CUSTOM_TOOL",
        user_name=user["username"],
        action="delete",
        object_type="CUSTOM_TOOL",
        object_name=tool_id,
        status="SUCCESS",
        session_id=user.get("session_id"),
    )
    return None


# ── Observability ──────────────────────────────────────────────


@router.get("/{agent_id}/observability/usage", response_model=UsageSummary)
async def agent_usage(agent_id: str, days: int = 7, user: dict = Depends(get_current_user)):
    await _require_agent(agent_id, user["username"])
    data = await observability.usage_summary(
        owner_name=user["username"], agent_id=agent_id, days=_clamp_days(days)
    )
    return UsageSummary(**data)


@router.get("/{agent_id}/observability/sessions", response_model=SessionListResponse)
async def agent_sessions(agent_id: str, limit: int = 100, user: dict = Depends(get_current_user)):
    await _require_observable_agent(agent_id, user)
    sessions = await observability.list_sessions(
        owner_name=user["username"], agent_id=agent_id, limit=min(max(limit, 1), 500)
    )
    return SessionListResponse(sessions=[SessionView(**s) for s in sessions])


@router.get(
    "/{agent_id}/observability/sessions/{thread_id}",
    response_model=ThreadTraceResponse,
)
async def agent_thread_trace(agent_id: str, thread_id: str, user: dict = Depends(get_current_user)):
    await _require_observable_agent(agent_id, user)

    async def audit(thread: dict) -> None:
        # Recorded before any content leaves; a failed audit refuses the read.
        await write_audit_log(
            event_type="AGENT_CONVERSATION_VIEW",
            user_name=user["username"],
            action="READ",
            object_type="AGENT_CONVERSATION",
            object_name=f"{agent_id}/{thread['thread_id']}",
            status="SUCCESS",
            decision=f"owner={thread['user_name']}",
            session_id=user.get("session_id"),
            active_role=user.get("active_role"),
        )

    trace = await observability.thread_trace(
        owner_name=user["username"],
        agent_id=agent_id,
        thread_id=thread_id,
        # Security administrators read other people's conversations (decision B, 0094).
        audit=audit if roles.is_security_admin(user.get("active_role")) else None,
    )
    if trace is None:
        raise HTTPException(status_code=404, detail="Thread not found")
    return ThreadTraceResponse(**trace)


async def _require_observable_agent(agent_id: str, user: dict) -> None:
    """The agent's owner, or a security administrator auditing any agent (0094)."""
    if roles.is_security_admin(user.get("active_role")):
        return
    await _require_agent(agent_id, user["username"])


async def _require_agent(agent_id: str, owner: str) -> dict:
    agent = await agent_repository.get_agent(agent_id, owner_name=owner)
    if agent is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return agent


async def _require_custom_tool(tool_id: str, owner: str) -> dict:
    tool = await agent_repository.get_custom_tool(tool_id, owner_name=owner)
    if tool is None:
        raise HTTPException(status_code=404, detail="Custom tool not found")
    return tool


async def _require_unique_custom_tool_name(
    owner: str, name: str, *, except_tool_id: str | None = None
) -> None:
    tools = await agent_repository.list_custom_tools(owner_name=owner)
    if any(tool["name"] == name and tool["tool_id"] != except_tool_id for tool in tools):
        raise HTTPException(status_code=409, detail="Custom tool name already exists")


def _clamp_days(days: int) -> int:
    return min(max(days, 1), 90)


# ── Sharing ────────────────────────────────────────────────────
# A share makes the work visible; every result is re-run as the viewer.


async def _owned_share_object(object_type: str, object_id: str, owner: str) -> dict:
    from app.modules.assistant.repository import assistant_repository

    if object_type == "dashboard":
        found = await artifact_repository.get(object_id, owner_name=owner)
        if found is not None and found.get("artifact_type") != "dashboard":
            found = None
    else:
        found = await assistant_repository.get_thread(object_id, user_name=owner)
    if not found:
        raise HTTPException(status_code=404, detail="Nothing to share with that id")
    return found


@router.post("/studio/shares", status_code=201)
async def create_share(body: ShareCreate, user: dict = Depends(get_current_user)) -> dict:
    from app.modules.agents.sharing import share_repository

    owned = await _owned_share_object(body.object_type, body.object_id, user["username"])
    if body.object_type == "dashboard" and owned.get("retired"):
        # Pointed at the retired BI integration: nothing of it can be shown.
        raise HTTPException(status_code=404, detail="Nothing to share with that id")
    try:
        share = await share_repository.create(owner_name=user["username"], body=body)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    await write_audit_log(
        event_type="STUDIO_SHARE",
        user_name=user["username"],
        action="GRANT",
        object_type=body.object_type.upper(),
        object_name=body.object_id,
        status="SUCCESS",
        decision=f"{body.target_type}:{body.target_name}",
        session_id=user.get("session_id"),
        active_role=user.get("active_role"),
    )
    return share


@router.get("/studio/shares")
async def list_object_shares(
    object_type: str, object_id: str, user: dict = Depends(get_current_user)
) -> dict:
    from app.modules.agents.sharing import share_repository

    shares = await share_repository.for_object(object_type, object_id, owner_name=user["username"])
    return {"shares": shares, "count": len(shares)}


@router.delete("/studio/shares/{share_id}", status_code=204)
async def revoke_share(share_id: str, user: dict = Depends(get_current_user)) -> None:
    from app.modules.agents.sharing import share_repository

    await share_repository.delete(share_id, owner_name=user["username"])
    await write_audit_log(
        event_type="STUDIO_SHARE",
        user_name=user["username"],
        action="REVOKE",
        object_type="STUDIO_SHARE",
        object_name=share_id,
        status="SUCCESS",
        session_id=user.get("session_id"),
        active_role=user.get("active_role"),
    )


@router.get("/studio/shared")
async def list_shared_with_me(user: dict = Depends(get_current_user)) -> dict:
    from app.modules.agents.sharing import share_repository

    shares = [
        share
        for share in await share_repository.visible(user)
        if share["owner_name"] != user["username"]
        and share["object_type"] in {"thread", "dashboard"}
    ]
    unique = {(item["object_type"], item["object_id"]): item for item in shares}
    return {"shared": list(unique.values()), "count": len(unique)}


async def _shared_grant(user: dict, object_type: str, object_id: str) -> dict:
    from app.modules.agents.sharing import share_repository

    share = await share_repository.grant_for(user, object_type, object_id)
    if share is None:
        raise HTTPException(status_code=404, detail="Not shared with you")
    return share


@router.get("/studio/shared/threads/{thread_id}", response_class=SanitizingJSONResponse)
async def open_shared_thread(thread_id: str, user: dict = Depends(get_current_user)) -> dict:
    from app.modules.agents.sharing import share_repository, shared_messages

    share = await _shared_grant(user, "thread", thread_id)
    owner = share["owner_name"]
    thread = await share_repository.thread(user, thread_id, owner_name=owner)
    if not thread:
        raise HTTPException(status_code=404, detail="The shared conversation no longer exists")
    messages = thread["messages"]
    await write_audit_log(
        event_type="STUDIO_SHARE",
        user_name=user["username"],
        action="READ",
        object_type="THREAD",
        object_name=thread_id,
        status="SUCCESS",
        session_id=user.get("session_id"),
        active_role=user.get("active_role"),
    )
    return {
        "thread_id": thread_id,
        "title": thread.get("title"),
        "owner_name": owner,
        "agent_id": thread.get("agent_id"),
        "messages": [
            {
                "message_id": item["message_id"],
                "role": item["role"],
                "content": item["content"],
                "steps": item["steps"],
            }
            for item in shared_messages(messages)
        ],
        "note": "Results are not included. Refresh a result to run it with your own access.",
    }


@router.post(
    "/studio/shared/threads/{thread_id}/results/{tool_call_id}/refresh",
    response_class=SanitizingJSONResponse,
)
async def refresh_shared_result(
    thread_id: str, tool_call_id: str, user: dict = Depends(get_current_user)
) -> dict:
    """Re-run one governed answer of a shared thread as the viewer."""
    from app.modules.agents.semantic.compiler import SemanticCompiler
    from app.modules.agents.semantic.ir import SemanticModelIR
    from app.modules.agents.semantic.planning import SemanticPlan
    from app.modules.agents.sharing import share_repository, shared_messages
    from app.modules.intelligence.semantic_views import semantic_view_service

    share = await _shared_grant(user, "thread", thread_id)
    owner = share["owner_name"]
    thread = await share_repository.thread(user, thread_id, owner_name=owner)
    if thread is None:
        raise HTTPException(status_code=404, detail="The shared conversation no longer exists")
    messages = thread["messages"]
    step = next(
        (
            item
            for message in shared_messages(messages)
            for item in (message.get("steps") or [])
            if isinstance(item, dict)
            and item.get("tool_call_id") == tool_call_id
            and item.get("name") == "semantic_query"
        ),
        None,
    )
    trace = (step or {}).get("trace_detail") or {}
    view_id = (trace.get("semantic_view") or {}).get("id")
    if not view_id or not isinstance(trace.get("semantic_plan"), dict):
        raise HTTPException(status_code=404, detail="That result cannot be re-run")
    record = await semantic_view_service.get_active_for_agent(
        str(view_id), user, agent_id=thread.get("agent_id")
    )
    if record is None:
        raise HTTPException(status_code=403, detail="Your access does not cover this result")
    plan = SemanticPlan.from_dict(trace["semantic_plan"])
    sql = SemanticCompiler().compile(SemanticModelIR.from_ossie(record["definition"]), plan).sql
    result = await query_service.execute(
        sql=sql,
        username=user["username"],
        encrypted_password=user["encrypted_password"],
        role=_current_role(user),
        session_id=user.get("session_id"),
        max_rows=500,
    )
    if result.error:
        raise HTTPException(status_code=403, detail="Your access does not cover this result")
    return {"columns": result.columns, "rows": result.rows, "row_count": result.row_count}


@router.get("/studio/shared/dashboards/{dashboard_id}")
async def open_shared_dashboard(dashboard_id: str, user: dict = Depends(get_current_user)) -> dict:
    share = await _shared_grant(user, "dashboard", dashboard_id)
    artifact = await artifact_repository.shared_dashboard(
        dashboard_id, owner_name=share["owner_name"]
    )
    if artifact is None or artifact.get("artifact_type") != "dashboard":
        raise HTTPException(status_code=404, detail="The shared dashboard no longer exists")
    return {
        "dashboard_id": dashboard_id,
        "title": artifact["title"],
        "owner_name": share["owner_name"],
        "viz_spec": artifact.get("viz_spec"),
    }


@router.post(
    "/studio/shared/dashboards/{dashboard_id}/compute",
    response_class=SanitizingJSONResponse,
)
async def compute_shared_dashboard(
    dashboard_id: str,
    body: DashboardComputeRequest,
    user: dict = Depends(get_current_user),
) -> dict:
    """Compute a shared dashboard's zones, executing as the viewer.

    The share exposes the layout; every query still runs under the viewer's
    own StarRocks session, exactly like a shared thread.
    """
    from app.modules.viz.service import viz_service
    from app.modules.viz.spec import DashboardSpec, parse_filter

    share = await _shared_grant(user, "dashboard", dashboard_id)
    artifact = await artifact_repository.shared_dashboard(
        dashboard_id, owner_name=share["owner_name"]
    )
    if artifact is None or artifact.get("artifact_type") != "dashboard":
        raise HTTPException(status_code=404, detail="The shared dashboard no longer exists")
    try:
        spec = DashboardSpec.model_validate(body.spec or artifact.get("viz_spec") or {})
        filter_values = {
            zone_id: parse_filter(item) for zone_id, item in body.filter_values.items()
        }
        zone_filters = {
            zone_id: [parse_filter(item) for item in items]
            for zone_id, items in body.zone_filters.items()
        }
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return await viz_service.compute_dashboard(
        spec,
        user,
        filter_values=filter_values,
        zone_filters=zone_filters,
        artifacts=artifact["charts"],
    )
