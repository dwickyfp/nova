"""Agent Studio API router — agent CRUD, skills, and LakeStudio runs.

Endpoints under ``/api/v1/agents``:
  GET    /agents                                  → list the caller's agents
  POST   /agents                                  → create an agent
  GET    /agents/{agent_id}                       → agent detail
  PUT    /agents/{agent_id}                       → update an agent
  DELETE /agents/{agent_id}                       → delete an agent
  /agents/semantic-models/*                       → hidden legacy compatibility
  GET    /agents/skills                           → list built-in + user skills
  POST   /agents/skills                           → create a SKILL.md-compatible skill
  DELETE /agents/skills/{skill_id}                → delete a user skill

Every route requires ``get_current_user`` and is scoped to the caller. An
unknown or foreign id answers **404**, never 403, so existence does not leak.

Agents bind published Semantic Views. The legacy model routes cannot mutate
the retired catalog; rule proposal aliases under /semantic-views remain active.
"""

# ruff: noqa: B008 — `Depends(...)` in a default is FastAPI's dependency
# injection idiom used by every router in this codebase.

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
from collections.abc import AsyncGenerator, AsyncIterator, Coroutine
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from app.common.audit import write_audit_log
from app.core.database import configured_timezone
from app.core.deps import get_current_user
from app.core.metadata_db import MetadataPermissionDenied
from app.core.metadata_scope import metadata_transaction
from app.modules.agents.access import has_verified_access
from app.modules.agents.automations import AutomationCreate, AutomationUpdate
from app.modules.agents.dataviz_assistant import (
    dataviz_assistant_config,
    is_dataviz_assistant,
    scope_views,
)
from app.modules.agents.instructions import (
    InstructionCompilationError,
    compile_agent_instructions,
)
from app.modules.agents.memory import (
    memory_prompt,
    memory_repository,
    select_relevant_memories,
)
from app.modules.agents.repository import AgentMetadataUnavailable, agent_repository
from app.modules.agents.rule_proposals import candidate_definition, rule_proposal_repository
from app.modules.agents.run_journal import run_journal
from app.modules.agents.schemas import (
    AgentAccessGap,
    AgentCreateRequest,
    AgentDataAccess,
    AgentListResponse,
    AgentUpdateRequest,
    AgentUsage,
    AgentUsageDetail,
    AgentView,
    RuleProposalCreateRequest,
    RuleProposalListResponse,
    RuleProposalPreviewResponse,
    RuleProposalView,
    SemanticLintResponse,
    SemanticModelCreateRequest,
    SemanticModelListResponse,
    SemanticModelView,
    SemanticPreviewRequest,
    SemanticPreviewResponse,
    SemanticQualityLabResponse,
    SemanticValidateRequest,
    SemanticValidateResponse,
    SkillCreateRequest,
    SkillListResponse,
    SkillSharingRequest,
    SkillSharingResponse,
    SkillView,
    VerifiedQueryCreateRequest,
    VerifiedQueryListResponse,
    VerifiedQueryView,
)
from app.modules.agents.semantic.access import bound_view_ids
from app.modules.agents.semantic.serialize import to_ossie_document
from app.modules.agents.service import BUDGET_PROFILES, agent_service, loop_limits
from app.modules.agents.skill_author import SKILL_AUTHOR_ID, skill_author_config
from app.modules.agents.skill_catalog import is_builtin_skill_id, merge_skill_rows
from app.modules.agents.versions import (
    AgentDraftRequest,
    AgentPublishRequest,
    agent_versions,
    revision_id,
    validate_publication_dependencies,
)
from app.modules.assistant import events
from app.modules.assistant.attachments import attachment_prompt
from app.modules.assistant.consent import (
    ConsentDecisionConflictError,
    ConsentExpiredError,
    Decision,
    consent_broker,
)
from app.modules.assistant.context import ContextManager
from app.modules.assistant.events_v2 import (
    FLUSH_EVENTS,
    ROLE_CHANGED,
    RUN_ERROR,
    RUN_FINISHED,
    RUN_STARTED,
    V1_ONLY,
    StudioStreamEncoder,
    frame_name,
    frame_sequence,
    journal_protocol,
    journal_step,
    parse_frame,
)
from app.modules.assistant.guards import GuardChain
from app.modules.assistant.history import history_repository
from app.modules.assistant.provider import assistant_provider
from app.modules.assistant.repository import (
    AssistantThreadListUnavailable,
    assistant_repository,
)
from app.modules.assistant.schemas import (
    AgentMessageRequest,
    AttachmentView,
    ConsentDecisionRequest,
    ConsentDecisionResponse,
    HumanInputAnswerRequest,
    MessageFeedbackRequest,
    MessageView,
    ThreadCreateRequest,
    ThreadDetailResponse,
    ThreadListResponse,
    ThreadUpdateRequest,
    ThreadView,
)
from app.modules.assistant.security import (
    observation_context,
    session_security,
)
from app.modules.assistant.service import (
    AssistantLoop,
    LoopContext,
)
from app.modules.assistant.state import AssistantMessage, thread_store
from app.modules.assistant.tools import ToolInvocation
from app.modules.assistant.turn_outcome import ReasonCode, stopped_outcome

logger = logging.getLogger(__name__)

#: Strong references to fire-and-forget tasks; asyncio keeps only weak ones.
_BACKGROUND_TASKS: set[asyncio.Task] = set()


def _run_in_background(coroutine: Coroutine[object, object, object], *, label: str) -> asyncio.Task:
    task = asyncio.create_task(coroutine)
    _BACKGROUND_TASKS.add(task)

    def finished(done: asyncio.Task) -> None:
        _BACKGROUND_TASKS.discard(done)
        if not done.cancelled() and done.exception() is not None:
            logger.warning("Could not update %s: %s", label, type(done.exception()).__name__)

    task.add_done_callback(finished)
    return task
_active_run_tasks: set[asyncio.Task[None]] = set()
RUN_STORAGE_TIMEOUT_SECONDS = 15.0


class _RunStepTimedOut(Exception):
    """A step outside the run's own storage did not answer in time.

    The Mission projection re-checks the caller's access to the thread's agent,
    which can wait on the authorization service. Running out of time there says
    nothing about whether the run's progress was saved, so it is reported apart
    from a journal or reply write that failed.
    """

router = APIRouter()

#: The v1 tool surface an agent may bundle. A name outside this set is rejected
#: before storage so a typo cannot silently grant nothing. Mirrors
#: ``agents.registry.KNOWN_TOOLS``; the two lists change together.
#: Retired tools are dropped from a saved selection instead of rejected, so an
#: agent created before a tool was removed can still be saved.
RETIRED_TOOLS = frozenset({"smart_report", "dashboard_build"})

KNOWN_TOOLS = {
    "load_skill",
    "query_execute",
    "semantic_query",
    "semantic_search",
    "ai_search",
    "semantic_view_query",
    "feature_lookup",
    "data_to_chart",
    "diagnose_change",
    "context_graph",
    "decision_lab",
    "ontology_resolve",
    "ontology_explain",
    "knowledge_propose",
    "incident_context",
    "investigation_update",
    "ml_execute",
    "execute_business_action",
    "analysis_workspace",
    "catalog_search",
    "web_search",
}


def _unknown_tools(tools: list) -> list[str]:
    """Tool names outside builtin, custom, or selected MCP registry entries.

    Custom tools are selected by name with a ``custom:`` prefix; their existence
    is resolved at run time (a deleted tool is skipped, not rejected here).
    MCP tools use ``mcp:<tool_id>`` and are also checked at run time.
    """
    return [
        t
        for t in tools
        if t not in KNOWN_TOOLS
        and not (isinstance(t, str) and (t.startswith("custom:") or t.startswith("mcp:")))
    ]


async def _unavailable_mcp_tools(tools: list[str]) -> list[str]:
    selected = [value for value in tools if value.startswith("mcp:")]
    if not selected:
        return []
    available_tools = await agent_repository.list_tools(owner_name="__lakespace__")
    servers = {
        server["server_id"]: server
        for server in await agent_repository.list_mcp_servers(owner_name="__lakespace__")
    }
    available_ids = {
        tool["tool_id"]
        for tool in available_tools
        if tool.get("is_enabled")
        and str(tool.get("source") or "").startswith("mcp:")
        and (server := servers.get(str(tool["source"]).split(":", 1)[1]))
        and server.get("is_active")
        and server.get("transport") == "http"
    }
    return [value for value in selected if value.split(":", 1)[1] not in available_ids]


def _agent_view(row: dict) -> AgentView:
    # Harness strategy is platform-owned. Older rows may contain an explicit
    # mode, but Studio now exposes one stable automatic contract.
    return AgentView(
        **{
            **row,
            "lifecycle": _lifecycle(row),
            "harness_mode": "auto",
            "evaluation_status": "evaluated" if row.get("release_manifest_id") else "unevaluated",
        }
    )


def _lifecycle(row: dict) -> str:
    """Paused by its owner; a draft until it has a data source to answer from."""
    if row.get("paused"):
        return "paused"
    if not (row.get("semantic_view_ids") or row.get("semantic_model_ids")
            or row.get("database_name")):
        return "draft"
    return "active"


def _semantic_view(row: dict) -> SemanticModelView:
    return SemanticModelView(**row)


def _skill_view(row: dict) -> SkillView:
    return SkillView(**row)


async def _require_agent(agent_id: str, user: dict | str, *, platform: bool = False) -> dict:
    """The agent the caller may use, or 404.

    ``platform`` admits LakeSpace's Dataviz assistant on conversation routes only:
    it is not a user agent, so it has no versions, memory, access grants or
    settings to manage (docs/arch-19-studio-dataviz.md, D6).
    """
    user_name = user if isinstance(user, str) else user["username"]
    if agent_id == SKILL_AUTHOR_ID:
        return skill_author_config(user_name)
    if is_dataviz_assistant(agent_id):
        if not platform or isinstance(user, str):
            raise HTTPException(status_code=404, detail="Agent not found")
        return dataviz_assistant_config(user_name)
    try:
        agent = await agent_repository.get_agent(agent_id, owner_name=user_name)
        if agent is None and isinstance(user, dict):
            role = session_security(user).active_role
            agent = await agent_repository.get_shared_agent(agent_id, role_name=role)
        if agent is not None and isinstance(user, dict):
            role = session_security(user).active_role
            if not await has_verified_access(agent, role_name=role, user=user):
                raise HTTPException(status_code=404, detail="Agent not found")
    except AgentMetadataUnavailable:
        raise HTTPException(
            status_code=503, detail="Agent metadata is temporarily unavailable"
        ) from None
    if agent is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return agent


async def _resolve_database(agent: dict, user: dict) -> str | None:
    """The default database a turn's SQL runs against.

    An explicit ``database_name`` wins. Otherwise it is derived from the first
    bound published View, so the user never types a database name. ``None`` means
    the caller's session default applies.
    """
    explicit = agent.get("database_name")
    if explicit:
        return explicit
    from app.modules.intelligence.semantic_views import semantic_view_service

    for view_id in bound_view_ids(agent):
        view = await semantic_view_service.get_active_for_agent(
            view_id, user, agent_id=agent.get("agent_id")
        )
        if view:
            return view.get("database_name")
    return None


async def _normalize_view_binding(
    fields: dict, *, provided: set[str], user: dict
) -> None:
    """Accept old field names at the edge, then persist only the View binding."""
    if "semantic_view_ids" in provided:
        ids = fields.get("semantic_view_ids") or []
    elif "semantic_model_ids" in provided:
        ids = fields.get("semantic_model_ids") or []
    elif "semantic_model_id" in provided:
        ids = [fields["semantic_model_id"]] if fields.get("semantic_model_id") else []
    else:
        ids = None
    fields.pop("semantic_model_id", None)
    fields.pop("semantic_model_ids", None)
    if ids is None:
        fields.pop("semantic_view_ids", None)
        return
    if len(ids) > 16 or any(not isinstance(item, str) or not item.strip() for item in ids):
        raise HTTPException(status_code=422, detail="Select at most 16 Semantic Views")
    unique = list(dict.fromkeys(item.strip() for item in ids))
    from app.modules.intelligence.semantic_views import semantic_view_service

    for view_id in unique:
        if await semantic_view_service.get_active_for_agent(view_id, user) is None:
            raise HTTPException(status_code=422, detail="A selected Semantic View is unavailable")
    fields["semantic_view_ids"] = unique


async def _require_agent_thread(thread_id: str, agent_id: str, user_name: str) -> dict:
    """Fetch a thread owned by ``user_name`` and bound to ``agent_id``, or 404.

    A thread belonging to another agent is not reachable through this agent's
    path, so a run cannot be pointed at a different agent's conversation.
    """
    thread = await assistant_repository.get_thread(thread_id, user_name=user_name)
    if thread is None or thread.get("agent_id") != agent_id:
        raise HTTPException(status_code=404, detail="Thread not found")
    return thread


def _thread_view(row: dict) -> ThreadView:
    return ThreadView(
        thread_id=row["thread_id"],
        title=row["title"],
        workspace_file_id=row.get("workspace_file_id"),
        agent_id=row.get("agent_id"),
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        message_count=row.get("message_count", 0),
    )


def _message_view(row: dict, user: dict | None = None) -> MessageView:
    from app.modules.assistant.ui_access import visible_message

    content, steps = visible_message(row, user)
    return MessageView(
        message_id=row["message_id"],
        role=row["role"],
        content=content,
        created_at=row["created_at"],
        steps=steps,
        protocol_version=journal_protocol(steps),
        prompt_tokens=row.get("prompt_tokens"),
        completion_tokens=row.get("completion_tokens"),
        total_tokens=row.get("total_tokens"),
        model_name=row.get("model_name"),
        feedback=row.get("feedback"),
        attachments=[
            AttachmentView(
                name=item["name"],
                size_bytes=item["size_bytes"],
                media_type=item.get("media_type", "text/plain"),
            )
            for item in row.get("attachments") or []
            if isinstance(item, dict) and "name" in item and "size_bytes" in item
        ],
    )


#: Longest a conversation title may be. Long enough for a real question, short
#: enough to scan in a sidebar without wrapping.
_TITLE_MAX = 80

#: Title generation is a chat-completions call against the agent's provider; the
#: prompt below is combined with the user's first question as the sole message.
CREATE_THREAD_TITLE_PROMPT = """You are a chat title generation expert.

Critical rules:
- Generate a concise title based on the first user message
- Title must be under 80 characters (absolutely no more than 80 characters)
- Summarize only the core content clearly
- Do not use quotes, colons, or special characters
- Use the same language as the user's message"""


def _thread_title(question: str) -> str:
    """A bounded one-line title, used when no model call is available.

    The user's own words, collapsed to one line and bounded. This is the honest
    fallback: the question is already the most accurate label the thread has.
    """
    collapsed = " ".join(question.split())
    if len(collapsed) <= _TITLE_MAX:
        return collapsed
    return collapsed[: _TITLE_MAX - 1].rstrip() + "\u2026"


def _clean_title(raw: str, question: str) -> str:
    """Normalize a model-generated title and bound it to the sidebar width.

    Strips wrapping quotes and trailing punctuation the prompt forbids, collapses
    whitespace, and falls back to the deterministic question title when the model
    returned nothing usable.
    """
    title = " ".join((raw or "").split())
    title = title.strip("\"'`")
    title = title.rstrip(" .:;,-")
    if not title:
        return _thread_title(question)
    if len(title) > _TITLE_MAX:
        title = title[: _TITLE_MAX - 1].rstrip() + "\u2026"
    return title


async def _generate_thread_title(
    question: str, *, provider_id: str | None, model: str | None
) -> str:
    """Ask the agent's model for a concise title, falling back to the question.

    Title generation is best-effort: a provider failure or an unusable reply must
    never fail the turn, so every error path returns the deterministic title.
    """
    try:
        config = await assistant_provider.resolve(provider_id=provider_id, model=model)
        message = await assistant_provider.complete(
            messages=[
                {"role": "system", "content": CREATE_THREAD_TITLE_PROMPT},
                {"role": "user", "content": question},
            ],
            provider=config,
        )
    except Exception:  # noqa: BLE001 - a title is not worth failing a turn
        logger.warning("Could not generate the thread title")
        return _thread_title(question)
    return _clean_title(message.get("content") or "", question)


#: How long the end of a first turn waits for its thread title.
THREAD_TITLE_WAIT_SECONDS = 10.0


def _text_from_frame(frame: str) -> str:
    """Extract ``text`` from a ``text_delta`` SSE frame for the transcript."""
    import json

    for line in frame.splitlines():
        if line.startswith("data:"):
            try:
                return json.loads(line[5:].strip()).get("text", "")
            except (json.JSONDecodeError, AttributeError):
                return ""
    return ""


# ── Agents ─────────────────────────────────────────────────────


@router.get("", response_model=AgentListResponse)
async def list_agents(
    database: str | None = None,
    search: str | None = None,
    studio: bool = False,
    user: dict = Depends(get_current_user),
):
    try:
        agents = await agent_repository.list_agents(
            owner_name=user["username"], database_name=database, search=search
        )
        role = session_security(user).active_role
        shared = await agent_repository.list_shared_agents(role_name=role)
        agents.extend(
            agent
            for agent in shared
            if agent["owner_name"] != user["username"]
            and (not database or agent.get("database_name") == database)
            and (not search or search.lower() in agent["name"].lower())
        )
        gaps: list[AgentAccessGap] = []
        if studio:
            usable = []
            for agent in agents:
                if await has_verified_access(agent, role_name=role, user=user):
                    usable.append(agent)
                elif agent["owner_name"] == user["username"]:
                    # Only its owner can verify access, so only its owner is told.
                    gaps.append(AgentAccessGap(agent_id=agent["agent_id"], name=agent["name"]))
            # A paused agent takes no new questions, so Studio does not offer it.
            agents = [agent for agent in usable if not agent.get("paused")]
    except AgentMetadataUnavailable:
        raise HTTPException(
            status_code=503, detail="Agent metadata is temporarily unavailable"
        ) from None
    views = [_agent_view(a) for a in agents]
    try:
        counts = await agent_repository.question_counts([view.agent_id for view in views])
    except Exception:  # noqa: BLE001 - a caption figure never fails the list
        logger.warning("Agent question counts unavailable", exc_info=True)
        counts = None
    if counts is not None:
        for view in views:
            view.question_count = counts.get(view.agent_id, 0)
    figures: dict[str, dict] = {}
    if not studio:
        try:
            figures = await agent_repository.usage_figures([view.agent_id for view in views])
        except Exception:  # noqa: BLE001 - usage figures never fail the list
            logger.warning("Agent usage figures unavailable", exc_info=True)
            figures = {}
        for view in views:
            if view.agent_id in figures:
                view.usage = AgentUsage(**figures[view.agent_id])
    total = figures.get("")
    return AgentListResponse(agents=views, count=len(views), needs_access=gaps,
                             usage_total=AgentUsage(**total) if total else None)


@router.post("", response_model=AgentView, status_code=201)
async def create_agent(
    body: AgentCreateRequest,
    user: dict = Depends(get_current_user),
):
    fields = body.model_dump()
    from app.modules.agents.resources import validate_resources

    await validate_resources(fields, user)
    await _normalize_view_binding(fields, provided=body.model_fields_set, user=user)
    # Keep accepting legacy clients that send a mode, but never persist a
    # user-selected strategy. Provider capabilities and turn risk decide it.
    fields["harness_mode"] = "auto"
    fields["default_tools"] = [
        tool for tool in fields.get("default_tools") or [] if tool not in RETIRED_TOOLS
    ]
    unknown = _unknown_tools(fields.get("default_tools") or [])
    if unknown:
        raise HTTPException(
            status_code=422, detail=f"Unknown tool(s): {', '.join(sorted(unknown))}"
        )
    unavailable = await _unavailable_mcp_tools(fields.get("default_tools") or [])
    if unavailable:
        raise HTTPException(
            status_code=422, detail=f"Unavailable MCP tool(s): {', '.join(sorted(unavailable))}"
        )
    try:
        fields["compiled_instructions"] = compile_agent_instructions(
            response=fields.get("instructions_response", ""),
            orchestration=fields.get("instructions_orchestration", ""),
            description=fields.get("description", ""),
            response_style=fields.get("response_style"),
        ).as_dict()
    except InstructionCompilationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    created = await agent_repository.create_agent(owner_name=user["username"], fields=fields)
    return _agent_view(created)


# ── Semantic models ────────────────────────────────────────────
#
# Declared before the dynamic ``/{agent_id}`` routes at the bottom of this file:
# FastAPI matches in declaration order, so a literal first segment
# ("semantic-models", "skills") must be registered before ``/{agent_id}`` or the
# dynamic route would capture it as an agent id.


@router.get("/semantic-models", response_model=SemanticModelListResponse, include_in_schema=False)
async def list_semantic_models(user: dict = Depends(get_current_user)):
    raise HTTPException(status_code=410, detail="Use /api/v1/semantic-views")


@router.post(
    "/semantic-models", response_model=SemanticModelView,
    status_code=201, include_in_schema=False,
)
async def create_semantic_model(
    body: SemanticModelCreateRequest,
    user: dict = Depends(get_current_user),
):
    raise HTTPException(status_code=410, detail="Create a Semantic View instead")


@router.post(
    "/semantic-models/validate", response_model=SemanticValidateResponse,
    include_in_schema=False,
)
async def validate_semantic_model(
    body: SemanticValidateRequest,
    user: dict = Depends(get_current_user),
):
    del user  # validation is pure; the dependency enforces authentication only
    from app.modules.agents.semantic.ossie import parse_ossie

    result = parse_ossie(body.definition, raise_on_error=False)
    if result.valid:
        from app.modules.agents.semantic.ir import SemanticModelIR
        from app.modules.agents.semantic.runtime import validate_semantic_model_ir

        ir_validation = validate_semantic_model_ir(SemanticModelIR.from_ossie(result.as_dict()))
        result.errors.extend(ir_validation.errors)
        result.warnings.extend(ir_validation.warnings)
        result.valid = result.valid and ir_validation.valid
    return SemanticValidateResponse(
        valid=result.valid,
        ossie_version=result.version,
        errors=result.errors,
        warnings=result.warnings,
        dataset_count=result.dataset_count,
        metric_count=result.metric_count,
        relationship_count=result.relationship_count,
    )


@router.post(
    "/semantic-models/{model_id}/preview",
    response_model=SemanticPreviewResponse,
    include_in_schema=False,
)
async def preview_semantic_question(
    model_id: str,
    body: SemanticPreviewRequest,
    user: dict = Depends(get_current_user),
):
    raise HTTPException(status_code=410, detail="Use Semantic View preview")


@router.get(
    "/semantic-models/{model_id}/lint",
    response_model=SemanticLintResponse,
    include_in_schema=False,
)
async def lint_semantic_model(
    model_id: str,
    user: dict = Depends(get_current_user),
):
    raise HTTPException(status_code=410, detail="Use Semantic View quality")


@router.post(
    "/semantic-models/{model_id}/verified-queries",
    response_model=VerifiedQueryView,
    status_code=201,
    include_in_schema=False,
)
async def create_verified_query(
    model_id: str,
    body: VerifiedQueryCreateRequest,
    user: dict = Depends(get_current_user),
):
    raise HTTPException(status_code=410, detail="Add the verified query to a Semantic View draft")


@router.get(
    "/semantic-models/{model_id}/verified-queries",
    response_model=VerifiedQueryListResponse,
    include_in_schema=False,
)
async def list_verified_queries(
    model_id: str,
    user: dict = Depends(get_current_user),
):
    raise HTTPException(status_code=410, detail="Use Semantic View quality")


@router.get(
    "/semantic-models/{model_id}/quality-lab",
    response_model=SemanticQualityLabResponse,
    include_in_schema=False,
)
async def run_semantic_quality_lab(
    model_id: str,
    user: dict = Depends(get_current_user),
):
    raise HTTPException(status_code=410, detail="Use Semantic View quality")


@router.post(
    "/semantic-models/{model_id}/rule-proposals",
    response_model=RuleProposalView,
    status_code=201,
    include_in_schema=False,
)
async def create_rule_proposal(
    model_id: str,
    body: RuleProposalCreateRequest,
    user: dict = Depends(get_current_user),
):
    owner = user["username"]
    role = session_security(user).active_role
    from app.modules.intelligence.semantic_views import semantic_view_service

    model = await semantic_view_service.get_active_for_agent(model_id, user)
    agent = await agent_repository.get_agent(body.agent_id, owner_name=owner)
    if model is None or model.get("owner_name") != owner or agent is None:
        raise HTTPException(status_code=404, detail="Semantic View or agent not found")
    if model_id not in bound_view_ids(agent):
        raise HTTPException(status_code=422, detail="The agent is not bound to this View.")
    memory = await memory_repository.get(
        body.memory_id, user_name=owner, agent_id=body.agent_id, role_name=role
    )
    if memory is None:
        raise HTTPException(status_code=404, detail="Memory not found in this role")
    try:
        _, prior_expression, prior_fp, proposed_fp, _, _ = candidate_definition(
            model.get("definition") or {}, body.metric_name, body.proposed_expression
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    created = await rule_proposal_repository.create(
        {
            "owner_name": owner,
            "agent_id": body.agent_id,
            "role_name": role,
            "memory_id": body.memory_id,
            "semantic_model_id": model_id,
            "metric_name": body.metric_name,
            "prior_expression": prior_expression,
            "proposed_expression": body.proposed_expression.strip(),
            "prior_fingerprint": prior_fp,
            "proposed_fingerprint": proposed_fp,
        }
    )
    await write_audit_log(
        event_type="AGENT_RULE_PROPOSAL",
        user_name=owner,
        action="CREATE",
        object_type="SEMANTIC_RULE_PROPOSAL",
        object_name=created["proposal_id"],
        status="SUCCESS",
        active_role=role,
        session_id=user.get("session_id"),
    )
    return RuleProposalView(**created)


@router.get(
    "/semantic-models/{model_id}/rule-proposals",
    response_model=RuleProposalListResponse,
    include_in_schema=False,
)
async def list_rule_proposals(model_id: str, user: dict = Depends(get_current_user)):
    owner = user["username"]
    from app.modules.intelligence.semantic_views import semantic_view_service

    model = await semantic_view_service.get_active_for_agent(model_id, user)
    if model is None or model.get("owner_name") != owner:
        raise HTTPException(status_code=404, detail="Semantic View not found")
    role = session_security(user).active_role
    rows = await rule_proposal_repository.list(
        owner_name=owner, role_name=role, semantic_model_id=model_id
    )
    visible = []
    for row in rows:
        if row.get("proposal_kind") == "autopilot":
            from app.modules.intelligence.autopilot import _proposal

            try:
                await _proposal(model_id, row["proposal_id"], user)
            except HTTPException as exc:
                if exc.status_code in {403, 404, 409}:
                    continue
                raise
        visible.append(row)
    return RuleProposalListResponse(
        proposals=[RuleProposalView(**row) for row in visible], count=len(visible)
    )


async def _pending_rule_proposal(model_id: str, proposal_id: str, user: dict) -> tuple[dict, dict]:
    owner = user["username"]
    role = session_security(user).active_role
    proposal = await rule_proposal_repository.get(proposal_id, owner_name=owner, role_name=role)
    from app.modules.intelligence.semantic_views import semantic_view_service

    model = await semantic_view_service.get_active_for_agent(model_id, user)
    if (
        proposal is None or model is None or model.get("owner_name") != owner
        or proposal["semantic_model_id"] != model_id
    ):
        raise HTTPException(status_code=404, detail="Rule proposal not found")
    if proposal["status"] != "pending":
        raise HTTPException(status_code=409, detail="Rule proposal is no longer pending")
    if proposal.get("proposal_kind") == "autopilot":
        from app.modules.intelligence.autopilot import _proposal

        await _proposal(model_id, proposal_id, user)
    return proposal, model


async def _single_read(sql: str, user: dict, database: str | None) -> bool:
    """Whether ``sql`` is exactly one read-only statement.

    Where the engine analyses statements, its analysis on the caller's own
    session decides, and an unanswered or refused check is not a read (W5
    R11). Elsewhere the app's grammar decides.
    """
    from app.modules.assistant.tools import policy
    from app.sql_frontend.engine import current_engine

    engine = current_engine()
    analysis = await policy.analyze_as_caller(
        sql, user=user, database=database, engine=engine
    )
    if analysis is None or analysis.error is not None or len(analysis.statements) != 1:
        return False
    classification, _ = policy.classify_analysis(sql, analysis)
    return classification == "read_only"


@router.post(
    "/semantic-models/{model_id}/rule-proposals/{proposal_id}/preview",
    response_model=RuleProposalPreviewResponse,
    include_in_schema=False,
)
async def preview_rule_proposal(
    model_id: str, proposal_id: str, user: dict = Depends(get_current_user)
):
    from app.common.sql_guard import redact_sql_credentials
    from app.modules.query.service import query_service

    proposal, model = await _pending_rule_proposal(model_id, proposal_id, user)
    if proposal.get("proposal_kind") == "autopilot":
        raise HTTPException(status_code=422, detail="Use the Autopilot preview operation")
    try:
        _, _, prior_fp, proposed_fp, old_sql, new_sql = candidate_definition(
            model.get("definition") or {},
            proposal["metric_name"],
            proposal["proposed_expression"],
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if prior_fp != proposal["prior_fingerprint"] or proposed_fp != proposal["proposed_fingerprint"]:
        raise HTTPException(
            status_code=409, detail="The semantic model changed. Create a new proposal."
        )
    values: list[str | None] = []
    for sql in (old_sql, new_sql):
        if not await _single_read(sql, user, model.get("database_name")):
            raise HTTPException(status_code=422, detail="Preview SQL must be read-only")
        try:
            results = await query_service.execute_statements(
                sql=sql,
                username=user["username"],
                encrypted_password=user["encrypted_password"],
                role=session_security(user).active_role,
                database=model.get("database_name"),
                schema=model.get("schema_name"),
                max_rows=1,
                session_id=user.get("session_id"),
                confirm_destructive=False,
            )
        except Exception as exc:
            logger.warning("Rule preview failed: %s", type(exc).__name__)
            raise HTTPException(status_code=422, detail="The preview query failed") from exc
        failed = next((item for item in results if item.error), None)
        if failed is not None:
            raise HTTPException(status_code=422, detail="The preview query failed")
        row = next((item.rows[0] for item in results if item.rows), None)
        values.append(str(row[0]) if row and row[0] is not None else None)
    await rule_proposal_repository.mark_previewed(
        proposal_id, owner_name=user["username"], role_name=session_security(user).active_role
    )
    await write_audit_log(
        event_type="AGENT_RULE_PROPOSAL",
        user_name=user["username"],
        action="PREVIEW",
        object_type="SEMANTIC_RULE_PROPOSAL",
        object_name=proposal_id,
        status="SUCCESS",
        active_role=session_security(user).active_role,
        session_id=user.get("session_id"),
    )
    return RuleProposalPreviewResponse(
        proposal_id=proposal_id,
        prior_sql=redact_sql_credentials(old_sql),
        proposed_sql=redact_sql_credentials(new_sql),
        prior_value=values[0],
        proposed_value=values[1],
        metric_name=proposal["metric_name"],
        model_fingerprint=prior_fp,
    )


@router.post(
    "/semantic-models/{model_id}/rule-proposals/{proposal_id}/approve",
    response_model=RuleProposalView,
    include_in_schema=False,
)
async def approve_rule_proposal(
    model_id: str, proposal_id: str, user: dict = Depends(get_current_user)
):
    from app.modules.agents.semantic.compiler import SemanticCompiler
    from app.modules.agents.semantic.ir import SemanticModelIR
    from app.modules.agents.semantic.planning import SemanticPlan
    from app.modules.intelligence.semantic_views import (
        SemanticViewVersionCreate,
        semantic_view_service,
    )

    proposal, model = await _pending_rule_proposal(model_id, proposal_id, user)
    if proposal.get("proposal_kind") == "autopilot":
        raise HTTPException(status_code=422, detail="Use the Autopilot approval operation")
    if proposal["previewed_at"] is None:
        raise HTTPException(status_code=409, detail="Preview the impact before approval")
    active_fingerprint = SemanticModelIR.from_ossie(model["definition"]).fingerprint
    if active_fingerprint == proposal["proposed_fingerprint"]:
        await rule_proposal_repository.set_status(
            proposal_id,
            owner_name=user["username"],
            role_name=session_security(user).active_role,
            status="approved",
        )
        updated = await rule_proposal_repository.get(
            proposal_id,
            owner_name=user["username"],
            role_name=session_security(user).active_role,
        )
        if updated is None:
            raise HTTPException(status_code=409, detail="Proposal update requires reconciliation")
        return RuleProposalView(**updated)
    try:
        candidate, _, prior_fp, proposed_fp, _, _ = candidate_definition(
            model.get("definition") or {},
            proposal["metric_name"],
            proposal["proposed_expression"],
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if prior_fp != proposal["prior_fingerprint"] or proposed_fp != proposal["proposed_fingerprint"]:
        raise HTTPException(
            status_code=409, detail="The Semantic View changed. Create a new proposal."
        )
    candidate_ir = SemanticModelIR.from_ossie(candidate)
    verified = candidate.get("verified_queries") or []
    try:
        for item in verified:
            SemanticCompiler().compile(candidate_ir, SemanticPlan.from_dict(item["semantic_plan"]))
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="A verified query no longer compiles") from exc
    described = await semantic_view_service.describe(model_id, user)
    latest = max(described.get("versions") or [], key=lambda item: item["version"])
    if latest["version"] > model["version"]:
        if latest.get("fingerprint") != proposed_fp or latest.get("status") not in {
            "DRAFT", "VALIDATED"
        }:
            raise HTTPException(
                status_code=409, detail="Review the newer Semantic View draft first"
            )
        version = latest["version"]
    else:
        draft = await semantic_view_service.add_version(
            model_id,
            SemanticViewVersionCreate(definition=json.dumps(
                to_ossie_document(candidate), ensure_ascii=False,
            )),
            user,
        )
        version = draft["version"]
    report = await semantic_view_service.validate(model_id, version, user)
    if not report.get("valid"):
        raise HTTPException(
            status_code=422,
            detail=f"Semantic View draft v{version} failed validation; review its quality report",
        )
    if (report.get("regression") or {}).get("changed", 0):
        raise HTTPException(
            status_code=409,
            detail=(
                f"Semantic View draft v{version} needs explicit regression review "
                "and acknowledgement before publish"
            ),
        )
    await semantic_view_service.publish(model_id, version, user)
    role = session_security(user).active_role
    await rule_proposal_repository.set_status(
        proposal_id, owner_name=user["username"], role_name=role, status="approved"
    )
    await write_audit_log(
        event_type="AGENT_RULE_PROPOSAL",
        user_name=user["username"],
        action="APPROVE",
        object_type="SEMANTIC_RULE_PROPOSAL",
        object_name=proposal_id,
        status="SUCCESS",
        active_role=role,
        session_id=user.get("session_id"),
    )
    updated = await rule_proposal_repository.get(
        proposal_id, owner_name=user["username"], role_name=role
    )
    if updated is None:
        raise HTTPException(status_code=409, detail="Proposal update requires reconciliation")
    return RuleProposalView(**updated)


@router.post(
    "/semantic-models/{model_id}/rule-proposals/{proposal_id}/reject",
    response_model=RuleProposalView,
    include_in_schema=False,
)
async def reject_rule_proposal(
    model_id: str, proposal_id: str, user: dict = Depends(get_current_user)
):
    await _pending_rule_proposal(model_id, proposal_id, user)
    role = session_security(user).active_role
    await rule_proposal_repository.set_status(
        proposal_id, owner_name=user["username"], role_name=role, status="rejected"
    )
    await write_audit_log(
        event_type="AGENT_RULE_PROPOSAL",
        user_name=user["username"],
        action="REJECT",
        object_type="SEMANTIC_RULE_PROPOSAL",
        object_name=proposal_id,
        status="SUCCESS",
        active_role=role,
        session_id=user.get("session_id"),
    )
    updated = await rule_proposal_repository.get(
        proposal_id, owner_name=user["username"], role_name=role
    )
    if updated is None:
        raise HTTPException(status_code=409, detail="Proposal update requires reconciliation")
    return RuleProposalView(**updated)


@router.get(
    "/semantic-models/{model_id}", response_model=SemanticModelView,
    include_in_schema=False,
)
async def get_semantic_model(model_id: str, user: dict = Depends(get_current_user)):
    raise HTTPException(status_code=410, detail="Use /api/v1/semantic-views")


@router.delete("/semantic-models/{model_id}", status_code=204, include_in_schema=False)
async def delete_semantic_model(model_id: str, user: dict = Depends(get_current_user)):
    raise HTTPException(status_code=410, detail="Use Semantic View lifecycle actions")


# ── Skills ─────────────────────────────────────────────────────


@router.get("/skills", response_model=SkillListResponse)
async def list_skills(user: dict = Depends(get_current_user)):
    skills = await agent_repository.list_skills(owner_name=user["username"])
    views = [_skill_view(s) for s in merge_skill_rows(skills)]
    own = {view.name for view in views}
    try:
        shared = await agent_repository.list_shared_skills()
        roles = await agent_repository.skill_roles(
            [view.skill_id for view in views if view.source == "user"]
            + [row["skill_id"] for row in shared])
    except Exception:  # noqa: BLE001 - sharing never hides your own skills
        logger.warning("Shared skills unavailable", exc_info=True)
        shared, roles = [], {}
    # Your own skill wins over a shared skill of the same name.
    views += [_skill_view({**row, "read_only": True}) for row in shared if row["name"] not in own]
    for view in views:
        view.shared_roles = roles.get(view.skill_id, [])
    await _skill_figures(views, user)
    return SkillListResponse(skills=views, count=len(views))


_STEP = re.compile(r"^\s*\d+[.)]\s+\S", re.MULTILINE)
_RULE = re.compile(r"^\s*[-*•]\s+\S", re.MULTILINE)


def skill_shape(body: str) -> tuple[Literal["steps", "rules"] | None, int | None]:
    """Numbered steps, else bulleted rules, in a skill body (frame 12)."""
    steps = len(_STEP.findall(body or ""))
    if steps:
        return "steps", steps
    rules = len(_RULE.findall(body or ""))
    return ("rules", rules) if rules else (None, None)


async def _skill_figures(views: list[SkillView], user: dict) -> None:
    """Fill used_by, uses_30d and the body shape; figures never fail the list."""
    from app.modules.agents.capability_center import skill_usage

    for view in views:
        view.body_kind, view.body_count = skill_shape(view.body)
    try:
        role = session_security(user).active_role
        agents = await agent_repository.list_agents(owner_name=user["username"])
        seen = {agent["agent_id"] for agent in agents}
        agents += [a for a in await agent_repository.list_shared_agents(role_name=role)
                   if a["agent_id"] not in seen]
        usage = await skill_usage(user, role)
    except Exception:  # noqa: BLE001 - a figure never fails the list
        logger.warning("Skill figures unavailable", exc_info=True)
        return
    for view in views:
        view.used_by = sum(
            1 for agent in agents
            if view.name in {*(agent.get("default_skills") or []),
                             *(agent.get("discoverable_skills") or [])})
        view.uses_30d = usage.get(view.name, 0)


@router.post("/skills", response_model=SkillView, status_code=201)
async def create_skill(
    body: SkillCreateRequest,
    user: dict = Depends(get_current_user),
):
    from app.modules.agents.personal_skills import save_skill
    from app.modules.agents.skill_sharing import clean_roles, held_roles, share_skill

    roles = clean_roles(body.shared_roles)
    outside = sorted(set(roles) - set(held_roles(user)))
    if outside:
        raise HTTPException(
            422, f"You can share a skill only with roles you hold. You do not hold {outside[0]}.")
    created = await save_skill(body.model_dump(exclude={"shared_roles"}), user=user)
    view = _skill_view(created)
    if roles:
        view.shared_roles = await share_skill(view.skill_id, roles, user)
    return view


@router.put("/skills/{skill_id}/sharing", response_model=SkillSharingResponse)
async def share_skill_with_roles(
    skill_id: str, body: SkillSharingRequest, user: dict = Depends(get_current_user),
):
    """Share the skill with exactly these roles; the owner or a security admin."""
    from app.modules.agents.skill_sharing import share_skill

    if is_builtin_skill_id(skill_id):
        raise HTTPException(status_code=409, detail="Built-in skills are read-only.")
    roles = await share_skill(skill_id, body.roles, user, owner_name=body.owner_name)
    return SkillSharingResponse(skill_id=skill_id, roles=roles)


@router.delete("/skills/{skill_id}", status_code=204)
async def delete_skill(skill_id: str, user: dict = Depends(get_current_user)):
    from app.modules.agents.personal_skills import audit_skill

    if is_builtin_skill_id(skill_id):
        raise HTTPException(status_code=409, detail="Built-in skills are read-only.")
    if not await agent_repository.get_skill(skill_id, owner_name=user["username"]):
        raise HTTPException(status_code=404, detail="Skill not found")
    await agent_repository.delete_skill(skill_id, owner_name=user["username"])
    await audit_skill(user, "DELETE", skill_id)
    return None


# ── Agents by id (dynamic — declared last) ─────────────────────
#
# These carry a dynamic ``{agent_id}`` segment, so they must come after every
# literal-prefix route above ("semantic-models", "skills"). FastAPI matches in
# declaration order; registering these earlier would let ``/semantic-models`` be
# captured as an agent id.


async def _accessible_agent_ids(agent_ids: list[str], user: dict) -> set[str]:
    """The agents whose conversations this caller may list, each checked live.

    The checks are independent, so they run together, a few at a time. A
    missing or unverified agent hides its threads; any other failure fails the
    list, as a sequential check would.
    """
    limit = asyncio.Semaphore(3)

    async def check(agent_id: str) -> None:
        async with limit:
            await _require_agent(agent_id, user)

    results = await asyncio.gather(
        *(check(agent_id) for agent_id in agent_ids), return_exceptions=True
    )
    accessible: set[str] = set()
    for agent_id, result in zip(agent_ids, results, strict=True):
        if isinstance(result, HTTPException) and result.status_code == 404:
            continue
        if isinstance(result, BaseException):
            raise result
        accessible.add(agent_id)
    return accessible


@router.get("/threads", response_model=ThreadListResponse)
async def list_studio_threads(
    user: dict = Depends(get_current_user),
    limit: Annotated[int | None, Query(ge=1, le=100)] = None,
    cursor: Annotated[str | None, Query(max_length=1024)] = None,
) -> ThreadListResponse:
    next_cursor = None
    try:
        if limit is not None or cursor is not None:
            threads, next_cursor = await history_repository.threads(
                user_name=user["username"], all_agents=True, limit=limit or 50, cursor=cursor,
            )
        else:
            threads = await assistant_repository.list_threads(
                user_name=user["username"], all_agents=True
            )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except AssistantThreadListUnavailable as exc:
        raise HTTPException(
            status_code=503, detail="Conversation history is temporarily unavailable"
        ) from exc
    accessible = await _accessible_agent_ids(
        list(dict.fromkeys(thread["agent_id"] for thread in threads)), user
    )
    views = [_thread_view(thread) for thread in threads if thread["agent_id"] in accessible]
    return ThreadListResponse(threads=views, count=len(views), next_cursor=next_cursor)


@router.get("/{agent_id}", response_model=AgentView)
async def get_agent(agent_id: str, user: dict = Depends(get_current_user)):
    if agent_id == SKILL_AUTHOR_ID:
        raise HTTPException(404, "Agent not found")
    agent = await agent_repository.get_agent(agent_id, owner_name=user["username"])
    if agent is None:
        agent = await _require_agent(agent_id, user)
    return _agent_view(agent)


@router.put("/{agent_id}", response_model=AgentView)
async def update_agent(
    agent_id: str,
    body: AgentUpdateRequest,
    user: dict = Depends(get_current_user),
):
    if agent_id == SKILL_AUTHOR_ID:
        raise HTTPException(404, "Agent not found")
    existing = await _require_agent(agent_id, user["username"])
    fields = body.model_dump(exclude_unset=True)
    from app.modules.agents.releases import RUNTIME_FIELDS

    if existing.get("release_manifest_id") and RUNTIME_FIELDS & fields.keys():
        raise HTTPException(
            409, "This released agent requires draft → evaluation → publish for runtime changes"
        )
    from app.modules.agents.resources import validate_resources

    await validate_resources(fields, user)
    await _normalize_view_binding(fields, provided=body.model_fields_set, user=user)
    fields["harness_mode"] = "auto"
    # A partial update keeps the tools it does not mention.
    if "default_tools" in fields:
        fields["default_tools"] = [
            tool for tool in fields.get("default_tools") or [] if tool not in RETIRED_TOOLS
        ]
    unknown = _unknown_tools(fields.get("default_tools") or [])
    if unknown:
        raise HTTPException(
            status_code=422, detail=f"Unknown tool(s): {', '.join(sorted(unknown))}"
        )
    unavailable = await _unavailable_mcp_tools(fields.get("default_tools") or [])
    if unavailable:
        raise HTTPException(
            status_code=422, detail=f"Unavailable MCP tool(s): {', '.join(sorted(unavailable))}"
        )
    if {
        "instructions_response",
        "instructions_orchestration",
        "description",
        "response_style",
    } & fields.keys():
        merged = {**existing, **fields}
        try:
            fields["compiled_instructions"] = compile_agent_instructions(
                response=merged.get("instructions_response", ""),
                orchestration=merged.get("instructions_orchestration", ""),
                description=merged.get("description", ""),
                response_style=merged.get("response_style"),
            ).as_dict()
        except InstructionCompilationError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
    updated = await agent_repository.update_agent(
        agent_id, owner_name=user["username"], fields=fields,
        expected_revision=existing.get("config_revision"), check_revision=True,
    )
    if updated is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return _agent_view(updated)


@router.get("/{agent_id}/versions")
async def list_agent_versions(
    agent_id: str,
    offset: int = Query(default=0, ge=0, le=100000),
    user: dict = Depends(get_current_user),
):
    agent = await _require_agent(agent_id, user["username"])
    result = await agent_versions.list(agent_id, user["username"], offset)
    return {
        **result,
        "active_version_id": revision_id(agent),
        "expected_revision": agent.get("config_revision"),
    }


@router.get("/{agent_id}/versions/{version_id}")
async def get_agent_version(agent_id: str, version_id: str, user: dict = Depends(get_current_user)):
    await _require_agent(agent_id, user["username"])
    version = await agent_versions.get(agent_id, user["username"], version_id)
    if version is None:
        raise HTTPException(404, "Agent version not found")
    return version


@router.post("/{agent_id}/versions", status_code=201)
async def save_agent_draft(
    agent_id: str, body: AgentDraftRequest, user: dict = Depends(get_current_user)
):
    from app.modules.agents.resources import validate_resources

    agent = await _require_agent(agent_id, user["username"])
    if agent.get("config_revision") != body.expected_revision:
        raise HTTPException(409, "Agent changed. Reload before saving a draft.")
    fields = body.configuration.model_dump(exclude_unset=True)
    await _normalize_view_binding(fields, provided=body.configuration.model_fields_set, user=user)
    await validate_resources(fields, user)
    if _unknown_tools(fields.get("default_tools") or []):
        raise HTTPException(422, "Unknown agent tool")
    candidate = {**agent, **fields}
    candidate["harness_mode"] = "auto"
    try:
        candidate["compiled_instructions"] = compile_agent_instructions(
            response=candidate.get("instructions_response", ""),
            orchestration=candidate.get("instructions_orchestration", ""),
            description=candidate.get("description", ""),
            response_style=candidate.get("response_style"),
        ).as_dict()
    except InstructionCompilationError as exc:
        raise HTTPException(422, str(exc)) from exc
    await agent_versions.store(agent, label="Active configuration", version_id=revision_id(agent))
    draft = await agent_versions.store(candidate, label=body.label)
    await write_audit_log(
        event_type="AGENT",
        action="SAVE_DRAFT",
        sql_text=json.dumps({"version_id": draft["version_id"]}),
        object_type="AGENT",
        object_name=agent_id,
        user_name=user["username"],
        status="SUCCESS",
        session_id=user.get("session_id"),
        active_role=user.get("active_role"),
    )
    return draft


@router.post("/{agent_id}/versions/{version_id}/publish", response_model=AgentView)
async def publish_agent_version(
    agent_id: str,
    version_id: str,
    body: AgentPublishRequest,
    user: dict = Depends(get_current_user),
):
    from app.modules.agents.resources import validate_resources

    agent = await _require_agent(agent_id, user["username"])
    if agent.get("config_revision") != body.expected_revision:
        raise HTTPException(409, "Agent changed. Reload and compare before publishing.")
    version = await agent_versions.get(agent_id, user["username"], version_id)
    if version is None:
        raise HTTPException(404, "Agent version not found")
    fields = AgentUpdateRequest.model_validate(version["configuration"]).model_dump(
        exclude_unset=True
    )
    await _normalize_view_binding(fields, provided=set(fields), user=user)
    await validate_resources(fields, user)
    if _unknown_tools(fields.get("default_tools") or []) or await _unavailable_mcp_tools(
        fields.get("default_tools") or []
    ):
        raise HTTPException(422, "A configured tool is unavailable")
    await validate_publication_dependencies(fields, user["username"])
    try:
        fields["compiled_instructions"] = compile_agent_instructions(
            response=fields.get("instructions_response", ""),
            orchestration=fields.get("instructions_orchestration", ""),
            description=fields.get("description", ""),
            response_style=fields.get("response_style"),
        ).as_dict()
    except InstructionCompilationError as exc:
        raise HTTPException(422, str(exc)) from exc
    from app.modules.agents.quality import require_promotion
    from app.modules.agents.releases import capture_manifest, get_manifest, load_runtime_manifest

    manifest = await get_manifest(agent_id, user["username"], version_id=version_id)
    if agent.get("release_manifest_id") or manifest:
        manifest = manifest or await capture_manifest({**agent, **fields}, version_id, user)
        await load_runtime_manifest({**agent, "release_manifest_id": manifest["id"]})
        await require_promotion(agent_id, manifest, body.quality_run_id, user)
        await agent_service.build_loop_inputs(
            {**agent, **fields, "release_manifest_id": manifest["id"]}
        )
        fields["release_manifest_id"] = manifest["id"]
    # A restore is a new publication, so a stale editor cannot win an A -> B -> A race.
    updated = await agent_repository.update_agent(
        agent_id,
        owner_name=user["username"],
        fields=fields,
        expected_revision=body.expected_revision,
        check_revision=True,
    )
    if updated is None:
        raise HTTPException(404, "Agent not found")
    await write_audit_log(
        event_type="AGENT",
        action="PUBLISH_VERSION",
        sql_text=json.dumps({
            "source_version": version_id, "active_version": updated.get("config_revision"),
        }),
        object_type="AGENT",
        object_name=agent_id,
        user_name=user["username"],
        status="SUCCESS",
        session_id=user.get("session_id"),
        active_role=user.get("active_role"),
    )
    return _agent_view(updated)


class AgentTransferRequest(BaseModel):
    recipient: str = Field(min_length=1, max_length=128)


@router.post("/{agent_id}/transfer")
async def transfer_agent_ownership(
    agent_id: str, body: AgentTransferRequest, user: dict = Depends(get_current_user),
):
    """Give the agent to another person whose roles already reach its sources."""
    from app.modules.agents.transfer import transfer_agent

    if agent_id == SKILL_AUTHOR_ID:
        raise HTTPException(404, "Agent not found")
    return await transfer_agent(agent_id, body.recipient, user)


@router.get("/{agent_id}/usage", response_model=AgentUsageDetail)
async def agent_usage_detail(
    agent_id: str,
    days: int = Query(30, ge=1, le=90),
    user: dict = Depends(get_current_user),
):
    """How one agent is used: for its owner or a security admin only."""
    if agent_id == SKILL_AUTHOR_ID:
        raise HTTPException(404, "Agent not found")
    try:
        async with metadata_transaction(session_security(user), read_only=True):
            detail = await agent_repository.usage_detail(agent_id, days)
    except MetadataPermissionDenied:
        raise HTTPException(404, "Agent not found") from None
    return AgentUsageDetail(**detail) if detail else AgentUsageDetail(days=days)


@router.get("/{agent_id}/data-access", response_model=AgentDataAccess)
async def agent_data_access_route(agent_id: str, user: dict = Depends(get_current_user)):
    """The agent's views and tables as the caller's active role reads them."""
    from app.modules.agents.data_access import agent_data_access

    agent = await _require_agent(agent_id, user)
    return AgentDataAccess(**await agent_data_access(agent, user))


@router.delete("/{agent_id}", status_code=204)
async def delete_agent(agent_id: str, user: dict = Depends(get_current_user)):
    async with metadata_transaction(session_security(user)):
        if not await agent_repository.delete_agent(agent_id, owner_name=user["username"]):
            raise HTTPException(status_code=404, detail="Agent not found")
        await write_audit_log(
            event_type="AGENT_MEMORY",
            user_name=user["username"],
            action="DELETE_ALL",
            object_type="AGENT",
            object_name=agent_id,
            status="SUCCESS",
            session_id=user.get("session_id"),
            active_role=user.get("active_role"),
        )
    return None


# ── LakeStudio runs (agent-scoped threads + the SSE turn) ─────


@router.get("/{agent_id}/memories")
async def list_agent_memories(
    agent_id: str,
    limit: int = 100,
    offset: int = 0,
    user: dict = Depends(get_current_user),
):
    await _require_agent(agent_id, user)
    page_size = min(max(limit, 1), 100)
    offset = max(offset, 0)
    memories = await memory_repository.list(
        user_name=user["username"],
        agent_id=agent_id,
        role_name=session_security(user).active_role,
        limit=page_size + 1,
        offset=offset,
    )
    has_more = len(memories) > page_size
    from app.modules.agents.memory import governed_memories

    visible = await governed_memories(memories[:page_size], user)
    return {
        "memories": visible,
        "count": len(visible),
        "next_offset": offset + page_size if has_more else None,
    }


@router.delete("/{agent_id}/memories/{memory_id}", status_code=204)
async def delete_agent_memory(
    agent_id: str,
    memory_id: str,
    user: dict = Depends(get_current_user),
):
    await _require_agent(agent_id, user)
    deleted = await memory_repository.delete(
        memory_id,
        user_name=user["username"],
        agent_id=agent_id,
        role_name=session_security(user).active_role,
    )
    if not deleted:
        raise HTTPException(status_code=404, detail="Memory not found")
    await write_audit_log(
        event_type="AGENT_MEMORY",
        user_name=user["username"],
        action="DELETE",
        object_type="AGENT_MEMORY",
        object_name=memory_id,
        status="SUCCESS",
        session_id=user.get("session_id"),
        active_role=user.get("active_role"),
    )
    return None


@router.get("/{agent_id}/threads", response_model=ThreadListResponse)
async def list_agent_threads(
    agent_id: str, user: dict = Depends(get_current_user),
    limit: Annotated[int | None, Query(ge=1, le=100)] = None,
    cursor: Annotated[str | None, Query(max_length=1024)] = None,
):
    await _require_agent(agent_id, user, platform=True)
    try:
        if limit is not None or cursor is not None:
            threads, next_cursor = await history_repository.threads(
                user_name=user["username"], agent_ids=(agent_id,), limit=limit or 50,
                cursor=cursor,
            )
            return ThreadListResponse(
                threads=[_thread_view(t) for t in threads], count=len(threads),
                next_cursor=next_cursor,
            )
        threads = await assistant_repository.list_threads(
            user_name=user["username"], agent_id=agent_id
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except AssistantThreadListUnavailable as exc:
        raise HTTPException(
            status_code=503, detail="Conversation history is temporarily unavailable"
        ) from exc
    views = [_thread_view(t) for t in threads]
    return ThreadListResponse(threads=views, count=len(views))


@router.post("/{agent_id}/threads", response_model=ThreadView, status_code=201)
async def create_agent_thread(
    agent_id: str,
    body: ThreadCreateRequest,
    user: dict = Depends(get_current_user),
):
    await _require_agent(agent_id, user, platform=True)
    thread = await assistant_repository.create_thread(
        user_name=user["username"],
        title=body.title,
        workspace_file_id=body.workspace_file_id,
        agent_id=agent_id,
    )
    if not body.learning_enabled:
        await assistant_repository.disable_learning(thread["thread_id"], user_name=user["username"])
    thread_store.register(
        thread_id=thread["thread_id"],
        user_name=user["username"],
        title=thread["title"],
        workspace_file_id=thread.get("workspace_file_id"),
    )
    return _thread_view(thread)


@router.get("/{agent_id}/threads/{thread_id}", response_model=ThreadDetailResponse)
async def get_agent_thread(
    agent_id: str,
    thread_id: str,
    user: dict = Depends(get_current_user),
    limit: Annotated[int | None, Query(ge=1, le=100)] = None,
    cursor: Annotated[str | None, Query(max_length=1024)] = None,
):
    await _require_agent(agent_id, user, platform=True)
    thread = await _require_agent_thread(thread_id, agent_id, user["username"])
    if limit is not None or cursor is not None:
        try:
            messages, next_cursor = await history_repository.messages(
                thread_id, user_name=user["username"], limit=limit or 50, cursor=cursor,
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except AssistantThreadListUnavailable as exc:
            raise HTTPException(
                status_code=503, detail="Conversation history is temporarily unavailable"
            ) from exc
        return ThreadDetailResponse(
            thread=_thread_view(thread),
            messages=await _with_artifacts(thread_id, user, messages),
            next_cursor=next_cursor,
        )
    messages = await assistant_repository.list_messages(thread_id, user_name=user["username"])
    return ThreadDetailResponse(
        thread=_thread_view(thread),
        messages=await _with_artifacts(thread_id, user, messages),
    )


async def _with_artifacts(thread_id: str, user: dict, messages: list[dict]) -> list[MessageView]:
    """Message views with the chart edits and saves made after each turn."""
    from app.modules.viz.studio_artifacts import overlay

    return await overlay(thread_id, user, [_message_view(m, user) for m in messages])


@router.put(
    "/{agent_id}/threads/{thread_id}/messages/{message_id}/feedback",
    response_model=MessageFeedbackRequest,
)
async def update_message_feedback(
    agent_id: str,
    thread_id: str,
    message_id: str,
    body: MessageFeedbackRequest,
    user: dict = Depends(get_current_user),
) -> MessageFeedbackRequest:
    agent = await _require_agent(agent_id, user, platform=True)
    await _require_agent_thread(thread_id, agent_id, user["username"])
    updated = await assistant_repository.set_feedback(
        thread_id, message_id, body.feedback, user_name=user["username"]
    )
    if not updated:
        raise HTTPException(status_code=404, detail="Message not found")
    if body.feedback == "like" and await assistant_repository.learning_enabled(
        thread_id, user_name=user["username"]
    ):
        await _propose_verified_queries(agent, agent_id, thread_id, message_id, user)
    if body.feedback == "dislike":
        from app.modules.agents.quality import feedback_proposal

        await feedback_proposal(agent_id, message_id, user, {})
    await write_audit_log(
        event_type="ASSISTANT",
        user_name=user["username"],
        action="FEEDBACK",
        object_type="ASSISTANT_MESSAGE",
        object_name=message_id,
        status="SUCCESS",
        decision=body.feedback or "clear",
        session_id=user.get("session_id"),
        active_role=user.get("active_role"),
    )
    return body


async def _propose_verified_queries(
    agent: dict, agent_id: str, thread_id: str, message_id: str, user: dict
) -> None:
    """A liked semantic answer proposes its plan as a verified-query candidate."""
    from app.modules.agents.verified_candidates import (
        candidates_from_steps,
        verified_candidate_repository,
    )

    try:
        messages = await assistant_repository.list_messages(
            thread_id, user_name=user["username"]
        )
        message = next((item for item in messages if item["message_id"] == message_id), None)
        for candidate in candidates_from_steps((message or {}).get("steps")):
            candidate_id = await verified_candidate_repository.propose(
                agent_id=agent_id,
                owner_name=str(agent.get("owner_name") or user["username"]),
                proposed_by=user["username"],
                thread_id=thread_id,
                message_id=message_id,
                candidate=candidate,
            )
            if candidate_id:
                await write_audit_log(
                    event_type="AGENT_LEARNING", user_name=user["username"], action="CREATE",
                    object_type="VERIFIED_QUERY_CANDIDATE", object_name=candidate_id,
                    status="SUCCESS", session_id=user.get("session_id"),
                    active_role=user.get("active_role"),
                )
    except Exception as exc:  # noqa: BLE001 - feedback itself must still succeed
        logger.warning("Verified-query candidate skipped: %s", type(exc).__name__)


async def _require_owned_agent(agent_id: str, user: dict) -> dict:
    # Managing an agent needs ownership, like editing it; the active role's grant
    # governs using the agent, not configuring it.
    agent = await _require_agent(agent_id, user["username"])
    if agent.get("owner_name") != user["username"]:
        raise HTTPException(status_code=403, detail="Only the agent owner can review this")
    return agent


async def _require_automation_agent(agent_id: str, user: dict) -> dict:
    """An agent whose schedules the caller manages: one they own."""
    return await _require_owned_agent(agent_id, user)


@router.get("/{agent_id}/verified-query-candidates")
async def list_verified_query_candidates(
    agent_id: str, status: str | None = None, user: dict = Depends(get_current_user)
) -> dict:
    from app.modules.agents.verified_candidates import verified_candidate_repository

    await _require_owned_agent(agent_id, user)
    items = await verified_candidate_repository.list(
        agent_id=agent_id, owner_name=user["username"], status=status
    )
    return {"candidates": items, "count": len(items)}


@router.post("/{agent_id}/verified-query-candidates/{candidate_id}/{decision}")
async def decide_verified_query_candidate(
    agent_id: str, candidate_id: str, decision: str, user: dict = Depends(get_current_user)
) -> dict:
    from app.modules.agents.verified_candidates import verified_candidate_repository
    from app.modules.intelligence.semantic_views import semantic_view_service

    if decision not in {"approve", "reject"}:
        raise HTTPException(status_code=404, detail="Unknown decision")
    await _require_owned_agent(agent_id, user)
    candidate = await verified_candidate_repository.get(candidate_id, owner_name=user["username"])
    if candidate is None or candidate["agent_id"] != agent_id:
        raise HTTPException(status_code=404, detail="Candidate not found")
    if candidate["status"] != "pending":
        raise HTTPException(status_code=409, detail="Candidate already decided")
    version = None
    if decision == "approve":
        version = await semantic_view_service.adopt_verified_plan(
            candidate["view_id"], question=candidate["question"],
            semantic_plan=candidate["semantic_plan"], user=user,
        )
    status = "approved" if decision == "approve" else "rejected"
    await verified_candidate_repository.decide(
        candidate_id, status=status, decided_by=user["username"]
    )
    await write_audit_log(
        event_type="AGENT_LEARNING", user_name=user["username"],
        action="APPROVE" if decision == "approve" else "REJECT",
        object_type="VERIFIED_QUERY_CANDIDATE", object_name=candidate_id, status="SUCCESS",
        session_id=user.get("session_id"), active_role=user.get("active_role"),
    )
    return {
        "candidate_id": candidate_id,
        "status": status,
        "draft_version": (version or {}).get("version"),
    }


@router.get("/{agent_id}/automations")
async def list_agent_automations(agent_id: str, user: dict = Depends(get_current_user)) -> dict:
    from app.modules.agents.automations import automation_repository

    await _require_automation_agent(agent_id, user)
    items = await automation_repository.list(agent_id=agent_id, owner_name=user["username"])
    return {"automations": items, "count": len(items)}


@router.post("/{agent_id}/automations", status_code=201)
async def create_agent_automation(
    agent_id: str, body: AutomationCreate, user: dict = Depends(get_current_user)
) -> dict:
    from app.modules.agents.automations import AutomationError, automation_repository

    await _require_automation_agent(agent_id, user)
    try:
        created = await automation_repository.create(
            agent_id=agent_id, owner_name=user["username"],
            role_name=session_security(user).active_role, body=body,
        )
    except AutomationError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    await write_audit_log(
        event_type="AGENT_AUTOMATION", user_name=user["username"], action="CREATE",
        object_type="AGENT_AUTOMATION", object_name=created["automation_id"], status="SUCCESS",
        session_id=user.get("session_id"), active_role=user.get("active_role"),
    )
    return created


@router.patch("/{agent_id}/automations/{automation_id}")
async def update_agent_automation(
    agent_id: str, automation_id: str, body: AutomationUpdate,
    user: dict = Depends(get_current_user),
) -> dict:
    from app.modules.agents.automations import AutomationError, automation_repository

    await _require_automation_agent(agent_id, user)
    automation = await automation_repository.get(automation_id, owner_name=user["username"])
    if automation is None or automation["agent_id"] != agent_id:
        raise HTTPException(status_code=404, detail="Automation not found")
    try:
        updated = await automation_repository.update(automation, body)
    except AutomationError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    await write_audit_log(
        event_type="AGENT_AUTOMATION", user_name=user["username"], action="ALTER",
        object_type="AGENT_AUTOMATION", object_name=automation_id, status="SUCCESS",
        session_id=user.get("session_id"), active_role=user.get("active_role"),
    )
    return updated


@router.delete("/{agent_id}/automations/{automation_id}", status_code=204)
async def delete_agent_automation(
    agent_id: str, automation_id: str, user: dict = Depends(get_current_user)
) -> None:
    from app.modules.agents.automations import automation_repository

    await _require_automation_agent(agent_id, user)
    automation = await automation_repository.get(automation_id, owner_name=user["username"])
    if automation is None or automation["agent_id"] != agent_id:
        raise HTTPException(status_code=404, detail="Automation not found")
    await automation_repository.delete(automation_id, owner_name=user["username"])
    await write_audit_log(
        event_type="AGENT_AUTOMATION", user_name=user["username"], action="DROP",
        object_type="AGENT_AUTOMATION", object_name=automation_id, status="SUCCESS",
        session_id=user.get("session_id"), active_role=user.get("active_role"),
    )


class DeepResearchRequest(BaseModel):
    question: str = Field(min_length=3, max_length=4000)


@router.post("/{agent_id}/deep-research", status_code=202)
async def start_deep_research(
    agent_id: str, body: DeepResearchRequest, user: dict = Depends(get_current_user)
) -> dict:
    from app.modules.agents import deep_research

    agent = await _require_agent(agent_id, user)
    thread = await assistant_repository.create_thread(
        user_name=user["username"], title=f"Deep research: {body.question[:80]}",
        agent_id=agent_id,
    )
    run_id = await deep_research.deep_research_repository.create(
        agent_id=agent_id, owner_name=user["username"], thread_id=thread["thread_id"],
        question=body.question,
    )
    deep_research.start(run_id, agent, dict(user), body.question, thread["thread_id"])
    await write_audit_log(
        event_type="AGENT_DEEP_RESEARCH", user_name=user["username"], action="CREATE",
        object_type="DEEP_RESEARCH", object_name=run_id, status="SUCCESS",
        session_id=user.get("session_id"), active_role=user.get("active_role"),
    )
    return {"run_id": run_id, "thread_id": thread["thread_id"], "status": "planning"}


@router.get("/{agent_id}/deep-research/{run_id}")
async def get_deep_research(
    agent_id: str, run_id: str, user: dict = Depends(get_current_user)
) -> dict:
    from app.modules.agents.deep_research import deep_research_repository

    await _require_agent(agent_id, user)
    record = await deep_research_repository.get(run_id, owner_name=user["username"])
    if record is None or record["agent_id"] != agent_id:
        raise HTTPException(status_code=404, detail="Research run not found")
    return record


@router.post("/{agent_id}/deep-research/{run_id}/cancel")
async def cancel_deep_research(
    agent_id: str, run_id: str, user: dict = Depends(get_current_user)
) -> dict:
    from app.modules.agents import deep_research

    record = await deep_research.deep_research_repository.get(run_id, owner_name=user["username"])
    if record is None or record["agent_id"] != agent_id:
        raise HTTPException(status_code=404, detail="Research run not found")
    return {"run_id": run_id, "cancelling": deep_research.cancel(run_id)}


@router.get("/{agent_id}/readiness")
async def agent_readiness(agent_id: str, user: dict = Depends(get_current_user)) -> dict:
    """A builder checklist from configuration and semantic metadata; queries no data."""
    from app.modules.agents.readiness import assess
    from app.modules.agents.semantic.access import load_authorized_models
    from app.modules.assistant.service import LoopContext

    agent = await _require_owned_agent(agent_id, user)
    context = LoopContext(
        user_name=user["username"], user=dict(user), agent_id=agent_id,
        execution_timezone=configured_timezone(),
        agent_owner_name=agent.get("owner_name"), semantic_view_ids=bound_view_ids(agent),
    )
    try:
        models = await load_authorized_models(context)
    except Exception:  # noqa: BLE001 - reported as an unreadable view
        models = []
    return assess(agent, models)


@router.get("/{agent_id}/improvement-suggestions")
async def agent_improvement_suggestions(
    agent_id: str, user: dict = Depends(get_current_user)
) -> dict:
    """Review-only suggestions from disliked answers and the agent's query workload."""
    from app.modules.agents.semantic.runtime import (
        SemanticFeedback,
        feedback_suggestions,
        materialized_view_suggestions,
    )

    agent = await _require_owned_agent(agent_id, user)
    disliked = await assistant_repository.disliked_agent_messages(
        agent_id, user_name=user["username"],
    )
    events = []
    for row in disliked:
        raw_steps = row["steps"]
        steps = json.loads(raw_steps) if isinstance(raw_steps, str) else raw_steps or []
        for step in steps:
            trace = step.get("trace_detail") or {} if isinstance(step, dict) else {}
            view = trace.get("semantic_view") or {}
            if trace.get("question") and view.get("id"):
                events.append(SemanticFeedback(
                    kind="disliked_answer", question=str(trace["question"])[:300],
                    detail=str(trace.get("error") or ""), semantic_model_id=str(view["id"]),
                ))
    view_ids = [str(item) for item in bound_view_ids(agent)]
    usage: list[dict] = []
    if view_ids:
        from app.modules.intelligence.metadata_repository import (
            intelligence_metadata,
            user_actor,
        )

        async with intelligence_metadata(user_actor(user), read_only=True) as repo:
            rows = await repo.semantic_usage_for_models(view_ids, limit=2000)
        for row in rows:
            usage.append({
                "semantic_model_id": row["semantic_model_id"],
                "model_fingerprint": row["model_fingerprint"],
                "metrics": row["metric_names"] or [],
                "dimensions": row["dimension_names"] or [],
                "time_grain": row["time_grain"], "succeeded": bool(row["succeeded"]),
            })
    return {
        "feedback": feedback_suggestions(events),
        "materialized_views": materialized_view_suggestions(usage),
    }


@router.delete("/{agent_id}/threads/{thread_id}", status_code=204)
async def delete_agent_thread(
    agent_id: str,
    thread_id: str,
    user: dict = Depends(get_current_user),
):
    await _require_agent(agent_id, user, platform=True)
    await _require_agent_thread(thread_id, agent_id, user["username"])
    if not await assistant_repository.delete_thread(thread_id, user_name=user["username"]):
        raise HTTPException(status_code=404, detail="Thread not found")
    await run_journal.delete_thread(thread_id, owner_name=user["username"])
    thread_store.remove(thread_id, user_name=user["username"])
    return None


@router.put("/{agent_id}/threads/{thread_id}", response_model=ThreadView)
async def rename_agent_thread(
    agent_id: str,
    thread_id: str,
    body: ThreadUpdateRequest,
    user: dict = Depends(get_current_user),
):
    """Rename a conversation. The generated title is a summary, not a name the
    user chose, so a title they can edit is the one that will actually be
    findable the next time they look for it."""
    await _require_agent(agent_id, user, platform=True)
    await _require_agent_thread(thread_id, agent_id, user["username"])
    if body.title is None:
        thread = await _require_agent_thread(thread_id, agent_id, user["username"])
        return _thread_view(thread)
    renamed = await assistant_repository.rename_thread(
        thread_id, body.title, user_name=user["username"]
    )
    if renamed is None:
        raise HTTPException(status_code=404, detail="Thread not found")
    return _thread_view(renamed)


@router.get("/{agent_id}/threads/{thread_id}/active-run")
async def active_agent_run(
    agent_id: str, thread_id: str, user: dict = Depends(get_current_user),
):
    await _require_agent(agent_id, user, platform=True)
    await _require_agent_thread(thread_id, agent_id, user["username"])
    security = session_security(user)
    run_id = await run_journal.current(
        owner_name=user["username"], agent_id=agent_id, thread_id=thread_id,
        role_name=security.active_role, security_version=security.security_context_version,
    )
    return {"run_id": run_id}


@router.post("/{agent_id}/threads/{thread_id}/runs/{run_id}/cancel")
async def cancel_agent_run(
    agent_id: str, thread_id: str, run_id: str, user: dict = Depends(get_current_user),
):
    from app.core.redis import session_store

    await _require_agent(agent_id, user, platform=True)
    await _require_agent_thread(thread_id, agent_id, user["username"])
    security = session_security(user)
    state = await run_journal.get(
        run_id, owner_name=user["username"], agent_id=agent_id, thread_id=thread_id,
        role_name=security.active_role,
    )
    if state is None or not await run_journal.has_security_version(
        run_id, security.security_context_version,
    ):
        raise HTTPException(404, "Run not found in this security context")
    if state["status"] == "running":
        if session_store._redis is None:
            raise HTTPException(503, "Run coordination is unavailable")
        await session_store._redis.set(f"lakespace:agent-run:cancel:{run_id}", "1", ex=3600)
        await write_audit_log(
            event_type="AGENT_RUN", user_name=user["username"], action="CANCEL",
            object_type="AGENT_RUN", object_name=run_id, status="SUCCESS",
            active_role=security.active_role, session_id=user.get("session_id"),
        )
    return {"run_id": run_id, "cancelling": state["status"] == "running"}


@router.get("/{agent_id}/threads/{thread_id}/runs/{run_id}/events")
async def replay_agent_run(
    agent_id: str,
    thread_id: str,
    run_id: str,
    after: int = Query(-1, ge=-1),
    user: dict = Depends(get_current_user),
):
    await _require_agent(agent_id, user, platform=True)
    await _require_agent_thread(thread_id, agent_id, user["username"])
    role = session_security(user).active_role
    scope = dict(
        owner_name=user["username"],
        agent_id=agent_id,
        thread_id=thread_id,
        role_name=role,
    )
    if await run_journal.get(run_id, **scope) is None or not (
        await run_journal.has_security_version(
            run_id, session_security(user).security_context_version,
        )
    ):
        raise HTTPException(status_code=404, detail="Run not found in this role")

    async def replay() -> AsyncIterator[str]:
        from app.modules.agents.public_projections import sanitize_workflow_sse

        cursor = after
        terminal_seen = False
        # A run streamed in protocol v2 opens with ``run.started``; one that
        # was in flight across an upgrade keeps its v1 terminal frames.
        protocol: list[bool] = []

        async def synthesized(code: str, message: str, finish_reason: str) -> list[str]:
            if not protocol:
                first = await run_journal.events_after(run_id, -1, limit=1)
                protocol.append(not first or frame_name(first[0]) == RUN_STARTED)
            v2 = protocol[0]
            error_name, done_name, key = (
                (RUN_ERROR, RUN_FINISHED, "seq") if v2
                else (events.EVENT_ERROR, events.EVENT_DONE, "sequence")
            )
            return [
                events.format_sse(error_name, {
                    "run_id": run_id, key: cursor + 1, "code": code, "message": message,
                }),
                events.format_sse(done_name, {
                    "run_id": run_id, key: cursor + 2, "message_id": "",
                    "finish_reason": finish_reason,
                }),
            ]

        deadline = asyncio.get_running_loop().time() + 3690
        while asyncio.get_running_loop().time() < deadline:
            state = await run_journal.get(run_id, **scope)
            if state is None:
                return
            frames = await run_journal.events_after(run_id, cursor)
            for frame in frames:
                cursor = frame_sequence(frame)
                if not protocol:
                    protocol.append(frame_name(frame) not in V1_ONLY)
                terminal_seen = terminal_seen or frame_name(frame) in {
                    events.EVENT_DONE, RUN_FINISHED,
                }
                yield sanitize_workflow_sse(frame)
            if (
                state["status"] == "running"
                and not frames
                and await run_journal.interrupt_stale(run_id, **scope)
            ):
                state = await run_journal.get(run_id, **scope)
            if (
                state is not None
                and state["status"] in {"interrupted", "failed", "cancelled"}
                and not terminal_seen
                and (not frames or cursor >= state["last_sequence"])
            ):
                code = "run_interrupted" if state["status"] == "interrupted" else "run_failed"
                for frame in await synthesized(
                    code, "The agent run stopped. Review saved steps before retrying.",
                    state["status"],
                ):
                    yield frame
                return
            if (
                state is not None
                and state["status"] == "completed"
                and not frames
                and cursor < state["last_sequence"]
            ):
                for frame in await synthesized(
                    "run_history_unavailable",
                    "Saved run events are unavailable. Open the conversation to review the result.",
                    "error",
                ):
                    yield frame
                return
            if state is None or (state["status"] != "running" and cursor >= state["last_sequence"]):
                return
            if not frames:
                await asyncio.sleep(1)

    return StreamingResponse(
        replay(),
        media_type=events.SSE_MEDIA_TYPE,
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


async def _business_terms_note(text: str, user: dict, views: list[str]) -> str:
    """Name a term with several approved meanings in this agent's business.

    Read in the agent's own Semantic Views (its business), so only meanings it
    actually works with count. The model is told the choices and asked to let
    the user pick before it queries; it never picks one itself.
    """
    if not text.strip() or not views:
        return ""
    from app.modules.ontology.resolver import concept_resolver

    try:
        resolution = await concept_resolver.resolve(text, user, scope_views=views)
    except Exception as exc:  # noqa: BLE001 - a hint only; grounding still fails closed
        logger.info("Business-term check unavailable: %s", type(exc).__name__)
        return ""
    if resolution.status != "ambiguous":
        return ""
    lines = []
    for item in resolution.ambiguities[:4]:
        choices = "; ".join(
            f"{candidate['qualified_name']}: {str(candidate.get('definition') or '')[:200]}"
            for candidate in item.candidates
        )
        lines.append(f"- '{item.term}' means one of: {choices}")
    return (
        "\n\n## Business terms with more than one meaning in this agent's business\n"
        + "\n".join(lines)
        + "\nAsk the user which one they mean, naming the choices, before any query "
        "(with request_human_input when it is available). "
        "Do not pick one and do not say you will check."
    )


@router.post("/{agent_id}/threads/{thread_id}/messages")
async def send_agent_message(
    agent_id: str,
    thread_id: str,
    body: AgentMessageRequest,
    request: Request,
    user: dict = Depends(get_current_user),
):
    """Run one agent turn and stream it as SSE.

    Composes the Phase 10 bounded loop with the agent's own registry and system
    prompt. Everything the loop guarantees — consent, iteration cap, redaction,
    delegate-first execution — is unchanged; only the configuration differs.
    """
    security = session_security(user)
    stamp = observation_context(security)
    attachments = body.prepared_attachments
    prompt = attachment_prompt(body.content, attachments)
    agent = await _require_agent(agent_id, user, platform=True)
    if agent.get("paused"):
        raise HTTPException(409, "This agent is paused. Ask its owner to resume it.")
    trial = body.trial_agent.model_dump(exclude_none=True) if body.trial_agent else None
    if trial is not None and agent.get("owner_name") != user["username"]:
        raise HTTPException(403, "Only the agent's owner can test unsaved instructions.")
    if is_dataviz_assistant(agent_id):
        # No agent grant: the views are the open dashboard's, the ontology's
        # for this question, then any other the active role can open.
        agent = dataviz_assistant_config(
            user["username"],
            semantic_view_ids=await scope_views(user, question=body.content),
        )
    user_name = user["username"]
    thread_row = await _require_agent_thread(thread_id, agent_id, user_name)
    from app.modules.agents.studio_service import studio_service

    # Capabilities switches: memory, skills and connector tools the caller
    # turned off stay out of their own chats.
    personal = await studio_service.get_preferences(user)
    learning_enabled = (
        personal.memory_enabled
        and agent_id != SKILL_AUTHOR_ID
        and await assistant_repository.learning_enabled(thread_id, user_name=user_name)
    )
    registry, system_prompt, budget, token_budget = await agent_service.build_loop_inputs(
        agent,
        disabled_skills=frozenset(personal.disabled_skills),
        blocked_connectors=frozenset(personal.disabled_connectors),
        blocked_tools=frozenset(
            tool for tool, permission in personal.connector_tools.items() if permission == "never"
        ),
        trial=trial,
    )

    if body.trial_skill is not None and agent_id != SKILL_AUTHOR_ID:
        # C2 "Try it": an unsaved skill joins this one turn as the caller's own
        # skill, with the same checks as saving; nothing about it is stored.
        from app.modules.agents.personal_skills import (
            check_files,
            parse_skill_document,
            with_references,
        )
        from app.modules.assistant.intelligence import SkillDefinition

        try:
            trial = parse_skill_document(body.trial_skill.document)
            trial_files = check_files(body.trial_skill.document, body.trial_skill.files)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        definition = SkillDefinition(
            name=trial["name"],
            summary=trial["description"],
            triggers=tuple(word.lower() for word in trial["description"].split()),
            body=with_references(trial["body"], trial_files),
            trust_level="user_skill",
        )
        registry.skill_definitions[trial["name"]] = definition
        system_prompt += (
            "\n\n## Skill on trial\nThe user is trying this unsaved skill. Follow it for "
            "this question.\n" + definition.prompt_body()
        )

    runtime = thread_store.register(
        thread_id=thread_id,
        user_name=user_name,
        title=thread_row["title"],
        workspace_file_id=thread_row.get("workspace_file_id"),
    )
    history = await assistant_repository.list_messages(thread_id, user_name=user_name)
    from app.modules.agents.personal_skills import SKILL_AUTHORING_PROMPT, is_skill_authoring
    from app.modules.assistant.tools import ToolRegistry

    #: Required tools whose output the server already gave this turn.
    dataviz_settled: tuple[str, ...] = ()
    #: The dashboard brief says the answer must be a question back.
    dataviz_question_back = False
    dataviz_aliases: dict[str, str] = {}
    dashboard_tools: tuple[str, ...] = ()
    if agent_id == SKILL_AUTHOR_ID or is_skill_authoring(body.content, history):
        from app.modules.agents.prompt import build_system_prompt

        registry = ToolRegistry()
        system_prompt = build_system_prompt({"name": "LakeStudio"}, actual_tools=[])
        system_prompt += "\n\n" + SKILL_AUTHORING_PROMPT
    elif agent_id != SKILL_AUTHOR_ID:
        native = body.dataviz.native_dashboard if body.dataviz is not None else None
        if is_dataviz_assistant(agent_id) or native is not None:
            # Native Dataviz dashboards (docs/arch-19-studio-dataviz.md): the
            # same loop gets tools that read and change them through the
            # native document service, as the caller.
            from app.modules.agents.tools import native_dataviz

            native_dataviz.register(registry)
            system_prompt += "\n\n" + native_dataviz.PROMPT
            if native is not None:
                text, settles = await native_dataviz.brief_settling(
                    user, native.model_dump(mode="json"))
                system_prompt += (
                    "\n\n## The native dashboard on screen\n"
                    "\"This dashboard\" means this one. Change it only with the native "
                    "dashboard tools.\n" + text
                )
                dataviz_settled += settles
                dataviz_question_back = bool(native_dataviz.ASKING_SETTLES & set(settles))
                if is_dataviz_assistant(agent_id):
                    # Numbers come from the dashboard's own datasets, and reading
                    # or changing it stays in reach whatever the planner chose.
                    from app.modules.agents.dataviz_assistant import DASHBOARD_ALIASES

                    for name in DASHBOARD_ALIASES:
                        registry.discard(name)
                    dataviz_aliases = dict(DASHBOARD_ALIASES)
                    dashboard_tools = native_dataviz.TOOL_NAMES
        if not is_dataviz_assistant(agent_id):
            # Studio artifacts (docs/design/lakespace/audit/impl-16-artifacts-core.md):
            # Astro reads them, proposes changes for review and makes new ones,
            # through the artifact service as the caller.
            from app.modules.agents.tools import studio_artifacts

            studio_artifacts.register(registry)
            system_prompt += "\n\n" + studio_artifacts.PROMPT
            if body.artifact is not None:
                system_prompt += await studio_artifacts.brief(user, body.artifact.turn_hints())
        system_prompt += await _business_terms_note(body.content, user, bound_view_ids(agent))
        try:
            from app.modules.agents.memory import ALL_CHATS_AGENT

            memories = []
            if personal.memory_enabled:
                memories = await memory_repository.list(
                    user_name=user_name,
                    agent_id=agent_id,
                    role_name=security.active_role,
                )
                # "All chats" memories apply in every agent's chats.
                memories += await memory_repository.list(
                    user_name=user_name,
                    agent_id=ALL_CHATS_AGENT,
                    role_name=security.active_role,
                )
            selected = await select_relevant_memories(memories, body.content)
            from app.modules.agents.memory import governed_memories, shared_memories

            selected = await governed_memories(selected, user)
            try:
                selected.extend(await select_relevant_memories(
                    await shared_memories(agent_id, user), body.content,
                ))
            except Exception as exc:
                logger.warning("Could not load shared knowledge: %s", type(exc).__name__)
            if selected:
                system_prompt += "\n\n" + memory_prompt(selected)
        except Exception as exc:
            logger.warning("Could not load agent memory: %s", type(exc).__name__)
    runtime.messages = [
        AssistantMessage(
            message_id=row["message_id"],
            role=row["role"],
            content=attachment_prompt(row["content"], row.get("attachments") or [])
            if row["role"] == "user"
            else row["content"],
            steps=row.get("steps") or [],
            created_at=row["created_at"],
            security_context=row.get("security_context"),
            attachments=row.get("attachments") or [],
        )
        for row in history
    ]

    run_id = str(uuid4())
    await run_journal.start(
        run_id=run_id,
        owner_name=user_name,
        agent_id=agent_id,
        thread_id=thread_id,
        role_name=security.active_role,
        session_id=security.session_id,
        security_version=security.security_context_version,
    )

    await assistant_repository.append_message(
        thread_id,
        user_name=user_name,
        role="user",
        content=body.content,
        security_context=stamp,
        attachments=attachments,
        agent_id=agent_id,
        learning_enabled=learning_enabled,
    )
    if attachments:
        await write_audit_log(
            event_type="AGENT_ATTACHMENT",
            user_name=user_name,
            action="send",
            object_type="AGENT_THREAD",
            object_name=thread_id,
            status="SUCCESS",
            session_id=user.get("session_id"),
        )
    runtime.messages.append(
        AssistantMessage(
            message_id=str(uuid4()),
            role="user",
            content=prompt,
            security_context=stamp,
            attachments=attachments,
        )
    )

    # The first question names the conversation. A thread created as "New chat"
    # and never renamed is unfindable in a history list. The agent's model
    # summarizes the question into a concise title; if the call is unavailable,
    # the bounded question itself is the honest fallback. The title is written
    # while the turn runs, so its model call does not delay the first activity,
    # and it is settled before the turn ends.
    title_task: asyncio.Task[None] | None = None
    if not any(row["role"] == "user" for row in history):
        async def name_thread() -> None:
            try:
                title = await _generate_thread_title(
                    body.content or attachments[0]["name"],
                    provider_id=agent.get("model_provider_id"),
                    model=agent.get("model_name"),
                )
                await assistant_repository.rename_thread(thread_id, title, user_name=user_name)
            except Exception:  # noqa: BLE001 - a title is not worth failing a turn
                logger.warning("Could not set the thread title")

        title_task = asyncio.create_task(name_thread())

    context = LoopContext(
        user_name=user_name,
        # The Dataviz assistant answers in text and tables: its visuals are
        # the dashboard beside it.
        intelligent_ui=agent_id != SKILL_AUTHOR_ID and not is_dataviz_assistant(agent_id),
        execution_timezone=configured_timezone(),
        database=await _resolve_database(agent, user),
        schema_name=agent.get("schema_name"),
        role=security.active_role,
        workspace_file_id=thread_row.get("workspace_file_id"),
        session_id=user.get("session_id"),
        thread_id=thread_id,
        dataviz=body.dataviz.turn_hints() if body.dataviz is not None else None,
        studio_artifact=body.artifact.turn_hints() if body.artifact is not None else None,
        settled_capabilities=dataviz_settled,
        question_back=dataviz_question_back,
        capability_aliases=dataviz_aliases,
        dashboard_tools=dashboard_tools,
        user=user,
        attachments=attachments,
        has_attachment_history=any(row.get("attachments") for row in history),
        routing_content=body.content or "Review the attached files.",
        agent_id=agent_id,
        agent_owner_name=agent.get("owner_name"),
        semantic_model_id=agent.get("semantic_model_id"),
        semantic_model_ids=agent.get("semantic_model_ids") or [],
        semantic_view_ids=bound_view_ids(agent),
        model_provider_id=agent.get("model_provider_id"),
        model_name=agent.get("model_name"),
        harness_mode="auto",
        instructions=system_prompt,
        run_id=run_id,
    )

    async def business_turn_hook(plan, current_context):
        from app.modules.agents.business_results import bind_business_hooks, planner_target
        from app.modules.agents.mission import mission_service
        from app.modules.agents.mission_schema import WorkIntent

        mission = await mission_service.for_turn(
            thread_id, user, operation_id=run_id, objective=body.content or "Review attached files",
            work_intent=WorkIntent(body.work_intent) if body.work_intent else plan.work_intent,
            public_work_steps=plan.public_work_steps, explicit=body.work_intent is not None,
            new_mission=body.new_mission,
            continue_mission_id=getattr(body, "continue_mission_id", None),
            semantic_target=planner_target(plan, current_context),
            screen_follow_up=bool(plan.intent_frame and (
                plan.intent_frame.refers_to_screen or plan.intent_frame.refers_to_previous_answer
            )),
            continuation_sink=lambda choice: setattr(
                current_context, "mission_continuation", choice.model_dump(mode="json")
            ),
        )
        if mission:
            mission = await mission_service.attach_run(mission.mission_id, run_id, user)
            if current_context.release_manifest:
                mission = await mission_service.record_release(
                    mission.mission_id, run_id, current_context.release_manifest, user,
                )
            current_context.mission_id = mission.mission_id
            bind_business_hooks(current_context, mission)
            return mission.model_dump(mode="json")
        return None

    async def business_cancelled():
        from app.modules.agents.mission import mission_service

        return bool(context.mission_id) and await mission_service.cancellation_requested(
            context.mission_id, user
        )

    context.business_cancelled = business_cancelled
    context.business_turn_hook = business_turn_hook
    context.requested_work_intent = body.work_intent
    context.start_new_mission = body.new_mission
    # The agent's own budget replaces the loop default; the loop still caps it.
    # A per-agent context token budget (NOVA-124) curates the transcript so a
    # long conversation cannot overflow the model window; ``None`` uses the
    # loop's default.
    context_manager = (
        ContextManager(token_budget=token_budget) if token_budget is not None else None
    )
    limits = loop_limits(agent)
    loop = AssistantLoop(
        provider=assistant_provider,
        registry=registry,
        max_iterations=limits.max_iterations,
        time_budget_seconds=float(budget),
        system_prompt=system_prompt,
        context_manager=context_manager,
        max_calls_per_tool=limits.max_calls_per_tool,
        iterative=limits.max_iterations > BUDGET_PROFILES["fast"].max_iterations,
        summarize_history=True,
        spend_limit=limits.spend_tokens,
        guards=GuardChain.from_policy(registry.harness_policy),
        # A Studio agent is autonomous: it never asks to run a tool. The role,
        # The gateway, the effects classifier and the per-call audit still apply;
        # questions about intent still go to the person (``ask_human``).
        approval_gate=False,
    )

    def resolve_consent(
        invocation: ToolInvocation, classification: str
    ) -> asyncio.Future[Decision]:
        approval_user = dict(context.user or user)
        future = consent_broker.open(
            invocation.tool_call_id,
            thread_id=thread_id,
            user=approval_user,
            classification=classification,
            run_id=run_id,
            tool_name=invocation.tool_name,
            summary=f"{classification} call to {invocation.tool_name}",
        )

        return future

    def ask_human(request_id: str, request: dict) -> asyncio.Future:
        # The same broker as approvals: only this login, role and security
        # version may answer, and only for this run and conversation.
        return consent_broker.open(
            request_id,
            thread_id=thread_id,
            user=dict(context.user or user),
            run_id=run_id,
            request=request,
        )

    context.ask_human = ask_human

    interruption_reason: str | None = None
    # Protocol v2 (ordered parts): one encoder per run, shared by the turn and
    # the producer so every frame of the run is numbered in one sequence.
    encoder = StudioStreamEncoder(run_id)
    delivered: list[str] = []

    async def generate() -> AsyncGenerator[str, None]:
        reply_parts: list[str] = []
        reply_stamp = stamp
        reply_message_id = str(uuid4())
        done_frame: str | None = None
        finish_reason: str | None = None
        turn_outcome: object = None
        # Agents answer people, not developers: no internal names on screen.
        from app.modules.assistant.plain_language import plain_frames

        plain = plain_frames()
        try:
            yield encoder.start(role=security.active_role)
            raw_frames = loop.run(
                thread=runtime,
                user_content=prompt,
                context=context,
                resolve_consent=resolve_consent,
                cancelled=lambda: False,
                model=body.model,
                provider_id=body.provider_id,
            )
            async with contextlib.aclosing(raw_frames):
                async for raw in raw_frames:
                    for frame in plain(raw):
                        if frame.startswith(f"event: {events.EVENT_TEXT_DELTA}"):
                            reply_parts.append(_text_from_frame(frame))
                        if frame.startswith("event: role_changed\n"):
                            reply_parts.clear()
                            reply_stamp = observation_context(
                                session_security(context.user or {})
                            )
                        if frame.startswith(f"event: {events.EVENT_DONE}\n"):
                            payload = json.loads(frame.split("data: ", 1)[1])
                            reply_message_id = payload["message_id"]
                            finish_reason = payload.get("finish_reason")
                            turn_outcome = payload.get("outcome")
                            done_frame = frame
                            continue
                        for encoded in encoder.translate(frame):
                            yield encoded
            for frame in plain.flush():
                reply_parts.append(_text_from_frame(frame))
                for encoded in encoder.translate(frame):
                    yield encoded
        except asyncio.CancelledError:
            finish_reason = "cancelled"
            done_frame = events.done(reply_message_id, finish_reason="cancelled")
        except GeneratorExit:
            finish_reason = interruption_reason or "cancelled"
            if title_task is not None:
                title_task.cancel()
            raise
        except Exception:  # noqa: BLE001 - never leak an internal trace
            finish_reason = "error"
            logger.exception("Agent stream failed")
            for encoded in encoder.translate(events.error(
                "internal_error", "The agent could not finish this answer. Please try again."
            )):
                yield encoded
            done_frame = events.done(reply_message_id, finish_reason="error")
        finally:
            if reply_parts or context.steps or context.pending_output or finish_reason:
                try:
                    steps = list(context.steps or [])
                    if finish_reason:
                        # The outcome is stored with the reason, so a reopened turn's
                        # rebuilt ``run.finished`` carries both.
                        steps.append({
                            "kind": "turn_outcome", "finish_reason": finish_reason,
                            **({"outcome": turn_outcome}
                               if isinstance(turn_outcome, dict)
                               and turn_outcome.get("finish_reason") == finish_reason else {}),
                        })
                    # A disconnect can happen after a query completed but before
                    # the final response compositor ran. Keep those redacted
                    # artifacts on the partial assistant turn instead of losing
                    # visible evidence on reload.
                    if context.pending_output:
                        steps.extend(context.pending_output)
                    # Record what context management did, so an Observability
                    # reader can explain a shrunken transcript (NOVA-124).
                    if context.context_stats and (
                        context.context_stats.get("dropped_turns")
                        or context.context_stats.get("cleared_tool_results")
                    ):
                        steps.insert(
                            0,
                            {"kind": "context", **context.context_stats},
                        )
                    # The delivered v2 events, so a reopened turn replays in the
                    # order it streamed. The terminal event follows this write and
                    # is rebuilt from the stored outcome.
                    steps.insert(0, journal_step(delivered))
                    async with asyncio.timeout(RUN_STORAGE_TIMEOUT_SECONDS):
                        await assistant_repository.append_message(
                            thread_id,
                            user_name=user_name,
                            role="assistant",
                            message_id=reply_message_id,
                            content="".join(reply_parts),
                            agent_id=agent_id,
                            model_name=agent.get("model_name"),
                            usage=context.usage,
                            steps=steps,
                            instructions=context.instructions,
                            security_context=(
                                reply_stamp
                                if reply_stamp
                                == observation_context(session_security(context.user or {}))
                                else None
                            ),
                        )
                except Exception as exc:
                    logger.warning("Could not persist the agent reply (%s)", type(exc).__name__)
                    raise RuntimeError("Agent reply persistence failed") from None
        if title_task is not None:
            # The conversation list reads the title once the turn ends.
            try:
                async with asyncio.timeout(THREAD_TITLE_WAIT_SECONDS):
                    await asyncio.shield(title_task)
            except TimeoutError:
                title_task.cancel()
        if done_frame is not None:
            for encoded in encoder.translate(done_frame):
                yield encoded

    stream_queue: asyncio.Queue[str | None] = asyncio.Queue(maxsize=128)
    subscriber_connected = True
    next_sequence = 0

    def sequence_frame(frame: str) -> str:
        nonlocal next_sequence
        # Text filtering can split precomposed frames. Number the final stream,
        # including mission updates, so delivery and journal replay agree.
        name, payload = parse_frame(frame)
        payload.pop("sequence", None)
        payload["run_id"] = run_id
        payload["seq"] = next_sequence
        next_sequence += 1
        numbered = (
            f"event: {name}\ndata: "
            f"{json.dumps(payload, separators=(',', ':'), default=events._json_default)}\n\n"
        )
        delivered.append(numbered)
        return numbered

    def terminal_delivered() -> bool:
        return bool(delivered) and frame_name(delivered[-1]) == RUN_FINISHED

    def queue_frame(frame: str | None) -> None:
        nonlocal subscriber_connected
        if not subscriber_connected:
            return
        try:
            stream_queue.put_nowait(frame)
        except asyncio.QueueFull:
            # The saved journal is the source for a slow client's replay.
            subscriber_connected = False
            while not stream_queue.empty():
                stream_queue.get_nowait()
            stream_queue.put_nowait(None)

    async def produce() -> None:
        nonlocal interruption_reason
        status = "failed"
        batch: list[str] = []

        async def keep_alive() -> None:
            from app.core.redis import session_store

            next_heartbeat = asyncio.get_running_loop().time() + 15
            while True:
                await asyncio.sleep(0.5)
                try:
                    if session_store._redis is not None and await session_store._redis.get(
                        f"lakespace:agent-run:cancel:{run_id}"
                    ):
                        task.cancel()
                        return
                    now = asyncio.get_running_loop().time()
                    if now >= next_heartbeat:
                        await run_journal.heartbeat(run_id)
                        next_heartbeat = now + 15
                except Exception as exc:
                    logger.warning("Could not renew agent run lease (%s)", type(exc).__name__)

        heartbeat_task = asyncio.create_task(keep_alive())

        async def flush(*, project_mission: bool = True) -> None:
            if not batch:
                return
            # One deadline bounds the whole flush; each part keeps its own cause.
            deadline = asyncio.get_running_loop().time() + RUN_STORAGE_TIMEOUT_SECONDS
            async with asyncio.timeout_at(deadline):
                await run_journal.append_batch(run_id, list(batch))
            batch.clear()
            if project_mission and context.mission_id:
                from app.modules.agents.mission import mission_service

                try:
                    async with asyncio.timeout_at(deadline):
                        update = await mission_service.stream_update(run_id, user)
                except TimeoutError:
                    raise _RunStepTimedOut() from None
                if update:
                    update = sequence_frame(update)
                    async with asyncio.timeout_at(deadline):
                        await run_journal.append_batch(run_id, [update])
                    queue_frame(update)

        iterator = generate()
        try:
            async for frame in iterator:
                terminal = frame_name(frame) == RUN_FINISHED
                if terminal:
                    # Persist the final projection before numbering completion;
                    # a failed projection must not publish a successful done.
                    await flush()
                frame = sequence_frame(frame)
                if frame_name(frame) == ROLE_CHANGED:
                    async with asyncio.timeout(RUN_STORAGE_TIMEOUT_SECONDS):
                        await run_journal.block_replay_after_role_change(run_id)
                if not terminal:
                    queue_frame(frame)
                batch.append(frame)
                if len(batch) >= 32 or frame_name(frame) in FLUSH_EVENTS:
                    await flush(project_mission=not terminal)
                if terminal:
                    queue_frame(frame)
                    payload = json.loads(frame.split("data: ", 1)[1])
                    if payload.get("finish_reason") == "stop":
                        status = "completed"
                    elif payload.get("finish_reason") == "cancelled":
                        status = "cancelled"
                    elif payload.get("finish_reason") == "interrupted":
                        status = "interrupted"
        except asyncio.CancelledError:
            status = "cancelled"
            interruption_reason = "cancelled"
            for raw in encoder.finish(
                {"message_id": "", "finish_reason": "cancelled",
                 "outcome": stopped_outcome("cancelled", ReasonCode.STOPPED)},
                force=not terminal_delivered(),
            ):
                frame = sequence_frame(raw)
                queue_frame(frame)
                batch.append(frame)
        except Exception as exc:
            status = "interrupted"
            interruption_reason = "interrupted"
            stop_reason = ReasonCode.PERSISTENCE_UNAVAILABLE
            if isinstance(exc, _RunStepTimedOut):
                logger.warning("Agent run stopped: a progress step timed out")
                stop_reason = ReasonCode.TIMEOUT
                stop_error = events.error(
                    "run_timed_out",
                    "The run stopped because a check took too long to respond. "
                    "Review saved steps and check any actions before trying again.",
                )
            else:
                logger.warning("Agent run persistence failed (%s)", type(exc).__name__)
                stop_error = events.error(
                    "run_persistence_unavailable",
                    "The run stopped because its progress could not be saved. "
                    "Review saved steps and check any actions before trying again.",
                )
            # An uncertain journal write must stop iteration before another tool
            # can run. Preserve the error even if storage remains unavailable.
            batch.clear()
            for raw in [
                *encoder.translate(stop_error),
                *encoder.finish(
                    {"message_id": "", "finish_reason": "interrupted",
                     # The run did not fail in its work: its progress could not be
                     # saved, or a check it waited on did not answer in time.
                     "outcome": stopped_outcome("interrupted", stop_reason)},
                    force=not terminal_delivered(),
                ),
            ]:
                frame = sequence_frame(raw)
                queue_frame(frame)
                batch.append(frame)
        finally:
            heartbeat_task.cancel()
            try:
                async with asyncio.timeout(RUN_STORAGE_TIMEOUT_SECONDS):
                    await asyncio.gather(heartbeat_task, return_exceptions=True)
                    try:
                        await iterator.aclose()
                    except Exception as exc:
                        logger.warning("Could not save closed agent reply (%s)", type(exc).__name__)
                    try:
                        await flush(project_mission=False)
                    except Exception as exc:
                        logger.warning("Could not flush agent run events (%s)", type(exc).__name__)
                    await run_journal.finish(run_id, status)
                    await write_audit_log(
                        event_type="AGENT_RUN",
                        user_name=user_name,
                        action="FINISH",
                        object_type="AGENT_RUN",
                        object_name=run_id,
                        status="SUCCESS" if status == "completed" else "FAILED",
                        active_role=security.active_role,
                        session_id=user.get("session_id"),
                    )
            except Exception as exc:
                logger.warning("Could not finalize agent run (%s)", type(exc).__name__)
            finally:
                queue_frame(None)

    task = asyncio.create_task(produce())
    _active_run_tasks.add(task)
    task.add_done_callback(_active_run_tasks.discard)

    async def stream() -> AsyncIterator[str]:
        from app.modules.agents.public_projections import sanitize_workflow_sse

        nonlocal subscriber_connected
        try:
            while True:
                frame = await stream_queue.get()
                if frame is None:
                    return
                yield sanitize_workflow_sse(frame)
        finally:
            subscriber_connected = False

    return StreamingResponse(
        stream(),
        media_type=events.SSE_MEDIA_TYPE,
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
            "X-LakeSpace-Run-ID": run_id,
        },
    )


@router.post("/{agent_id}/threads/{thread_id}/runs/{run_id}/inputs/{request_id}")
async def answer_agent_input(
    agent_id: str,
    thread_id: str,
    run_id: str,
    request_id: str,
    body: HumanInputAnswerRequest,
    user: dict = Depends(get_current_user),
):
    """Answer one human-in-the-loop request of a running turn.

    Approvals take ``allow_once`` or ``deny``; questions, forms and choices take
    ``answer`` with an ``answer`` payload, or ``decline``. The
    request must still be pending for this run and conversation, under the
    caller's login, active role and security-context version; anything else is
    a 404 that does not reveal whether the request exists.
    """
    from app.modules.assistant import human_input

    await _require_agent(agent_id, user, platform=True)
    await _require_agent_thread(thread_id, agent_id, user["username"])
    request = consent_broker.request_for(
        request_id, user=user, run_id=run_id, thread_id=thread_id,
    )
    if request is None:
        # An approval held by another process is answered through its record.
        recorded = await consent_broker.pending(request_id, user=user)
        if (
            recorded is not None and not recorded.local
            and recorded.run_id == run_id and recorded.thread_id == thread_id
        ):
            request = {"kind": "approval", "classification": recorded.classification}
    if request is None:
        raise HTTPException(status_code=404, detail="This request is no longer waiting")

    kind = request.get("kind")
    approval_actions = {"allow_once", "deny"}
    if (kind == "approval") != (body.action in approval_actions):
        raise HTTPException(status_code=422, detail="That answer does not fit this request")

    decision: object
    status: str
    if kind == "approval":
        allowed = body.action == "allow_once"
        decision = allowed
        status = human_input.ALLOWED if allowed else human_input.DENIED
    elif body.action == "decline":
        decision = human_input.declined()
        status = decision.status
    else:
        try:
            decision = human_input.validate_answer(request, body.answer)
        except human_input.HumanInputError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None
        status = decision.status
    if kind == "approval":
        # Recorded in PostgreSQL first; applied once where the run waits.
        try:
            decided = await consent_broker.decide(request_id, bool(decision), user=user)
        except (ConsentExpiredError, ConsentDecisionConflictError):
            decided = None
        if decided is None or decided.status == "cancelled":
            raise HTTPException(status_code=404, detail="This request is no longer waiting")
    elif not consent_broker.resolve(request_id, decision, user=user):
        raise HTTPException(status_code=404, detail="This request is no longer waiting")
    await write_audit_log(
        event_type="AGENT_RUN", user_name=user["username"], action="HUMAN_INPUT",
        object_type="AGENT_RUN", object_name=run_id, status="SUCCESS",
        active_role=session_security(user).active_role, session_id=user.get("session_id"),
        decision=f"{kind}:{status}",
    )
    return {"request_id": request_id, "status": status}


@router.post("/{agent_id}/tool-calls/{tool_call_id}/decision")
async def resolve_agent_tool_call(
    agent_id: str,
    tool_call_id: str,
    body: ConsentDecisionRequest,
    user: dict = Depends(get_current_user),
):
    """Allow or deny a pending agent action, for its owner's own login only."""
    await _require_agent(agent_id, user, platform=True)
    pending = await consent_broker.pending(tool_call_id, user=user)
    if pending is None or pending.principal != user["username"]:
        raise HTTPException(status_code=404, detail="Tool call not found")
    allowed = body.decision == "allow_once"
    try:
        decided = await consent_broker.decide(tool_call_id, allowed, user=user)
    except ConsentExpiredError:
        raise HTTPException(status_code=409, detail="This approval request has expired") from None
    except ConsentDecisionConflictError:
        raise HTTPException(
            status_code=409, detail="This approval request was already answered differently",
        ) from None
    if decided is None:
        raise HTTPException(status_code=404, detail="Tool call not found")
    return ConsentDecisionResponse(tool_call_id=tool_call_id, status=decided.status)
