"""Astro's thread endpoint cannot open or delete a Studio conversation."""

from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.modules.agents import observability
from app.modules.agents import router as agent_router
from app.modules.assistant import router as assistant_router


class _StudioThreadRepository:
    async def get_thread(self, thread_id: str, *, user_name: str) -> dict:
        return {
            "thread_id": thread_id,
            "user_name": user_name,
            "agent_id": "studio-agent",
        }

    async def delete_thread(self, thread_id: str, *, user_name: str) -> bool:
        raise AssertionError("Studio thread reached Astro's delete path")


@pytest.fixture
def studio_thread(monkeypatch):
    monkeypatch.setattr(assistant_router, "assistant_repository", _StudioThreadRepository())


async def test_astro_cannot_open_a_studio_thread(studio_thread):
    with pytest.raises(HTTPException) as error:
        await assistant_router._require_thread("studio-thread", "alice")
    assert error.value.status_code == 404


async def test_astro_cannot_delete_a_studio_thread(studio_thread):
    with pytest.raises(HTTPException) as error:
        await assistant_router.delete_thread("studio-thread", user={"username": "alice"})
    assert error.value.status_code == 404


async def test_studio_cannot_open_a_astro_thread(monkeypatch):
    class _AstroThreadRepository:
        async def get_thread(self, thread_id: str, *, user_name: str) -> dict:
            return {"thread_id": thread_id, "user_name": user_name, "agent_id": None}

    monkeypatch.setattr(agent_router, "assistant_repository", _AstroThreadRepository())
    with pytest.raises(HTTPException) as error:
        await agent_router._require_agent_thread("astro-thread", "studio-agent", "alice")
    assert error.value.status_code == 404


async def test_studio_trace_uses_the_agent_scope(monkeypatch):
    store = SimpleNamespace(
        agent_conversation=AsyncMock(
            return_value=[{"agent_id": None, "user_name": "alice", "message_id": None}]
        )
    )

    @asynccontextmanager
    async def scope(owner):
        assert owner == "alice"
        yield store

    monkeypatch.setattr(observability, "_store", scope)
    assert (
        await observability.thread_trace(
            owner_name="alice",
            agent_id="studio-agent",
            thread_id="astro-thread",
        )
        is None
    )
    store.agent_conversation.assert_awaited_once_with("astro-thread")


async def test_another_persons_conversation_needs_an_audit_first(monkeypatch):
    row = {
        "agent_id": "a1",
        "user_name": "bo",
        "thread_id": "t1",
        "title": "Q",
        "created_at": None,
        "updated_at": None,
        "message_id": None,
    }
    store = SimpleNamespace(agent_conversation=AsyncMock(return_value=[row]))

    @asynccontextmanager
    async def scope(owner):
        yield store

    monkeypatch.setattr(observability, "_store", scope)
    # Without an audit (not a security administrator) nothing is returned.
    assert await observability.thread_trace(owner_name="ana", agent_id="a1", thread_id="t1") is None
    audit = AsyncMock(side_effect=RuntimeError("audit store down"))
    with pytest.raises(RuntimeError):
        await observability.thread_trace(
            owner_name="ana", agent_id="a1", thread_id="t1", audit=audit
        )
    audit = AsyncMock()
    trace = await observability.thread_trace(
        owner_name="ana", agent_id="a1", thread_id="t1", audit=audit
    )
    audit.assert_awaited_once_with(row)
    assert trace is not None and trace["read_only"] is True and trace["user_name"] == "bo"
