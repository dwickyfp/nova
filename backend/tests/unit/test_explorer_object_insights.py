"""Explorer object insights (frames 04l–04o): pure helpers and the graph table uses."""

from __future__ import annotations

from datetime import date

from app.core.timezones import zone_name_or_utc
from app.modules.pipes.insights import error_row, per_day, source_summary
from app.modules.task_orchestration.router import _grammar_table_uses, _sql_statements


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


def test_graph_table_uses_come_from_each_statement() -> None:
    tasks = [
        {"handler": "sql", "database_name": "sales_db",
         "definition": "INSERT INTO finance_db.daily_revenue "
                       "SELECT o.order_date, SUM(o.amount) FROM orders o "
                       "JOIN sales_db.returns r ON r.order_id = o.order_id GROUP BY 1"},
        {"handler": "python", "definition": "print('hi')"},
        {"handler": "sql_script", "database_name": "sales_db",
         "handler_config": {
             "statements": ["INSERT INTO sales_db.audit SELECT * FROM sales_db.orders"]
         }},
    ]
    reads, writes = _grammar_table_uses(tasks)
    assert [item.name for item in reads] == ["sales_db.orders", "sales_db.returns"]
    assert [item.name for item in writes] == ["finance_db.daily_revenue", "sales_db.audit"]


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


async def test_routine_load_progress_reads_the_pipe_ledger_of_its_table(monkeypatch) -> None:
    """Frame 04n: routine load is retired at W5; its table's pipe loads draw the page."""
    import contextlib
    from datetime import UTC, datetime

    from app.modules.pipes import insights as module
    from app.modules.pipes.repository import PipeRepository

    @contextlib.asynccontextmanager
    async def scope(actor, read_only):
        assert read_only is True and actor.active_role == "DATA_ENG"
        yield object()

    seen: dict = {}

    async def history(self, database, table, since, today, *, bucket_seconds, usual_since):
        seen.update(database=database, table=table, since=since, today=today,
                    step=bucket_seconds, usual=usual_since)
        return {"pipes": ["orders_pipe"], "buckets": {0: 7200 * 1200, 11: 7200 * 1840},
                "rows_today": 61_200_000, "waiting_files": 3,
                "waiting_since": datetime(2026, 12, 5, 2, 40, tzinfo=UTC),
                "waiting_bytes": 3_000_000, "usual_bytes": 1_000_000}

    monkeypatch.setattr(module, "metadata_scope", scope)
    monkeypatch.setattr(PipeRepository, "table_load_history", history)
    user = {"username": "dana", "active_role": "DATA_ENG", "session_id": "s"}
    now = datetime(2026, 12, 5, 5, 30, tzinfo=UTC)
    body = await module.table_load_progress(user, "sales_db", "orders_cdc", tz="Asia/Jakarta",
                                            now=now)
    assert (seen["database"], seen["table"], seen["step"]) == ("sales_db", "orders_cdc", 7200)
    assert seen["today"].isoformat() == "2026-12-05T00:00:00+07:00"
    assert seen["since"].isoformat() == "2026-12-04T12:30:00+07:00"
    assert len(body["rows_per_second"]) == 12
    assert (body["rows_per_second"][0], body["rows_per_second"][-1]) == (1200.0, 1840.0)
    assert body["rows_per_second"][5] == 0
    assert body["rows_today"] == 61_200_000 and body["larger_than_usual"] is True

    async def nothing(self, *args, **kwargs):
        return {"pipes": [], "buckets": {}, "rows_today": 0, "waiting_files": 0,
                "waiting_since": None, "waiting_bytes": None, "usual_bytes": None}

    monkeypatch.setattr(PipeRepository, "table_load_history", nothing)
    empty = await module.table_load_progress(user, "sales_db", "orders_cdc", now=now)
    assert empty["rows_per_second"] == [] and empty["rows_today"] is None
    assert empty["larger_than_usual"] is False
