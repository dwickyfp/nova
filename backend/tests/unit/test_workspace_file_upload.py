"""Workspace upload: bytes stored as sent, edit access first, size refused before storage."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI

from app.core.deps import get_current_user
from app.core.exceptions import StorageError, register_exception_handlers
from app.modules.workspaces import router as module

USER = {"username": "alice", "active_role": "marketing", "assigned_roles": ["marketing"],
        "session_id": "s", "security_context_version": 1}
SPACE = SimpleNamespace(namespace="~ws/abc", public=lambda: {
    "id": "abc", "name": "Sales", "kind": "shared", "owner": "bob", "permission": "edit"})
ENTRY = {"id": "e9", "name": "regions.csv", "parent_path": "Data", "path": "Data/regions.csv",
         "entry_type": "file", "size_bytes": 12}


@pytest.fixture
async def client(monkeypatch):
    app = FastAPI()
    register_exception_handlers(app)
    app.include_router(module.router, prefix="/workspaces")
    app.dependency_overrides[get_current_user] = lambda: USER
    spaces = SimpleNamespace(resolve=AsyncMock(return_value=SPACE))
    files = SimpleNamespace(create_file_bytes=AsyncMock(return_value=ENTRY))
    monkeypatch.setattr(module, "space_service", spaces)
    monkeypatch.setattr(module, "workspace_service", files)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                 base_url="http://t") as http:
        yield http, spaces, files


async def test_upload_stores_the_bytes_in_the_chosen_folder(client):
    http, spaces, files = client
    response = await http.post(
        "/workspaces/files/upload",
        data={"space": "abc", "parent_path": "Data"},
        files={"file": ("regions.csv", b"id,name\n1,EU\n", "text/csv")},
    )
    assert response.status_code == 201
    assert response.json()["entry"]["id"] == "e9"
    spaces.resolve.assert_awaited_once_with(USER, "abc", edit=True)
    files.create_file_bytes.assert_awaited_once_with(
        "~ws/abc", "Data", "regions.csv", b"id,name\n1,EU\n")


async def test_a_view_only_workspace_refuses_before_storing(client):
    http, spaces, files = client
    spaces.resolve.side_effect = StorageError("You can only view this workspace", status_code=403)
    response = await http.post("/workspaces/files/upload", data={"space": "abc"},
                               files={"file": ("a.csv", b"x", "text/csv")})
    assert response.status_code == 403
    files.create_file_bytes.assert_not_awaited()


async def test_a_name_already_in_the_folder_is_refused_not_replaced(client):
    http, _spaces, files = client
    files.create_file_bytes.side_effect = StorageError(
        "A file or folder with this name already exists here", status_code=409)
    response = await http.post("/workspaces/files/upload",
                               files={"file": ("regions.csv", b"x", "text/csv")})
    assert response.status_code == 409


async def test_a_file_over_the_limit_is_refused_before_storage(client, monkeypatch):
    http, spaces, files = client
    monkeypatch.setattr(module, "MAX_UPLOAD_BYTES", 4)
    response = await http.post("/workspaces/files/upload",
                               files={"file": ("big.csv", b"0123456789", "text/csv")})
    assert response.status_code == 413
    spaces.resolve.assert_not_awaited()
    files.create_file_bytes.assert_not_awaited()
