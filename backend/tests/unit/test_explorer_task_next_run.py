"""The Explorer's task list carries each task's next scheduled run (P2 'next run 06:00')."""

from datetime import UTC, datetime

from app.modules.explorer.schemas import TaskSummary
from app.modules.explorer.service import _next_task_run

NOW = datetime(2026, 12, 5, 5, 30, tzinfo=UTC)  # 12:30 in Asia/Jakarta


def test_cron_task_runs_next_at_its_local_time():
    task = {"schedule_kind": "cron", "schedule_expr": "0 6 * * *", "timezone": "Asia/Jakarta"}
    assert _next_task_run(task, NOW) == datetime(2026, 12, 5, 23, 0, tzinfo=UTC)


def test_interval_task_runs_after_the_interval():
    task = {"schedule_kind": "interval", "schedule_expr": "15 MINUTES", "timezone": "UTC"}
    assert _next_task_run(task, NOW) == datetime(2026, 12, 5, 5, 45, tzinfo=UTC)


def test_no_next_run_when_suspended_manual_or_invalid():
    base = {"schedule_kind": "cron", "schedule_expr": "0 6 * * *", "timezone": "UTC"}
    assert _next_task_run({**base, "lifecycle_state": "SUSPENDED"}, NOW) is None
    assert _next_task_run({"schedule_kind": "manual", "schedule_expr": ""}, NOW) is None
    assert _next_task_run({**base, "schedule_expr": "not a cron"}, NOW) is None
    assert _next_task_run({"schedule_kind": None, "schedule_expr": None}, NOW) is None


def test_summary_field_is_optional_for_older_payloads():
    assert TaskSummary(name="t").next_run_at is None
