"""Move to workspace: edit rights in the source and the target are checked first."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI

from app.core.deps import get_current_user
from app.core.exceptions import StorageError, register_exception_handlers
from app.modules.workspaces import router as module
from app.modules.workspaces.spaces import Space

USER = {"username": "alice", "active_role": "marketing", "assigned_roles": ["marketing"],
        "session_id": "s", "security_context_version": 1}
TARGET = "b" * 32


@pytest.fixture
async def client(monkeypatch):
    app = FastAPI()
    register_exception_handlers(app)
    app.include_router(module.router, prefix="/workspaces")
    app.dependency_overrides[get_current_user] = lambda: USER
    target = Space(TARGET, "Sales analytics", "shared", "~ws/" + TARGET, "sara", "edit")
    spaces = SimpleNamespace(
        for_entry=AsyncMock(return_value=SimpleNamespace(namespace="alice")),
        resolve=AsyncMock(return_value=target),
    )
    files = SimpleNamespace(move_file_to=AsyncMock(return_value={"id": "e2", "name": "q.sql"}))
    stopped = AsyncMock()
    monkeypatch.setattr(module, "space_service", spaces)
    monkeypatch.setattr(module, "workspace_service", files)
    monkeypatch.setattr(module, "stop_deleted_notebooks", stopped)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                 base_url="http://t") as http:
        yield http, spaces, files, stopped


async def test_the_file_moves_after_both_workspaces_allow_editing(client):
    http, spaces, files, stopped = client
    response = await http.post("/workspaces/move-to-space", json={"id": "e1", "space": TARGET})
    assert response.status_code == 200
    assert response.json()["entry"]["id"] == "e2"
    assert response.json()["space"]["name"] == "Sales analytics"
    spaces.for_entry.assert_awaited_once_with(USER, "e1", edit=True)
    spaces.resolve.assert_awaited_once_with(USER, TARGET, edit=True)
    files.move_file_to.assert_awaited_once_with("alice", "e1", "~ws/" + TARGET, "")
    stopped.assert_awaited_once_with({"e1"})


@pytest.mark.parametrize("refusing", ["for_entry", "resolve"])
async def test_a_workspace_without_edit_rights_stops_the_move(client, refusing):
    http, spaces, files, stopped = client
    getattr(spaces, refusing).side_effect = StorageError(
        "You can view this workspace but not change it", status_code=403)
    response = await http.post("/workspaces/move-to-space", json={"id": "e1", "space": TARGET})
    assert response.status_code == 403
    files.move_file_to.assert_not_awaited()
    stopped.assert_not_awaited()
