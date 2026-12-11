"""Studio Capabilities (C1–C4): skills, connectors and memory for the caller."""

from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.core.metadata_db import MetadataPermissionDenied
from app.modules.agents import capability_center, registry, studio_router
from app.modules.agents.memory import ALL_CHATS_AGENT, MANUAL_SOURCE, memory_repository
from app.modules.agents.repository import agent_repository
from app.modules.agents.studio_schemas import StudioPreferences, StudioPreferencesUpdate
from app.modules.agents.studio_service import StudioService, studio_service
from app.modules.assistant.tools import ToolRegistry

USER = {"username": "alice", "active_role": "ANALYST", "roles": ["ANALYST"], "session_id": "s"}
NOW = datetime(2026, 11, 30, 9, 0)


def frame(run_part: str, skill: str) -> str:
    return (
        'event: part.start\ndata: {"part_id":"' + run_part + '","type":"tool",'
        '"tool_name":"load_skill","skill_name":"' + skill + '"}'
    )


def test_skill_uses_count_each_tool_call_once():
    frames = [
        ("r1", frame("p1", "retail-refunds")),
        ("r1", frame("p1", "retail-refunds")),  # the same part delivered twice
        ("r1", frame("p2", "retail-refunds")),
        ("r2", frame("p1", "retail-refunds")),
        ("r2", frame("p3", "weekly-sales-memo")),
    ]
    assert capability_center.count_skill_uses(frames) == {
        "retail-refunds": 3,
        "weekly-sales-memo": 1,
    }


async def test_skill_catalog_lists_mine_and_builtin_with_switch_and_usage(monkeypatch):
    monkeypatch.setattr(agent_repository, "list_skills", AsyncMock(return_value=[
        {"skill_id": "s1", "name": "retail-refunds", "description": "Refunds", "source": "user"},
        {"skill_id": "s2", "name": "draft-store-email", "description": "Email", "source": "user"},
    ]))
    monkeypatch.setattr(studio_service, "get_preferences", AsyncMock(
        return_value=StudioPreferences(disabled_skills=["draft-store-email"])))
    monkeypatch.setattr(capability_center, "skill_usage", AsyncMock(
        return_value={"retail-refunds": 214}))
    catalog = await capability_center.skill_catalog(USER, "ANALYST")
    mine = [item for item in catalog.skills if item.source == "mine"]
    assert [(i.name, i.enabled, i.used_30d) for i in mine] == [
        ("retail-refunds", True, 214), ("draft-store-email", False, 0)]
    builtin = [item for item in catalog.skills if item.source == "builtin"]
    assert builtin and all(item.read_only for item in builtin)
    # Console-only platform skills (SQL authoring) never appear as Studio skills.
    from app.modules.assistant.skill_registry import skill_library

    names = {item.name for item in builtin}
    assert names == {skill.name for skill in skill_library.skills if skill.for_agents}


async def test_connector_catalog_keeps_admin_status_and_applies_caller_switches(monkeypatch):
    monkeypatch.setattr(agent_repository, "list_mcp_servers", AsyncMock(return_value=[
        {"server_id": "drive", "name": "Google Drive", "description": "Files", "is_active": True},
        {"server_id": "wiki", "name": "Company wiki", "description": "Wiki", "is_active": False},
        {"server_id": "jira", "name": "Jira", "description": "Issues", "is_active": True},
    ]))
    monkeypatch.setattr(agent_repository, "list_tools", AsyncMock(return_value=[
        {"tool_id": "t2", "name": "read_file", "description": "", "source": "mcp:drive",
         "is_enabled": True},
        {"tool_id": "t1", "name": "delete_file", "description": "", "source": "mcp:drive",
         "is_enabled": True},
        {"tool_id": "t3", "name": "hidden", "description": "", "source": "mcp:drive",
         "is_enabled": False},
    ]))
    monkeypatch.setattr(studio_service, "get_preferences", AsyncMock(return_value=StudioPreferences(
        disabled_connectors=["jira"], connector_tools={"t1": "never"})))
    catalog = await capability_center.connector_catalog(USER)
    views = {view.server_id: view for view in catalog.connectors}
    assert (views["drive"].status, views["drive"].enabled) == ("listed", True)
    assert [(t.name, t.permission) for t in views["drive"].tools] == [
        ("delete_file", "never"), ("read_file", "allow")]
    assert (views["wiki"].status, views["wiki"].enabled) == ("disabled", False)
    assert (views["jira"].status, views["jira"].enabled) == ("listed", False)
    assert catalog.can_manage is False
    admin = await capability_center.connector_catalog(
        {**USER, "active_role": "ACCOUNTADMIN", "roles": ["ACCOUNTADMIN"]})
    assert admin.can_manage is True


def test_memory_view_labels_scope_and_source():
    base = {"memory_id": "m1", "fact": "Use net revenue.", "created_at": NOW, "updated_at": NOW,
            "source_quote": "x", "fact_key": "k", "user_name": "alice", "role_name": "ANALYST"}
    shared = capability_center.memory_view(
        {**base, "agent_id": ALL_CHATS_AGENT, "source_thread_id": "th1"}, {}, {"th1": "Q4 pack"})
    assert (shared.scope, shared.agent_id, shared.source, shared.source_title) == (
        "all_chats", None, "chat", "Q4 pack")
    agent = capability_center.memory_view(
        {**base, "agent_id": "a1", "source_thread_id": MANUAL_SOURCE,
         "knowledge": {"visibility": "DOMAIN"}}, {"a1": "Revenue Analyst"}, {})
    assert (agent.scope, agent.agent_name, agent.source, agent.source_thread_id) == (
        "this_agent", "Revenue Analyst", "manual", None)
    assert agent.shared_definition is True


async def test_add_memory_defaults_to_all_chats_and_refuses_secrets(monkeypatch):
    upsert = AsyncMock(return_value="m9")
    monkeypatch.setattr(memory_repository, "upsert", upsert)
    body = capability_center.MemoryCreate(fact="  Show money as Rp  with B and M. ")
    assert await capability_center.add_memory(USER, "ANALYST", body) == "m9"
    kwargs = upsert.await_args.kwargs
    assert (kwargs["agent_id"], kwargs["source_thread_id"], kwargs["fact"]) == (
        ALL_CHATS_AGENT, MANUAL_SOURCE, "Show money as Rp with B and M.")
    assert kwargs["role_name"] == "ANALYST"

    upsert.side_effect = ValueError("Memory cannot contain credentials")
    with pytest.raises(HTTPException) as caught:
        await capability_center.add_memory(
            USER, "ANALYST", capability_center.MemoryCreate(fact="password is hunter2"))
    assert caught.value.status_code == 422
    assert "hunter2" not in str(caught.value.detail)


async def test_add_memory_for_this_agent_requires_the_callers_agent(monkeypatch):
    monkeypatch.setattr(agent_repository, "get_agent", AsyncMock(return_value=None))
    with pytest.raises(HTTPException) as caught:
        await capability_center.add_memory(USER, "ANALYST", capability_center.MemoryCreate(
            fact="Board decks use 16:9.", scope="this_agent", agent_id="someone-elses"))
    assert caught.value.status_code == 404


async def test_edit_and_delete_resolve_the_memory_inside_the_callers_role(monkeypatch):
    find = AsyncMock(return_value=None)
    monkeypatch.setattr(memory_repository, "find", find)
    with pytest.raises(HTTPException) as caught:
        await capability_center.edit_memory(
            USER, "ANALYST", "m1", capability_center.MemoryUpdate(fact="New fact."))
    assert caught.value.status_code == 404
    assert await capability_center.delete_memory(USER, "ANALYST", "m1") is False
    find.assert_awaited_with("m1", user_name="alice", role_name="ANALYST")

    find.return_value = {"memory_id": "m1", "agent_id": "a1"}
    edit = AsyncMock()
    monkeypatch.setattr(memory_repository, "edit", edit)
    await capability_center.edit_memory(
        USER, "ANALYST", "m1", capability_center.MemoryUpdate(fact="New fact."))
    edit.assert_awaited_once_with(
        "m1", user_name="alice", agent_id="a1", role_name="ANALYST", fact="New fact.")


async def test_clear_memory_stops_when_nothing_more_can_be_removed(monkeypatch):
    rows = [{"memory_id": "m1", "agent_id": "a1"}, {"memory_id": "m2", "agent_id": ALL_CHATS_AGENT}]
    listing = AsyncMock(side_effect=[(rows, 2), (rows[1:], 1)])
    monkeypatch.setattr(memory_repository, "list_all", listing)
    monkeypatch.setattr(memory_repository, "delete", AsyncMock(side_effect=[True, False, False]))
    assert await capability_center.clear_memory(USER, "ANALYST") == 1


async def test_memory_edit_refuses_shared_definitions_and_credentials(monkeypatch):
    with pytest.raises(HTTPException) as caught:
        await memory_repository.edit(
            "m1", user_name="alice", agent_id="a1", role_name="ANALYST", fact="api_key is abc")
    assert caught.value.status_code == 422
    with pytest.raises(HTTPException) as caught:
        await memory_repository.edit(
            "m1", user_name="alice", agent_id="a1", role_name="ANALYST", fact="Why?")
    assert caught.value.status_code == 422


async def test_preferences_round_trip_capability_switches(monkeypatch):
    stored: dict[str, str | None] = {}

    async def write_values(_actor, _owner, changes):
        stored.update(changes)
        return {}

    async def read_values(_actor, _owner, keys):
        return {key: stored[key] for key in keys if key in stored}

    monkeypatch.setattr("app.modules.agents.studio_service.write_values", write_values)
    monkeypatch.setattr("app.modules.agents.studio_service.read_values", read_values)
    monkeypatch.setattr(
        "app.modules.agents.studio_service.actor_for",
        lambda _user: SimpleNamespace(principal="alice"))
    patch = StudioPreferencesUpdate(
        memory_enabled=False, disabled_skills=["b", "a", "a"],
        connector_tools={"t2": "never", "t1": "allow"}).model_dump(exclude_unset=True)
    prefs = await StudioService().update_preferences(USER, patch)
    assert stored["studio.disabled_skills"] == '["a","b"]'
    assert stored["studio.memory_enabled"] == "false"
    assert prefs.memory_enabled is False
    assert prefs.disabled_skills == ["a", "b"]
    assert prefs.connector_tools == {"t1": "allow", "t2": "never"}


def test_connector_permission_has_no_ask_setting():
    with pytest.raises(ValueError):
        StudioPreferencesUpdate(connector_tools={"t1": "ask"})


async def test_unadmitted_preference_keys_fail_with_a_plain_reason(monkeypatch):
    monkeypatch.setattr(
        studio_service, "update_preferences", AsyncMock(side_effect=MetadataPermissionDenied()))
    with pytest.raises(HTTPException) as caught:
        await studio_router.update_studio_settings(
            StudioPreferencesUpdate(memory_enabled=False), USER)
    assert caught.value.status_code == 503


async def test_blocked_connectors_and_tools_stay_out_of_the_turn(monkeypatch):
    server = {"server_id": "drive", "name": "Drive", "is_active": True, "transport": "http",
              "owner_name": "__lakespace__"}
    tools = [
        {"tool_id": "t1", "name": "read_file", "source": "mcp:drive", "is_enabled": True},
        {"tool_id": "t2", "name": "delete_file", "source": "mcp:drive", "is_enabled": True},
    ]
    monkeypatch.setattr(agent_repository, "list_tools", AsyncMock(return_value=tools))
    monkeypatch.setattr(agent_repository, "list_mcp_servers", AsyncMock(return_value=[server]))
    agent = {"default_tools": ["mcp:t1", "mcp:t2"]}

    allowed = ToolRegistry()
    await registry.add_mcp_tools(allowed, agent, blocked_tools=frozenset({"t2"}))
    assert sorted(allowed.names()) == ["mcp_t1"]

    none = ToolRegistry()
    await registry.add_mcp_tools(none, agent, blocked_servers=frozenset({"drive"}))
    assert none.names() == []


def test_capability_routes_sit_before_the_agent_routes():
    paths = {route.path for route in studio_router.router.routes}
    assert {
        "/studio/capabilities/skills",
        "/studio/capabilities/connectors",
        "/studio/memories",
        "/studio/memories/summary",
        "/studio/memories/{memory_id}",
    } <= paths


async def test_studio_identity_sends_no_resource_group_query(monkeypatch):
    """The engine has no resource groups or warehouses: Studio's identity
    lists none and sends nothing to the engine for them (QA D14)."""
    from app.modules.agents import studio_service as module
    from app.modules.query.service import query_service

    async def refuse(*_args, **_kwargs):
        raise AssertionError("Studio identity sent a statement")

    monkeypatch.setattr(query_service, "execute", refuse)
    monkeypatch.setattr(module, "is_news_enabled", AsyncMock(return_value=False))
    monkeypatch.setattr(module, "actor_for", lambda user: object())
    identity = await StudioService().identity(USER)
    assert identity.warehouses == [] and identity.active_warehouse is None
    assert identity.username == "alice"
