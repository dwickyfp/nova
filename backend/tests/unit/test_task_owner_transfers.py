from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.modules.task_orchestration import transfers

ID = uuid4()


def user(role):
    return {"username": "dwicky", "active_role": role, "roles": [role], "session_id": "session"}


def fake_db(monkeypatch, *results):
    conn = AsyncMock()
    conn.execute.side_effect = [AsyncMock(fetchone=AsyncMock(return_value=row)) for row in results]

    @asynccontextmanager
    async def transaction(actor, **kwargs):
        yield SimpleNamespace(connection=conn)

    monkeypatch.setattr(transfers, "metadata_transaction", transaction)
    monkeypatch.setattr(transfers, "verify_active_role", AsyncMock())
    return conn


def row(state="pending"):
    return {
        "id": ID,
        "graph_id": "rollup",
        "source_role": "ANALYST",
        "target_role": "FINANCE",
        "state": state,
        "created_at": None,
        "decided_at": None,
        "task_ids": ["node"],
    }


async def test_only_active_task_admin_can_start():
    with pytest.raises(HTTPException) as denied:
        await transfers.initiate("rollup", "FINANCE", user("ANALYST"))
    assert denied.value.status_code == 403


@pytest.mark.parametrize(("role", "accept"), [("ACCOUNTADMIN", True), ("FINANCE", False)])
async def test_admin_cannot_accept_and_target_cannot_cancel(monkeypatch, role, accept):
    conn = fake_db(monkeypatch, {"graph_id": "rollup"}, None, row())
    with pytest.raises(HTTPException) as denied:
        await transfers.decide(ID, accept, user(role))
    assert denied.value.status_code == 403
    assert not any("UPDATE lakespace_meta" in call.args[0] for call in conn.execute.await_args_list)


async def test_existing_run_must_settle_before_acceptance(monkeypatch):
    conn = fake_db(monkeypatch, {"graph_id": "rollup"}, None, row(), {"running": True})
    with pytest.raises(HTTPException) as busy:
        await transfers.decide(ID, True, user("FINANCE"))
    assert busy.value.status_code == 409
    assert not any("UPDATE lakespace_meta" in call.args[0] for call in conn.execute.await_args_list)


@pytest.mark.parametrize(
    ("role", "accept", "state"),
    [("ACCOUNTADMIN", False, "cancelled"), ("FINANCE", True, "accepted")],
)
async def test_explicit_transfer_decision_is_idempotent(monkeypatch, role, accept, state):
    results = [{"graph_id": "rollup"}, None, row()]
    if accept:
        results.append(None)
    conn = fake_db(monkeypatch, *results, row(state))
    assert (await transfers.decide(ID, accept, user(role)))["state"] == state
    assert "SET state=" in conn.execute.await_args_list[-1].args[0]
    conn = fake_db(monkeypatch, {"graph_id": "rollup"}, None, row(state))
    assert (await transfers.decide(ID, accept, user(role)))["state"] == state
    assert not any("UPDATE lakespace_meta" in call.args[0] for call in conn.execute.await_args_list)
