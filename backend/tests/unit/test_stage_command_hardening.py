from __future__ import annotations

from unittest.mock import AsyncMock

import pytest

from app.modules.stages.access import StageAccessDenied, check_stage_access


@pytest.mark.parametrize(
    "privileges,allowed", [(["DELETE"], True), (["SELECT"], False), ([], False)]
)
async def test_stage_delete_uses_scoped_delete_privilege(monkeypatch, privileges, allowed):
    from app.modules.access_control.service import access_control_service

    lookup = AsyncMock(return_value={"object_access": privileges})
    monkeypatch.setattr(access_control_service, "effective_access", lookup)
    kwargs = {"action": "delete", "username": "owner", "active_role": "loader"}
    stage = {"database_name": "test_db", "schema_name": "public"}
    if allowed:
        await check_stage_access(stage, **kwargs)
    else:
        with pytest.raises(StageAccessDenied):
            await check_stage_access(stage, **kwargs)
    lookup.assert_awaited_once_with(
        principal="owner", active_role="loader", resource="test_db.public.*"
    )


async def test_only_an_active_role_grants_stage_access(monkeypatch) -> None:
    from app.modules.access_control.service import access_control_service

    effective = AsyncMock(return_value={"object_access": ["SELECT"]})
    monkeypatch.setattr(access_control_service, "effective_access", effective)
    stage = {"database_name": "db", "schema_name": "bronze"}
    await check_stage_access(stage, action="read", username="user", active_role="analyst")
    assert effective.await_args.kwargs == {
        "principal": "user",
        "active_role": "analyst",
        "resource": "db.bronze.*",
    }
    with pytest.raises(StageAccessDenied):
        await check_stage_access(stage, action="write", username="user", active_role="analyst")
    with pytest.raises(StageAccessDenied, match="active role"):
        await check_stage_access(stage, action="read", username="user", active_role=None)
