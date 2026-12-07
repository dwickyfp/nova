from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.modules.task_orchestration.router import create_task_definition
from app.modules.task_orchestration.schemas import CreateTaskDefinition

USER = {"username": "rina", "active_role": "FINANCE_ETL", "roles": ["ANALYST", "FINANCE_ETL"],
        "security_context_version": 5}
SQL = "CREATE TASK daily_margin_refresh AS SELECT 1"


@pytest.mark.parametrize(("role", "version", "statement", "status"), [
    ("ANALYST", 5, SQL, 409), ("FINANCE_ETL", 4, SQL, 409),
    ("FINANCE_ETL", 5, "SELECT 1", 422), ("FINANCE_ETL", 5, SQL + "; SELECT 2", 422),
])
async def test_wizard_refuses_changed_identity_or_extra_statements(monkeypatch, role, version,
                                                                   statement, status):
    run = AsyncMock()
    monkeypatch.setattr("app.modules.query.router.execute_query", run)
    req = CreateTaskDefinition(sql=statement, role=role, security_context_version=version)
    with pytest.raises(HTTPException) as failure:
        await create_task_definition(req, USER)
    assert failure.value.status_code == status
    run.assert_not_awaited()


async def test_wizard_rechecks_active_grant_before_governed_create(monkeypatch):
    req = CreateTaskDefinition(sql=SQL, role="FINANCE_ETL", security_context_version=5)
    verify, run = AsyncMock(), AsyncMock(return_value=[{"success": True}])
    monkeypatch.setattr("app.modules.task_orchestration.access.verify_active_role", verify)
    monkeypatch.setattr("app.modules.query.router.execute_query", run)
    assert await create_task_definition(req, USER) == [{"success": True}]
    verify.assert_awaited_once_with(USER)
    statement, actor = run.await_args.args
    assert statement.sql == SQL and actor is USER
    run.reset_mock()
    verify.side_effect = HTTPException(403, "Role revoked")
    with pytest.raises(HTTPException):
        await create_task_definition(req, USER)
    run.assert_not_awaited()


def test_preview_uses_task_scheduler_timezone_and_weekday_rules():
    from zoneinfo import ZoneInfo

    from app.modules.task_orchestration.router import schedule_preview

    runs = schedule_preview("0 6 * * 1-5", "Asia/Jakarta", USER)
    assert len(runs) == 3
    assert runs == sorted(set(runs))
    local = [run.astimezone(ZoneInfo("Asia/Jakarta")) for run in runs]
    assert all((run.hour, run.minute) == (6, 0) and run.weekday() < 5 for run in local)


@pytest.mark.parametrize(("cron", "zone"), [("not-cron", "UTC"), ("0 6 * * *", "Missing/Zone")])
def test_preview_refuses_invalid_cron_or_timezone(cron, zone):
    from app.modules.task_orchestration.router import schedule_preview

    with pytest.raises(HTTPException) as err:
        schedule_preview(cron, zone, USER)
    assert err.value.status_code == 422
