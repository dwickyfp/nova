from contextlib import asynccontextmanager
from unittest.mock import AsyncMock, Mock

import pytest

from app.modules.access_control import preview
from app.modules.access_control.role_activation import RoleActivationError
from app.modules.query.repository import QueryResult


@pytest.fixture
def caller():
    return {
        "username": "sam",
        "active_role": "SECURITYADMIN",
        "roles": ["SECURITYADMIN", "SALES"],
        "session_id": "current",
        "encrypted_password": "encrypted",
        "security_context_version": 7,
    }


@pytest.mark.parametrize(("principal", "role"), [("other", "SALES"), ("sam", "FINANCE")])
async def test_policy_only_selection_never_connects(monkeypatch, caller, principal, role):
    engine = Mock()
    monkeypatch.setattr(preview, "current_engine", engine)
    assert (
        await preview.live_rows(caller, principal, role, "db", "orders", include_count=True) is None
    )
    engine.assert_not_called()


@pytest.mark.parametrize("removed", [False, True])
async def test_live_preview_rechecks_role_and_preserves_caller(monkeypatch, caller, removed):
    connection = Mock()
    connection.activate_role = AsyncMock(return_value=("SALES", []))
    if removed:
        connection.activate_role.side_effect = RoleActivationError("Role revoked")

    @asynccontextmanager
    async def connect(principal, password, *, identity):
        assert (principal, password, identity.active_role) == ("sam", "caller password", "SALES")
        yield connection

    monkeypatch.setattr(preview, "session_password", lambda encrypted: "caller password")
    monkeypatch.setattr(preview, "current_engine", lambda: Mock(connect_as_caller=connect))
    execute = AsyncMock(
        side_effect=[
            QueryResult(columns=["email"], rows=[["xxxx"]]),
            QueryResult(columns=["count"], rows=[[21]]),
        ]
    )
    monkeypatch.setattr(preview.query_service, "execute", execute)
    result = await preview.live_rows(caller, "sam", "SALES", "db", "orders", include_count=True)
    connection.activate_role.assert_awaited_once_with("SALES")
    if removed:
        assert result is None
        execute.assert_not_awaited()
    else:
        assert result == {"columns": ["email"], "rows": [["xxxx"]], "count": 21}
        assert [call.args[0] for call in execute.await_args_list] == [
            'SELECT * FROM "db"."orders" LIMIT 3',
            'SELECT COUNT(*) FROM "db"."orders"',
        ]
        for call in execute.await_args_list:
            assert call.kwargs["connection"] is connection
            assert (call.kwargs["username"], call.kwargs["role"]) == ("sam", "SALES")
