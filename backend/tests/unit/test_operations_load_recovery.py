from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.modules.monitoring import load_recovery

USER = {
    "username": "ops",
    "roles": ["OPS_ADMIN"],
    "active_role": "OPS_ADMIN",
    "session_id": "s1",
    "security_context_version": 4,
}


def test_diagnostics_never_publish_rejected_values_or_engine_paths():
    error = (
        'Column return_reason has a value longer than 64 characters: "private cell" in s3://secret'
    )
    info = load_recovery.diagnostic(error)
    assert info["width_error"] == {"column": "return_reason", "limit": 64}
    assert "private cell" not in str(info) and "s3://" not in str(info)
    assert load_recovery.diagnostic("some raw value")["width_error"] is None
    assert "some raw value" not in str(load_recovery.diagnostic("some raw value"))


async def test_retry_requires_a_failed_managed_file_visible_to_the_role(monkeypatch):
    monkeypatch.setattr("app.modules.task_orchestration.access.verify_active_role", AsyncMock())
    resolve = AsyncMock(return_value=None)
    alter = AsyncMock()
    monkeypatch.setattr(load_recovery, "managed_file", resolve)
    monkeypatch.setattr(load_recovery.pipe_control, "alter", alter)
    with pytest.raises(HTTPException) as failure:
        await load_recovery.retry("batch", "sales", "orders", USER)
    assert failure.value.status_code == 404
    alter.assert_not_awaited()
    pipe_id = uuid4()
    resolve.return_value = {
        "id": pipe_id,
        "database_name": "sales",
        "name": "ingest",
        "file_name": "orders.csv",
    }
    await load_recovery.retry("batch", "sales", "orders", USER)
    name, caller = alter.await_args.args
    assert name == ("sales", "ingest") and caller.role == "OPS_ADMIN" and caller.session_id == "s1"
    assert alter.await_args.kwargs == {
        "database": "sales",
        "action": "retry_file",
        "file_name": "orders.csv",
        "expected_batch": (pipe_id, "batch"),
    }
