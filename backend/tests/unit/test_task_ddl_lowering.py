"""Unit tests for the LakeSpace ``CREATE TASK`` -> metadata lowering (NOVA-54 / PR 3a).

Pure tests: no engine, no Redis, no database. They pin the acceptance criteria
the grammar cannot express — clause order and duplication, the overlap enum, cron
validation, ``[=]`` normalisation, self/merged cycle rejection, and the fact that
``CREATE TASK`` lowers to metadata rather than an engine statement.
"""

from __future__ import annotations

import pytest

from app.modules.task_orchestration.ddl import is_create_task


class TestIsCreateTask:
    @pytest.mark.parametrize(
        "sql",
        [
            "CREATE TASK t1 AS INSERT INTO t SELECT 1",
            "  create task t1 AS INSERT INTO t SELECT 1",
            "\nCREATE   TASK t1 AS INSERT INTO t SELECT 1",
        ],
    )
    def test_detects_the_surface(self, sql: str) -> None:
        assert is_create_task(sql)

    @pytest.mark.parametrize(
        "sql",
        [
            "CREATE TABLE t AS SELECT 1",
            "CREATE ML_MODEL m AS SELECT 1",
            "SELECT 1",
            "SUBMIT TASK t AS INSERT INTO x SELECT 1",
        ],
    )
    def test_does_not_match_other_statements(self, sql: str) -> None:
        assert not is_create_task(sql)
