"""Access verification runs independent checks together."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.modules.agents import access, router


@pytest.mark.asyncio
async def test_verify_access_checks_dependencies_together_in_dependency_order(monkeypatch) -> None:
    deps = [("table", "a.t1"), ("table", "a.t2"), ("table", "a.t3"), ("database", "a")]
    monkeypatch.setattr(access, "resolve_agent_dependencies", AsyncMock(return_value=deps))
    monkeypatch.setattr(access, "_semantic_pins", AsyncMock(return_value=None))
    running = {"now": 0, "peak": 0}

    async def effective_access(*, principal: str, active_role: str, resource: str) -> dict:
        running["now"] += 1
        running["peak"] = max(running["peak"], running["now"])
        await asyncio.sleep(0.01)
        running["now"] -= 1
        allowed = {"a.t1": ["SELECT"], "a.t2": [], "a.t3": ["ALL"], "a.*": ["USAGE"]}
        return {"object_access": allowed[resource]}

    from app.modules.access_control.service import access_control_service

    monkeypatch.setattr(access_control_service, "effective_access", effective_access)
    items = await access.verify_access(
        agent={"agent_id": "x"}, role_name="analyst", username="ana",
        encrypted_password="", session_id=None,
    )
    assert [(item.name, item.granted) for item in items] == [
        ("a.t1", True), ("a.t2", False), ("a.t3", True), ("a", True),
    ]
    # Bounded: a few checks at a time, never one connection per dependency at once.
    assert 1 < running["peak"] <= 3


@pytest.mark.asyncio
async def test_verify_access_raises_the_first_failing_dependency(monkeypatch) -> None:
    deps = [("table", "a.ok"), ("table", "a.first"), ("table", "a.second")]
    monkeypatch.setattr(access, "resolve_agent_dependencies", AsyncMock(return_value=deps))
    monkeypatch.setattr(access, "_semantic_pins", AsyncMock(return_value=None))

    async def effective_access(*, principal: str, active_role: str, resource: str) -> dict:
        if resource == "a.second":
            raise RuntimeError("second")
        if resource == "a.first":
            await asyncio.sleep(0.01)
            raise RuntimeError("first")
        return {"object_access": ["SELECT"]}

    from app.modules.access_control.service import access_control_service

    monkeypatch.setattr(access_control_service, "effective_access", effective_access)
    with pytest.raises(RuntimeError, match="first"):
        await access.verify_access(
            agent={"agent_id": "x"}, role_name="analyst", username="ana",
            encrypted_password="", session_id=None,
        )


@pytest.mark.asyncio
async def test_verify_access_stays_sequential_on_a_delegated_connection(monkeypatch) -> None:
    deps = [("table", "a.t1"), ("table", "a.t2"), ("table", "a.t3")]
    monkeypatch.setattr(access, "resolve_agent_dependencies", AsyncMock(return_value=deps))
    monkeypatch.setattr(access, "_semantic_pins", AsyncMock(return_value=None))
    from app.modules.query import service as query_service

    monkeypatch.setattr(query_service, "delegated_connection_for", lambda username: object())
    running = {"now": 0, "peak": 0}

    async def effective_access(*, principal: str, active_role: str, resource: str) -> dict:
        running["now"] += 1
        running["peak"] = max(running["peak"], running["now"])
        await asyncio.sleep(0.005)
        running["now"] -= 1
        return {"object_access": ["SELECT"]}

    from app.modules.access_control.service import access_control_service

    monkeypatch.setattr(access_control_service, "effective_access", effective_access)
    items = await access.verify_access(
        agent={"agent_id": "x"}, role_name="analyst", username="ana",
        encrypted_password="", session_id=None,
    )
    assert len(items) == 3 and running["peak"] == 1


@pytest.mark.asyncio
async def test_thread_list_hides_missing_agents_and_fails_on_other_errors(monkeypatch) -> None:
    async def require(agent_id: str, user: dict) -> dict:
        await asyncio.sleep(0.005)
        if agent_id == "gone":
            raise HTTPException(404, "Agent not found")
        if agent_id == "down":
            raise HTTPException(503, "Agent metadata is temporarily unavailable")
        return {"agent_id": agent_id}

    monkeypatch.setattr(router, "_require_agent", require)
    user = {"username": "ana", "active_role": "analyst"}
    assert await router._accessible_agent_ids(["sales", "gone", "ops"], user) == {"sales", "ops"}
    with pytest.raises(HTTPException) as failed:
        await router._accessible_agent_ids(["sales", "down", "gone"], user)
    assert failed.value.status_code == 503
