from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.main import app as _app
from app.modules.agents.tools.create_agent import create_agent_tool
from app.modules.agents.tools.create_semantic_model import create_semantic_model_tool
from app.modules.assistant.tools import ToolInvocation
from app.modules.query.repository import QueryResult


@pytest.mark.asyncio
async def test_create_agent_cannot_silently_update_existing_name(monkeypatch) -> None:
    assert _app is not None
    list_agents = AsyncMock(return_value=[{"agent_id": "existing", "name": "analyst"}])
    update_agent = AsyncMock()
    available_views = AsyncMock(return_value=[])
    monkeypatch.setattr(
        "app.modules.agents.tools.create_agent.agent_repository.list_agents", list_agents
    )
    monkeypatch.setattr(
        "app.modules.agents.tools.create_agent.agent_repository.update_agent", update_agent
    )
    monkeypatch.setattr(
        "app.modules.intelligence.semantic_views.semantic_view_service.list_active_for_agent",
        available_views,
    )
    outcome = await create_agent_tool.run(
        ToolInvocation("call", "create_agent", {"name": "analyst"}),
        SimpleNamespace(
            user_name="alice",
            user={
                "username": "alice",
                "encrypted_password": "encrypted",
                "active_role": "analyst",
                "assigned_roles": ["analyst"],
            },
            database="sales",
        ),
    )
    assert not outcome.ok
    assert "already exists" in (outcome.error or "")
    available_views.assert_not_awaited()
    update_agent.assert_not_awaited()


@pytest.mark.asyncio
async def test_create_agent_rejects_unapproved_tool_name(monkeypatch) -> None:
    create_agent = AsyncMock()
    monkeypatch.setattr(
        "app.modules.agents.tools.create_agent.agent_repository.create_agent", create_agent
    )
    outcome = await create_agent_tool.run(
        ToolInvocation("call", "create_agent", {"name": "analyst", "tools": ["root_access"]}),
        SimpleNamespace(user_name="alice"),
    )
    assert not outcome.ok
    create_agent.assert_not_awaited()


@pytest.mark.asyncio
async def test_create_agent_audits_before_and_after_write(monkeypatch) -> None:
    events: list[str] = []

    async def audit(**fields):
        events.append(fields["status"])
        return "audit-1"

    async def create(*, owner_name, fields):
        assert events == ["PENDING"]
        assert owner_name == "alice"
        return {"name": fields["name"]}

    monkeypatch.setattr(
        "app.modules.agents.tools.create_agent.agent_repository.list_agents",
        AsyncMock(return_value=[]),
    )
    monkeypatch.setattr(
        "app.modules.agents.tools.create_agent.agent_repository.create_agent", create
    )
    monkeypatch.setattr(
        "app.modules.intelligence.semantic_views.semantic_view_service.list_active_for_agent",
        AsyncMock(return_value=[]),
    )
    monkeypatch.setattr("app.modules.agents.tools.create_agent.write_audit_log", audit)
    outcome = await create_agent_tool.run(
        ToolInvocation("call", "create_agent", {"name": "analyst"}),
        SimpleNamespace(
            user_name="alice",
            user={
                "username": "alice",
                "encrypted_password": "encrypted",
                "active_role": "analyst",
                "assigned_roles": ["analyst"],
            },
            database="sales",
            audit_session_id="thread-1",
        ),
    )
    assert outcome.ok
    assert events == ["PENDING", "SUCCESS"]


@pytest.mark.asyncio
async def test_semantic_metadata_uses_callers_query_pipeline(monkeypatch) -> None:
    execute = AsyncMock(
        return_value=[
            QueryResult(
                columns=["Field", "Type", "Null", "Key"],
                rows=[["order_id", "BIGINT", "NO", "PRI"], ["amount", "DECIMAL", "YES", ""]],
                row_count=2,
            )
        ]
    )
    monkeypatch.setattr("app.modules.query.service.query_service.execute_statements", execute)
    context = SimpleNamespace(
        user={
            "username": "alice",
            "encrypted_password": "encrypted",
            "active_role": "analyst",
            "security_context_version": 3,
        },
        audit_session_id="thread-1",
    )
    metadata = await create_semantic_model_tool._fetch_metadata(["sales.orders"], context)
    assert metadata == [
        {
            "table": "sales.orders",
            "primary_key": "order_id",
            "columns": [
                {"name": "order_id", "type": "BIGINT"},
                {"name": "amount", "type": "DECIMAL"},
            ],
        }
    ]
    assert execute.await_args.kwargs["username"] == "alice"
    assert execute.await_args.kwargs["role"] == "analyst"
    assert execute.await_args.kwargs["encrypted_password"] == "encrypted"
    assert execute.await_count == 2
    assert execute.await_args_list[0].kwargs["sql"].startswith("SELECT * FROM")
    assert execute.await_args_list[1].kwargs["sql"].startswith("DESCRIBE")


@pytest.mark.asyncio
async def test_semantic_metadata_denial_stops_before_provider(monkeypatch) -> None:
    execute = AsyncMock(return_value=[QueryResult(error="access denied")])
    generate = AsyncMock()
    create_view = AsyncMock()
    monkeypatch.setattr("app.modules.query.service.query_service.execute_statements", execute)
    monkeypatch.setattr(create_semantic_model_tool, "_generate", generate)
    monkeypatch.setattr(
        "app.modules.intelligence.semantic_views.semantic_view_service.create",
        create_view,
    )
    outcome = await create_semantic_model_tool.run(
        ToolInvocation(
            "call", "create_semantic_model", {"name": "sales", "tables": ["sales.orders"]}
        ),
        SimpleNamespace(
            user_name="alice",
            user={"username": "alice", "encrypted_password": "encrypted", "active_role": "analyst"},
            audit_session_id="thread-1",
        ),
    )
    assert not outcome.ok
    assert "unavailable under your active role" in (outcome.error or "")
    assert outcome.error_class == "AUTHORIZATION_FAILURE"
    generate.assert_not_awaited()
    create_view.assert_not_awaited()


@pytest.mark.requires_gateway
@pytest.mark.asyncio
async def test_semantic_create_cannot_silently_update_existing_name(monkeypatch) -> None:
    metadata = [
        {
            "table": "sales.orders",
            "columns": [{"name": "order_id"}, {"name": "amount"}],
        }
    ]
    spec = {
        "name": "sales",
        "datasets": [
            {
                "name": "orders",
                "source": "sales.orders",
                "primary_key": "order_id",
                "fields": [
                    {"name": "order_id", "datatype": "Integer"},
                    {"name": "amount", "datatype": "Decimal"},
                ],
            }
        ],
        "metrics": [
            {
                "name": "revenue",
                "expression": "SUM(orders.amount)",
                "datatype": "Decimal",
            }
        ],
    }
    lookup = AsyncMock(return_value={"id": "existing-view"})
    publish_view = AsyncMock()
    insert_version = AsyncMock()
    monkeypatch.setattr(
        create_semantic_model_tool,
        "_fetch_metadata",
        AsyncMock(return_value=metadata),
    )
    monkeypatch.setattr(
        create_semantic_model_tool,
        "_generate",
        AsyncMock(return_value=spec),
    )
    monkeypatch.setattr(
        "app.modules.assistant.tools.create_semantic_view.query_service.execute",
        AsyncMock(return_value=SimpleNamespace(error=None)),
    )
    monkeypatch.setattr(
        "app.modules.intelligence.semantic_views.semantic_view_service._source_access",
        AsyncMock(return_value=True),
    )
    monkeypatch.setattr(
        "app.modules.intelligence.semantic_views.semantic_view_service._entity_access",
        AsyncMock(return_value=True),
    )
    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def metadata(actor):
        assert actor.principal == "alice" and actor.active_role == "analyst"
        yield SimpleNamespace(find_view=lookup)

    monkeypatch.setattr("app.modules.intelligence.semantic_views.intelligence_metadata", metadata)
    monkeypatch.setattr(
        "app.modules.assistant.tools.create_semantic_view.semantic_view_service.publish",
        publish_view,
    )
    monkeypatch.setattr(
        "app.modules.intelligence.semantic_views.semantic_view_service._insert_version",
        insert_version,
    )
    outcome = await create_semantic_model_tool.run(
        ToolInvocation(
            "call", "create_semantic_model", {"name": "sales", "tables": ["sales.orders"]}
        ),
        SimpleNamespace(
            user_name="alice",
            user={
                "username": "alice",
                "encrypted_password": "encrypted",
                "active_role": "analyst",
                "assigned_roles": ["analyst"],
            },
        ),
    )
    assert not outcome.ok
    assert "creation was rejected" in (outcome.error or "")
    lookup.assert_awaited_once()
    assert lookup.await_args.args[-1] == "sales"
    publish_view.assert_not_awaited()
    insert_version.assert_not_awaited()
