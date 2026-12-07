from __future__ import annotations

import threading
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.core.exceptions import StorageUnavailableError
from app.modules.workspaces.service import WorkspaceService


@pytest.fixture
def workspace(monkeypatch):
    from app.modules.workspaces.metadata_service import (
        WorkspaceMetadataService,
        WorkspaceObjectStore,
    )

    service = WorkspaceService()
    entry = {"id": "entry-id", "entry_type": "file", "object_key": "workspace/file.sql",
             "path": "file.sql", "metadata_revision": 3}
    files = SimpleNamespace(get_entry=AsyncMock(return_value=entry), delete=AsyncMock())
    transactions = []
    @asynccontextmanager
    async def transaction(*, read_only=False):
        transactions.append("read" if read_only else "write")
        yield files
        transactions.append("committed")
    owner = WorkspaceMetadataService(transaction, WorkspaceObjectStore(service))
    monkeypatch.setattr(WorkspaceService, "_files", property(lambda self: owner))
    return service, files, transactions


async def test_workspace_read_runs_off_event_loop(workspace):
    service, _, _ = workspace
    loop_thread = threading.get_ident()
    seen = {}
    def read_object(key):
        seen["thread"] = threading.get_ident()
        return b"SELECT 1"
    service._read_object = read_object
    _, content = await service.get_file("analyst", "entry-id")
    assert content == "SELECT 1" and seen["thread"] != loop_thread


async def test_workspace_delete_commits_tombstones_before_storage_cleanup(workspace, caplog):
    service, files, transactions = workspace
    files.delete.return_value = ["workspace/file.sql"]
    def delete(key):
        assert transactions[-2:] == ["write", "committed"]
        raise StorageUnavailableError("Object store unavailable")
    service._delete_object = delete
    await service.delete_entry("analyst", "entry-id")
    files.delete.assert_awaited_once_with("analyst", "entry-id", expected_revision=3)
    assert "1 unreferenced objects" in caplog.text


async def test_workspace_delete_purges_more_than_one_version_page(workspace):
    service, files, transactions = workspace
    object_keys = [f"versions/{number}.sql" for number in range(1001)]
    files.delete.return_value = object_keys
    deleted = []
    thread = threading.get_ident()
    def delete(key):
        assert threading.get_ident() != thread
        assert transactions[-1] == "committed"
        deleted.append(key)
    service._delete_object = delete
    await service.delete_entry("analyst", "entry-id")
    assert deleted == object_keys
    files.delete.assert_awaited_once_with("analyst", "entry-id", expected_revision=3)
