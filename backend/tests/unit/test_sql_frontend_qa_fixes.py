"""Regressions for SQL defects found in the November QA sweep."""

from __future__ import annotations

import pytest

from app.sql_frontend.ast.builder import ast_builders
from app.sql_frontend.execution.adapters import (
    _prints_terminal_profile,
    _without_terminal_codes,
)
from app.sql_frontend.parser import parse_statement


def _statement(sql: str):
    return ast_builders.build(parse_statement(sql))


@pytest.mark.parametrize(
    "sql",
    [
        "EXPLAIN ANALYZE SELECT * FROM t",
        "EXPLAIN SELECT 1",
        "ANALYZE PROFILE FROM '01a1d437-92e7-7c07-ad0f-41668ad1e3aa'",
    ],
)
def test_profile_statements_are_recognised_from_the_tree(sql):
    assert _prints_terminal_profile(_statement(sql))


@pytest.mark.parametrize("sql", ["SELECT '\x1b[0m' AS x", "SHOW TABLES"])
def test_other_statements_keep_their_values(sql):
    assert not _prints_terminal_profile(_statement(sql))


def test_terminal_colour_codes_are_removed_from_profile_rows():
    row = ["    \x1b[0mQueryId: abc\x1b[0m", "\x1b[1m\x1b[31mScan\x1b[0m", 3, None]
    assert _without_terminal_codes(row) == ["    QueryId: abc", "Scan", 3, None]


def test_a_listed_folder_has_no_modification_time():
    from app.sql_frontend.execution.adapters import _listing_row

    columns = ["PATH", "SIZE", "IS_DIR", "MODIFICATION_TIME"]
    location_map = [("s3://bucket/nova/stages/x", "@files")]
    folder = _listing_row(
        ["s3://bucket/nova/stages/x/incoming", 0, 1, "1970-01-01T07:00:00"], location_map, columns
    )
    file = _listing_row(
        ["s3://bucket/nova/stages/x/a.csv", 20, 0, "2026-11-13T16:25:13"], location_map, columns
    )
    assert folder == ["@files/incoming", 0, 1, None]
    assert file == ["@files/a.csv", 20, 0, "2026-11-13T16:25:13"]


@pytest.mark.asyncio
async def test_streamed_listing_rows_drop_folder_times_too():
    from app.sql_frontend.execution.adapters import _LogicalLocationSink

    class Collect:
        def __init__(self):
            self.received: list[list] = []

        async def begin(self, columns, column_types):
            self.columns = columns

        async def rows(self, rows):
            self.received.extend(rows)

    target = Collect()
    sink = _LogicalLocationSink(target, [("s3://b/p", "@s")])
    await sink.begin(["PATH", "SIZE", "IS_DIR", "MODIFICATION_TIME"], ("", "", "", ""))
    await sink.rows([["s3://b/p/dir", 0, True, "1970-01-01T00:00:00"]])
    assert target.received == [["@s/dir", 0, True, None]]


@pytest.mark.parametrize(
    ("sql", "note"),
    [
        (
            "ALTER USER someone REQUIRE PASSWORD CHANGE",
            "The user will be asked to choose a new password the next time they sign in.",
        ),
        (
            "ALTER USER someone REQUIRE PASSWORD CHANGE OFF",
            "The user is no longer asked to choose a new password.",
        ),
    ],
)
@pytest.mark.asyncio
async def test_password_change_note_is_plain_language(monkeypatch, sql, note):
    from unittest.mock import AsyncMock

    from app.modules.users.service import user_service
    from app.sql_frontend.execution.adapters import FeatureAdapters

    monkeypatch.setattr(user_service, "user_exists", AsyncMock(return_value=True))
    adapters = FeatureAdapters.__new__(FeatureAdapters)
    adapters._audit = AsyncMock()
    adapters._set_flag = AsyncMock()
    result = await adapters._execute_force_password_change(
        sql=sql, normalized_sql=sql, username="admin", database=None, session_id="s",
        file_id=None, schema=None, role="ACCOUNTADMIN",
    )
    assert result.error is None
    assert result.warnings == [note]
    assert "StarRocks" not in note and "engine" not in note.lower()


@pytest.mark.parametrize(
    ("sql", "run_once"),
    [
        ("SUBMIT TASK t AS INSERT INTO sink SELECT 1", True),
        ("SUBMIT TASK t SCHEDULE EVERY(INTERVAL 1 MINUTE) AS INSERT INTO sink SELECT 1", False),
    ],
)
@pytest.mark.asyncio
async def test_engine_background_jobs_become_nova_tasks(sql, run_once):
    """SUBMIT TASK never reaches the engine: it is a LakeSpace task of the caller's role."""
    from app.sql_frontend.ast.statements import CreateTaskStatement
    from app.sql_frontend.context import PlanningContext
    from app.sql_frontend.planning.execution import LakeSpaceActionPlan
    from app.sql_frontend.planning.planner import SQLPlanner

    statement = _statement(sql)
    assert isinstance(statement, CreateTaskStatement)
    plan = await SQLPlanner().plan(statement, PlanningContext(database="db"))
    assert isinstance(plan, LakeSpaceActionPlan)
    assert plan.payload.definition.run_once is run_once


@pytest.mark.parametrize(
    "sql",
    [
        "PAUSE ROUTINE LOAD FOR db.job",
        "STOP ROUTINE LOAD FOR db.job",
        "SHOW ROUTINE LOAD FROM db",
        "DROP TASK t",
    ],
)
@pytest.mark.asyncio
async def test_stopping_and_inspecting_background_jobs_stays_available(sql):
    from app.sql_frontend.context import PlanningContext
    from app.sql_frontend.planning.planner import SQLPlanner

    await SQLPlanner().plan(_statement(sql), PlanningContext(database="db"))


@pytest.mark.asyncio
async def test_nova_create_task_is_not_refused_as_a_background_job():
    from app.sql_frontend.analysis.validation import _native_background_jobs

    _native_background_jobs(_statement("CREATE TASK t AS INSERT INTO sink SELECT 1"))
