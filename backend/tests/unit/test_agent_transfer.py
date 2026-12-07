"""Transfer ownership never widens access and names what the recipient lacks."""

from __future__ import annotations

from contextlib import asynccontextmanager
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.modules.agents import transfer
from app.modules.users import directory

AGENT = {"agent_id": "a1", "owner_name": "dwicky", "config_revision": "r1",
         "default_tools": ["semantic_query"], "default_skills": [], "discoverable_skills": []}
USER = {"username": "dwicky", "roles": ["ANALYST"], "assigned_roles": ["ANALYST"],
        "active_role": "ANALYST", "security_context_version": 1, "session_id": "s"}


class Store:
    def __init__(self, subject):
        self.subject = subject
        self.transfer_agent = AsyncMock(return_value="r2")

    async def transfer_subject(self, _agent_id):
        return self.subject


@pytest.fixture
def store(monkeypatch):
    holder = Store(dict(AGENT))

    @asynccontextmanager
    async def metadata(*_args, **_kwargs):
        yield holder

    import app.modules.agents.metadata_repository as metadata_repository

    monkeypatch.setattr(metadata_repository, "agent_metadata", metadata)
    people = {"sara": ["FINANCE", "ANALYST"], "dwicky": []}

    async def user_roles(actor, name):
        assert actor.principal == "dwicky"
        return people.get(name)

    monkeypatch.setattr(directory, "user_roles", user_roles)
    monkeypatch.setattr(transfer, "write_audit_log", AsyncMock())
    return holder


def deps(*items):
    return AsyncMock(return_value=list(items))


async def test_a_recipient_whose_roles_reach_every_source_receives_the_agent(store, monkeypatch):
    import app.modules.access_control.service as acs
    import app.modules.agents.access as access

    monkeypatch.setattr(access, "resolve_agent_dependencies",
                        deps(("semantic_view", "sv1"), ("table", "sales_db.orders")))
    effective = AsyncMock(side_effect=lambda **kw: {
        "object_access": ["SELECT"] if kw["active_role"] == "ANALYST" else []})
    monkeypatch.setattr(acs.access_control_service, "effective_access", effective)
    result = await transfer.transfer_agent("a1", " sara ", USER)
    assert result == {"agent_id": "a1", "owner_name": "sara", "previous_owner": "dwicky",
                      "config_revision": "r2"}
    store.transfer_agent.assert_awaited_once_with("a1", "sara", expected_config_revision="r1")
    transfer.write_audit_log.assert_awaited_once()
    assert transfer.write_audit_log.await_args.kwargs["action"] == "TRANSFER_OWNERSHIP"


async def test_a_recipient_without_access_is_refused_by_name(store, monkeypatch):
    import app.modules.access_control.service as acs
    import app.modules.agents.access as access

    monkeypatch.setattr(access, "resolve_agent_dependencies", deps(
        ("table", "sales_db.orders"), ("table", "finance_db.ledger"), ("search_index", "policies")))
    monkeypatch.setattr(acs.access_control_service, "effective_access", AsyncMock(
        side_effect=lambda **kw: {
            "object_access": ["SELECT"] if "orders" in kw["resource"] else []}))
    store.subject["default_tools"] = ["semantic_query", "mcp:github:merge_pr"]
    with pytest.raises(HTTPException) as refused:
        await transfer.transfer_agent("a1", "sara", USER)
    assert refused.value.status_code == 409
    detail = refused.value.detail
    assert "tool mcp:github:merge_pr" in detail and "table finance_db.ledger" in detail
    assert "search index policies" in detail and "sales_db.orders" not in detail
    store.transfer_agent.assert_not_awaited()


async def test_a_non_owner_gets_not_found_and_unknown_people_are_refused(store, monkeypatch):
    store.subject = None
    with pytest.raises(HTTPException) as missing:
        await transfer.transfer_agent("a1", "sara", {**USER, "username": "sara"})
    assert missing.value.status_code == 404
    store.subject = dict(AGENT)
    with pytest.raises(HTTPException) as unknown:
        await transfer.transfer_agent("a1", "nobody", USER)
    assert unknown.value.status_code == 400 and "nobody" in unknown.value.detail
    with pytest.raises(HTTPException) as same:
        await transfer.transfer_agent("a1", "dwicky", USER)
    assert same.value.status_code == 400
    store.transfer_agent.assert_not_awaited()


async def test_a_skill_moves_only_when_shared_with_a_role_of_the_recipient(store, monkeypatch):
    import app.modules.agents.access as access
    from app.modules.agents.repository import agent_repository

    monkeypatch.setattr(access, "resolve_agent_dependencies", deps())
    monkeypatch.setattr(agent_repository, "list_skills", AsyncMock(return_value=[
        {"skill_id": "k1", "name": "month_end_close"},
        {"skill_id": "k2", "name": "churn_signals"}]))
    monkeypatch.setattr(agent_repository, "skill_roles",
                        AsyncMock(return_value={"k1": ["FINANCE"], "k2": ["SALES"]}))
    store.subject["default_skills"] = ["month_end_close", "native-ml"]
    store.subject["discoverable_skills"] = ["churn_signals"]
    with pytest.raises(HTTPException) as refused:
        await transfer.transfer_agent("a1", "sara", USER)
    assert "skill churn_signals" in refused.value.detail
    assert "month_end_close" not in refused.value.detail and "native-ml" not in refused.value.detail
    store.subject["discoverable_skills"] = []
    assert (await transfer.transfer_agent("a1", "sara", USER))["owner_name"] == "sara"
