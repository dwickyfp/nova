"""Explorer object insights (frames 04l–04o): pure helpers and the graph table uses."""

from __future__ import annotations

from datetime import date

from app.core.timezones import zone_name_or_utc
from app.modules.pipes.insights import error_row, per_day, source_summary
from app.modules.task_orchestration.router import _sql_statements


def test_zone_name_falls_back_to_utc() -> None:
    assert zone_name_or_utc("Asia/Jakarta") == "Asia/Jakarta"
    assert zone_name_or_utc("Mars/Olympus") == "UTC"
    assert zone_name_or_utc(None) == "UTC"
    assert zone_name_or_utc("../etc/passwd") == "UTC"


def test_error_row_reads_the_row_or_line_number() -> None:
    assert error_row("Row 18,211: column amount is not a number") == 18211
    assert error_row("parse error at line: 42") == 42
    assert error_row("Column amount: \"N/A\" is not a number.") is None
    assert error_row(None) is None


def test_per_day_fills_quiet_days_with_zero() -> None:
    today = date(2026, 12, 5)
    days = per_day([(date(2026, 12, 3), 4), (date(2026, 12, 5), 9)], today, 4)
    assert days == [
        {"day": "2026-12-02", "files": 0},
        {"day": "2026-12-03", "files": 4},
        {"day": "2026-12-04", "files": 0},
        {"day": "2026-12-05", "files": 9},
    ]


def test_source_summary_names_path_format_and_header() -> None:
    row = {"source": {
        "stage_label": "@raw_stage", "segments": ["crm", "orders_*.csv"], "format": "csv",
        "options": [["csv.skip_header", "1"]],
    }}
    assert source_summary(row) == {
        "path": "@raw_stage/crm/orders_*.csv", "format": "CSV", "header_row": True,
    }
    row["source"]["options"] = []
    assert source_summary(row)["header_row"] is False


def test_python_nodes_have_no_sql_statements() -> None:
    assert _sql_statements({"handler": "python", "definition": "x"}) == []
    assert _sql_statements({"handler": "sql", "definition": ""}) == []


async def test_pipe_insights_summarise_the_ledger(monkeypatch) -> None:
    import contextlib
    from datetime import UTC, datetime

    from app.modules.pipes import insights as module
    from app.modules.pipes.repository import PipeRepository

    @contextlib.asynccontextmanager
    async def scope(actor, read_only):
        assert read_only is True
        yield object()

    row = {"id": "p1", "poll_interval": 60, "owner_role": "SALES_ETL", "target_table": "orders",
           "source": {"stage_label": "@raw", "segments": ["crm", "*.csv"], "format": "csv",
                      "options": []}}
    seen: dict = {}

    async def get_pipe(self, database, name):
        return row if (database, name) == ("sales_db", "orders_pipe") else None

    async def file_insights(self, pipe_id, since, zone):
        seen["since"], seen["zone"] = since, zone
        return {"totals": {"FINISHED": 10, "UNLOADED": 1, "LOADING": 1, "ERROR": 1},
                "days": [(date(2026, 12, 5), 4)], "files_in_window": 4,
                "median_seconds": 2.4, "rows_in_window": 1000, "last_file_at": None,
                "last_error": {"file_name": "crm/a.csv", "error_msg": "Row 7: bad value",
                               "at": None}}

    monkeypatch.setattr(module, "metadata_scope", scope)
    monkeypatch.setattr(PipeRepository, "get_pipe", get_pipe)
    monkeypatch.setattr(PipeRepository, "file_insights", file_insights)
    user = {"username": "alice", "active_role": "SALES_ETL", "session_id": "s"}
    now = datetime(2026, 12, 5, 5, 30, tzinfo=UTC)
    body = await module.pipe_insights(user, "sales_db", "orders_pipe", tz="Asia/Jakarta", now=now)
    assert body is not None
    assert (body["loaded"], body["waiting"], body["failed"]) == (10, 2, 1)
    assert body["rows_per_file"] == 250
    assert body["files_per_day"][-1] == {"day": "2026-12-05", "files": 4}
    assert body["last_error"]["row"] == 7
    assert seen["zone"] == "Asia/Jakarta"
    assert seen["since"].isoformat() == "2026-11-29T00:00:00+07:00"
    assert await module.pipe_insights(user, "sales_db", "missing", now=now) is None
