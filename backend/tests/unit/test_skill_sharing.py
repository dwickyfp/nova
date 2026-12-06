"""Sharing a skill with roles (0090): who may share, and that it adds no access."""

from __future__ import annotations

from datetime import datetime
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.modules.agents import router, skill_sharing
from app.modules.agents.repository import agent_repository
from app.modules.agents.schemas import SkillCreateRequest
from app.modules.agents.service import agent_service

OWNER = {"username": "dwicky", "active_role": "ANALYST", "roles": ["ANALYST", "FINANCE"],
         "assigned_roles": ["ANALYST", "FINANCE"], "session_id": "s1",
         "security_context_version": 1}
ADMIN = {**OWNER, "username": "sec", "active_role": "SECURITYADMIN",
         "roles": ["SECURITYADMIN"], "assigned_roles": ["SECURITYADMIN"]}


def skill(owner="dwicky", name="supplier_scorecard", skill_id="k1"):
    return {"skill_id": skill_id, "owner_name": owner, "name": name,
            "description": "How a supplier is performing",
            "body": "---\nname: x\ndescription: y\n---\n1. Read supply_db.deliveries.\n",
            "scope": "user", "created_at": datetime(2026, 12, 1),
            "updated_at": datetime(2026, 12, 1)}


@pytest.fixture
def store(monkeypatch):
    monkeypatch.setattr(agent_repository, "get_skill", AsyncMock(return_value=skill()))
    monkeypatch.setattr(agent_repository, "skill_roles", AsyncMock(return_value={}))
    monkeypatch.setattr(agent_repository, "set_skill_roles",
                        AsyncMock(side_effect=lambda _id, *, owner_name, roles: roles))
    monkeypatch.setattr(skill_sharing, "write_audit_log", AsyncMock())
    return agent_repository


async def test_the_owner_shares_with_roles_they_hold_and_it_is_audited(store):
    shared = await skill_sharing.share_skill("k1", [" FINANCE", "ANALYST", "FINANCE"], OWNER)
    assert shared == ["ANALYST", "FINANCE"]
    store.set_skill_roles.assert_awaited_once_with(
        "k1", owner_name="dwicky", roles=["ANALYST", "FINANCE"])
    audit = skill_sharing.write_audit_log.await_args.kwargs
    assert (audit["action"], audit["object_name"], audit["user_name"]) == ("SHARE", "k1", "dwicky")
    assert "ANALYST, FINANCE" in audit["sql_text"]


async def test_an_unchanged_sharing_writes_no_audit_entry(store):
    store.skill_roles.return_value = {"k1": ["FINANCE"]}
    await skill_sharing.share_skill("k1", ["FINANCE"], OWNER)
    skill_sharing.write_audit_log.assert_not_awaited()


async def test_a_role_the_owner_does_not_hold_is_refused(store):
    with pytest.raises(HTTPException) as refused:
        await skill_sharing.share_skill("k1", ["PROCUREMENT"], OWNER)
    assert refused.value.status_code == 422 and "PROCUREMENT" in refused.value.detail
    store.set_skill_roles.assert_not_awaited()


async def test_a_reader_cannot_change_someone_elses_sharing(store):
    reader = {**OWNER, "username": "sara"}
    with pytest.raises(HTTPException) as refused:
        await skill_sharing.share_skill("k1", [], reader, owner_name="dwicky")
    assert refused.value.status_code == 404
    store.get_skill.return_value = None
    with pytest.raises(HTTPException) as missing:
        await skill_sharing.share_skill("k1", ["ANALYST"], reader)
    assert missing.value.status_code == 404
    store.set_skill_roles.assert_not_awaited()


async def test_a_security_admin_changes_any_skills_sharing(store):
    shared = await skill_sharing.share_skill("k1", ["PROCUREMENT"], ADMIN, owner_name="dwicky")
    assert shared == ["PROCUREMENT"]
    store.set_skill_roles.assert_awaited_once_with("k1", owner_name="dwicky",
                                                   roles=["PROCUREMENT"])
    store.get_skill.assert_not_awaited()


def test_role_names_are_checked():
    with pytest.raises(HTTPException) as bad:
        skill_sharing.clean_roles(["FINANCE; DROP"])
    assert bad.value.status_code == 422
    with pytest.raises(HTTPException):
        skill_sharing.clean_roles([f"R{i}" for i in range(40)])


async def test_creating_a_shared_skill_checks_the_roles_first(store, monkeypatch):
    from app.modules.agents import personal_skills

    save = AsyncMock(return_value=skill())
    monkeypatch.setattr(personal_skills, "save_skill", save)
    body = SkillCreateRequest(name="supplier_scorecard", body="1. Step", shared_roles=["FINANCE"])
    view = await router.create_skill(body, OWNER)
    assert view.shared_roles == ["FINANCE"]
    assert "shared_roles" not in save.await_args.args[0]
    with pytest.raises(HTTPException) as refused:
        await router.create_skill(
            SkillCreateRequest(name="other", body="x", shared_roles=["PROCUREMENT"]), OWNER)
    assert refused.value.status_code == 422
    assert save.await_count == 1


async def test_the_list_shows_skills_shared_with_the_active_role_read_only(store, monkeypatch):
    monkeypatch.setattr(agent_repository, "list_skills", AsyncMock(return_value=[skill()]))
    monkeypatch.setattr(agent_repository, "list_shared_skills", AsyncMock(return_value=[
        skill("sara", "month_end_close", "k2"), skill("sara", "supplier_scorecard", "k3")]))
    store.skill_roles.return_value = {"k1": ["FINANCE"], "k2": ["ANALYST"]}
    monkeypatch.setattr(router, "_skill_figures", AsyncMock())
    listed = {view.skill_id: view for view in (await router.list_skills(OWNER)).skills}
    assert listed["k1"].shared_roles == ["FINANCE"] and not listed["k1"].read_only
    assert listed["k2"].read_only and listed["k2"].owner_name == "sara"
    assert "k3" not in listed  # your own skill of that name wins


async def test_a_shared_skill_adds_instructions_and_no_tool(monkeypatch):
    """The run still reads data under the asking person's role: no tool or grant is added."""
    monkeypatch.setattr(agent_repository, "list_skills", AsyncMock(return_value=[]))
    agent = {"owner_name": "dwicky", "name": "Procurement Q&A",
             "default_tools": ["load_skill"], "default_skills": ["supplier_scorecard"]}
    monkeypatch.setattr(agent_repository, "list_shared_skills", AsyncMock(return_value=[]))
    without, _, _, _ = await agent_service.build_loop_inputs(agent)
    files = AsyncMock(return_value=[])
    monkeypatch.setattr(agent_repository, "skill_file_contents", files)
    monkeypatch.setattr(agent_repository, "list_shared_skills", AsyncMock(return_value=[
        {**skill("sara"), "files": [{"name": "t.csv"}]}]))
    registry, _, _, _ = await agent_service.build_loop_inputs(agent)
    definition = registry.skill_definitions["supplier_scorecard"]
    assert definition.trust_level == "user_skill" and "supply_db.deliveries" in definition.body
    assert sorted(registry.names()) == sorted(without.names())
    files.assert_awaited_once_with("k1", owner_name="sara")
