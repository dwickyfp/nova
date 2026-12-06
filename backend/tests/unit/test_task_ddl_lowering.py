"""Unit tests for the LakeSpace ``CREATE TASK`` -> metadata lowering (NOVA-54 / PR 3a).

Pure tests: no engine, no Redis, no database. They pin the acceptance criteria
the grammar cannot express — clause order and duplication, the overlap enum, cron
validation, ``[=]`` normalisation, self/merged cycle rejection, and the fact that
``CREATE TASK`` lowers to metadata rather than an engine statement.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

import pytest

from app.modules.task_orchestration.ddl import (
    TaskDDLError,
    is_create_task,
    parse_create_task,
    validate_merged_graph,
)
from app.modules.task_orchestration.graph import Edge, GraphValidationError
from app.modules.task_orchestration.lowering import TaskLoweringError, persist_lowered_task
from app.modules.task_orchestration.scheduler import plan_tick


def lower(sql: str, **kwargs: Any):
    return parse_create_task(sql, database="db1", timezone="Asia/Jakarta", **kwargs)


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


class TestClauseLowering:
    def test_after_single_parent(self) -> None:
        task = lower("CREATE TASK t1 AFTER a AS INSERT INTO t SELECT 1")
        assert task.after == ("a",)
        assert task.finalize is None


class TestTaskScope:
    """A task name is qualified (``database.schema.task``), like a stage."""

    def test_three_part_name_sets_database_and_schema(self) -> None:
        task = lower("CREATE TASK analytics.etl.daily AS INSERT INTO t SELECT 1")
        assert (task.database_name, task.schema_name, task.name) == (
            "analytics",
            "etl",
            "daily",
        )
        assert task.qualified_name == "analytics.etl.daily"

    def test_two_part_name_sets_schema_from_the_session_database(self) -> None:
        task = lower("CREATE TASK etl.daily AS INSERT INTO t SELECT 1")
        # database comes from the session default ("db1" in the test helper).
        assert (task.database_name, task.schema_name, task.name) == (
            "db1",
            "etl",
            "daily",
        )

    def test_bare_name_falls_back_to_session_scope(self) -> None:
        task = lower("CREATE TASK daily AS INSERT INTO t SELECT 1", schema="silver")
        assert (task.database_name, task.schema_name, task.name) == (
            "db1",
            "silver",
            "daily",
        )

    def test_backticked_segments_are_split_and_unquoted(self) -> None:
        task = lower("CREATE TASK `my db`.`sch`.`my task` AS INSERT INTO t SELECT 1")
        assert (task.database_name, task.schema_name, task.name) == (
            "my db",
            "sch",
            "my task",
        )

    def test_four_part_name_is_rejected(self) -> None:
        with pytest.raises(TaskDDLError, match="database.schema.task"):
            lower("CREATE TASK cat.db.sch.t AS INSERT INTO t SELECT 1")

    def test_after_single_parent(self) -> None:
        task = lower("CREATE TASK t1 AFTER a AS INSERT INTO t SELECT 1")
        assert task.after == ("a",)
        assert task.finalize is None

    def test_after_multiple_parents(self) -> None:
        task = lower("CREATE TASK t1 AFTER a, b, c AS INSERT INTO t SELECT 1")
        assert task.after == ("a", "b", "c")

    def test_after_qualified_parent_is_rejected(self) -> None:
        """A graph is single-schema, so a parent is a bare name, not qualified.

        Stripping the scope would silently resolve `other.t` to a same-named
        task in this schema, so the qualified form is rejected outright.
        """
        with pytest.raises(TaskDDLError, match="bare task name"):
            lower("CREATE TASK db1.sch.t1 AFTER db1.sch.a AS INSERT INTO t SELECT 1")

    def test_finalize_normalises_both_spellings(self) -> None:
        with_eq = lower("CREATE TASK t1 FINALIZE = b AS INSERT INTO t SELECT 1")
        without_eq = lower("CREATE TASK t1 FINALIZE b AS INSERT INTO t SELECT 1")
        assert with_eq.finalize == without_eq.finalize == "b"

    def test_when_preserves_and_structure(self) -> None:
        task = lower("CREATE TASK t1 WHEN a > 1 AND b < 2 AS INSERT INTO t SELECT 1")
        assert task.when_expr == "a > 1 AND b < 2"

    def test_when_preserves_or_precedence(self) -> None:
        task = lower(
            "CREATE TASK t1 WHEN a > 1 OR b < 2 AND c > 3 AS INSERT INTO t SELECT 1"
        )
        assert task.when_expr is not None
        assert "OR" in task.when_expr and "AND" in task.when_expr

    @pytest.mark.parametrize(
        ("written", "expected"),
        [("SKIP", "skip"), ("skip", "skip"), ("QUEUE", "queue"), ("allow", "allow")],
    )
    def test_overlap_policy_is_normalised(self, written: str, expected: str) -> None:
        task = lower(f"CREATE TASK t1 OVERLAP_POLICY = '{written}' AS INSERT INTO t SELECT 1")
        assert task.overlap_policy == expected

    def test_overlap_policy_defaults_to_skip(self) -> None:
        assert lower("CREATE TASK t1 AS INSERT INTO t SELECT 1").overlap_policy == "skip"

    def test_all_clauses_together(self) -> None:
        task = lower(
            "CREATE TASK t1 AFTER a FINALIZE b WHEN c > 0 "
            "OVERLAP_POLICY = 'QUEUE' SCHEDULE = '0 2 * * * UTC' "
            "AS INSERT INTO t SELECT 1"
        )
        assert task.after == ("a",)
        assert task.finalize == "b"
        assert task.when_expr == "c > 0"
        assert task.overlap_policy == "queue"
        assert task.schedule_kind == "cron"
        assert task.schedule_expr == "0 2 * * *"


class TestScheduleLowering:
    def test_one_minute_create_task_is_scheduler_parseable(self) -> None:
        from app.modules.task_orchestration.schedule import parse_interval

        task = lower(
            "CREATE TASK minute_task SCHEDULE EVERY(INTERVAL 1 MINUTE) "
            "AS INSERT INTO sink SELECT 1"
        )
        assert task.schedule_kind == "interval"
        assert parse_interval(task.schedule_expr or "").amount == 1
        assert parse_interval(task.schedule_expr or "").unit == "minute"

    @pytest.mark.parametrize("unit", ["SECOND", "MINUTE", "HOUR", "DAY"])
    def test_interval_units_survive_lowering(self, unit: str) -> None:
        from app.modules.task_orchestration.schedule import parse_interval

        task = lower(
            f"CREATE TASK t1 SCHEDULE EVERY(INTERVAL 1 {unit}) "
            "AS INSERT INTO t SELECT 1"
        )
        assert parse_interval(task.schedule_expr or "").unit == unit.lower()

    def test_zero_interval_is_rejected_at_create_time(self) -> None:
        with pytest.raises(TaskDDLError, match="positive"):
            lower("CREATE TASK t1 SCHEDULE EVERY(INTERVAL 0 MINUTE) AS INSERT INTO t SELECT 1")

    def test_start_clause_is_rejected_until_scheduler_can_honor_it(self) -> None:
        with pytest.raises(TaskDDLError, match="START is not supported"):
            lower(
                "CREATE TASK t1 SCHEDULE START('2026-09-23 10:00:00') "
                "EVERY(INTERVAL 1 MINUTE) AS INSERT INTO t SELECT 1"
            )

    def test_cron_with_embedded_timezone(self) -> None:
        task = lower("CREATE TASK t1 SCHEDULE = '0 2 * * * Asia/Jakarta' AS INSERT INTO t SELECT 1")
        assert task.schedule_kind == "cron"
        assert task.schedule_expr == "0 2 * * *"
        assert task.timezone == "Asia/Jakarta"

    def test_using_cron_prefix_is_accepted(self) -> None:
        task = lower(
            "CREATE TASK t1 SCHEDULE = 'USING CRON 0 2 * * * Asia/Jakarta' "
            "AS INSERT INTO t SELECT 1"
        )
        assert task.schedule_kind == "cron"
        assert task.schedule_expr == "0 2 * * *"
        assert task.timezone == "Asia/Jakarta"

    @pytest.mark.parametrize(
        "expression",
        ["* * * * *", "*/5 * * * *", "0 9-17 * * MON-FRI", "15,45 2 * * 1-5"],
    )
    def test_five_field_cron_forms_survive_lowering(self, expression: str) -> None:
        task = lower(f"CREATE TASK t1 SCHEDULE = '{expression}' AS INSERT INTO t SELECT 1")
        assert task.schedule_kind == "cron"
        assert task.schedule_expr == expression

    def test_invalid_embedded_timezone_is_rejected_at_create_time(self) -> None:
        with pytest.raises(TaskDDLError, match="invalid task timezone"):
            lower("CREATE TASK t1 SCHEDULE = '* * * * * Bad/Zone' AS INSERT INTO t SELECT 1")

    def test_impossible_cron_is_rejected_at_create_time(self) -> None:
        with pytest.raises(TaskDDLError, match="no valid fire date"):
            lower("CREATE TASK t1 SCHEDULE = '0 0 31 2 * UTC' AS INSERT INTO t SELECT 1")

    def test_huge_interval_is_rejected_at_create_time(self) -> None:
        with pytest.raises(TaskDDLError, match="too large"):
            lower(
                "CREATE TASK t1 SCHEDULE EVERY(INTERVAL 999999999999999999 DAY) "
                "AS INSERT INTO t SELECT 1"
            )

    def test_embedded_timezone_overrides_the_session_default(self) -> None:
        task = parse_create_task(
            "CREATE TASK t1 SCHEDULE = '0 * * * * UTC' AS INSERT INTO t SELECT 1",
            database="db1",
            timezone="Asia/Jakarta",
        )
        assert task.timezone == "UTC"

    def test_missing_schedule_is_manual(self) -> None:
        task = lower("CREATE TASK t1 AS INSERT INTO t SELECT 1")
        assert task.schedule_kind == "manual"
        assert task.schedule_expr is None

    @pytest.mark.parametrize(
        "cron", ["bad cron", "not-a-cron", "* * * *", "99 99 99 99 99"]
    )
    def test_invalid_cron_is_rejected(self, cron: str) -> None:
        with pytest.raises(TaskDDLError):
            lower(f"CREATE TASK t1 SCHEDULE = '{cron}' AS INSERT INTO t SELECT 1")


class TestBodyRestriction:
    @pytest.mark.parametrize(
        "body",
        [
            "INSERT INTO t SELECT 1",
            "INSERT OVERWRITE t SELECT 1",
            "CREATE TABLE x AS SELECT 1",
            "CACHE SELECT a FROM t",
        ],
    )
    def test_accepted_bodies(self, body: str) -> None:
        task = lower(f"CREATE TASK t1 AS {body}")
        assert task.body == body

    def test_bare_select_body_is_rejected_by_the_grammar(self) -> None:
        with pytest.raises(TaskDDLError):
            lower("CREATE TASK t1 AS SELECT 1")

    @pytest.mark.parametrize(
        "body",
        [
            "UPDATE t SET value = 1 WHERE id = 1",
            "DELETE FROM t WHERE id = 1",
            "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE",
            "CREATE ML_MODEL m TYPE = REGRESSION TARGET = y AS SELECT x, y FROM t",
        ],
    )
    def test_non_native_task_bodies_are_rejected_at_create_time(self, body: str) -> None:
        with pytest.raises(TaskDDLError):
            lower(f"CREATE TASK t1 AS {body}")

    @pytest.mark.parametrize(
        "expression",
        ["AI_COMPLETE('prompt')", "AI_SENTIMENT('good')", "ML_PREDICT('model', 1)"],
    )
    def test_ai_ml_function_syntax_is_allowed_in_an_insert(self, expression: str) -> None:
        task = lower(f"CREATE TASK t1 AS INSERT INTO sink SELECT {expression}")
        assert expression in task.body

    def test_trailing_semicolon_is_allowed(self) -> None:
        assert lower("CREATE TASK t1 AS INSERT INTO sink SELECT 1;").body == (
            "INSERT INTO sink SELECT 1"
        )

    @pytest.mark.parametrize(
        "suffix",
        ["DROP TABLE sink", "CREATE TASK t2 AS INSERT INTO sink SELECT 2"],
    )
    def test_additional_statement_is_rejected(self, suffix: str) -> None:
        with pytest.raises(TaskDDLError, match="exactly one SQL statement"):
            lower(f"CREATE TASK t1 AS INSERT INTO sink SELECT 1; {suffix}")

    def test_stage_reference_is_rejected_before_credentials_can_be_persisted(self) -> None:
        with pytest.raises(TaskDDLError, match="persist injected storage credentials"):
            lower("CREATE TASK t1 AS INSERT INTO t SELECT a FROM @stage1.data.csv")

    def test_at_sign_inside_a_string_does_not_block_a_task(self) -> None:
        task = lower("CREATE TASK t1 AS INSERT INTO t SELECT 'ops@example.com'")
        assert task.body == "INSERT INTO t SELECT 'ops@example.com'"


class TestValidation:
    def test_schedule_before_after_is_rejected(self) -> None:
        with pytest.raises(TaskDDLError, match="order"):
            lower(
                "CREATE TASK t1 SCHEDULE = '0 2 * * *' AFTER a AS INSERT INTO t SELECT 1"
            )

    def test_duplicate_clause_is_rejected(self) -> None:
        with pytest.raises(TaskDDLError, match="duplicate"):
            lower("CREATE TASK t1 AFTER a AFTER b AS INSERT INTO t SELECT 1")

    def test_unknown_overlap_policy_is_rejected(self) -> None:
        with pytest.raises(TaskDDLError, match="OVERLAP_POLICY"):
            lower("CREATE TASK t1 OVERLAP_POLICY = 'MAYBE' AS INSERT INTO t SELECT 1")

    def test_self_after_is_rejected(self) -> None:
        with pytest.raises(TaskDDLError, match="itself"):
            lower("CREATE TASK t1 AFTER t1 AS INSERT INTO t SELECT 1")

    def test_self_finalize_is_rejected(self) -> None:
        with pytest.raises(TaskDDLError, match="itself"):
            lower("CREATE TASK t1 FINALIZE t1 AS INSERT INTO t SELECT 1")

    def test_duplicate_parent_is_rejected(self) -> None:
        with pytest.raises(TaskDDLError, match="more than once"):
            lower("CREATE TASK t1 AFTER a, a AS INSERT INTO t SELECT 1")

    def test_not_a_create_task(self) -> None:
        with pytest.raises(TaskDDLError):
            parse_create_task("SELECT 1", database="db1", timezone="UTC")


class TestMergedGraphCycle:
    def test_cross_task_cycle_is_rejected(self) -> None:
        # a -> b already stored; adding `b AFTER a` would close the loop.
        with pytest.raises(GraphValidationError):
            validate_merged_graph(["a", "b"], [Edge("a", "b"), Edge("b", "a")])

    def test_diamond_is_accepted(self) -> None:
        validate_merged_graph(
            ["a", "b", "c", "d"],
            [Edge("a", "b"), Edge("a", "c"), Edge("b", "d"), Edge("c", "d")],
        )


class FakeLoweringRepository:
    """In-memory stand-in for ``TaskOrchestrationRepository``.

    Implements only what ``persist_lowered_task`` calls, with the same
    name-keyed graph semantics as the real repository.
    """

    def __init__(self) -> None:
        self.tasks: dict[str, dict[str, Any]] = {}
        self.edges: list[dict[str, Any]] = []
        self._seq = 0

    def _next_id(self, prefix: str) -> str:
        self._seq += 1
        return f"{prefix}_{self._seq}"

    async def find_task(self, name, database_name, schema_name):
        return next(
            (
                row for row in self.tasks.values()
                if (row["name"], row.get("database_name"), row.get("schema_name"))
                == (name, database_name, schema_name)
            ),
            None,
        )

    async def create_task(self, data: dict[str, Any], created_by: str | None):
        task_id = self._next_id("task")
        row = {"id": task_id, "created_by": created_by, **data}
        self.tasks[task_id] = row
        return row

    async def delete_task(self, task_id: str) -> bool:
        return self.tasks.pop(task_id, None) is not None

    async def create_edge(self, graph_id: str, data: dict[str, Any]):
        edge_id = self._next_id("edge")
        row = {"id": edge_id, "graph_id": graph_id, **data}
        self.edges.append(row)
        return row

    async def delete_edge(self, edge_id: str) -> bool:
        before = len(self.edges)
        self.edges = [e for e in self.edges if e["id"] != edge_id]
        return len(self.edges) != before

    async def list_tasks(self, graph_id: str | None = None):
        return list(self.tasks.values())

    async def list_edges(self, graph_id: str):
        return [e for e in self.edges if e["graph_id"] == graph_id]

    async def list_all_edges(self):
        return list(self.edges)


class TestPersistLoweredTask:
    @pytest.fixture
    def repo(self, monkeypatch):
        fake = FakeLoweringRepository()
        monkeypatch.setattr(
            "app.modules.task_orchestration.lowering.task_orchestration_repository", fake
        )
        return fake

    async def test_scheduled_root_with_two_children_plans_one_graph_run(self, repo) -> None:
        root = await persist_lowered_task(
            lower("CREATE TASK db1.default.a SCHEDULE = '0 0 * * * UTC' AS INSERT INTO t SELECT 1"),
            created_by="alice",
        )
        root.task["created_at"] = datetime(2026, 1, 1, 1, tzinfo=UTC)
        await persist_lowered_task(
            lower("CREATE TASK db1.default.b AFTER a AS INSERT INTO t SELECT 2"),
            created_by="alice",
        )
        await persist_lowered_task(
            lower("CREATE TASK db1.default.c AFTER a AS INSERT INTO t SELECT 3"),
            created_by="alice",
        )
        await persist_lowered_task(
            lower("CREATE TASK db1.default.d AFTER b, c AS INSERT INTO t SELECT 4"),
            created_by="alice",
        )

        # Like Snowflake, a task created by SQL waits for ALTER TASK … RESUME.
        assert root.task["lifecycle_state"] == "SUSPENDED"
        moment = datetime(2026, 1, 2, tzinfo=UTC)
        assert plan_tick(list(repo.tasks.values()), repo.edges, moment).due == []
        root.task["lifecycle_state"] = "STARTED"

        plan = plan_tick(list(repo.tasks.values()), repo.edges, moment)

        assert len(plan.due) == 1
        assert plan.due[0].graph_id == "db1.default.a"
        assert plan.due[0].task_names == ["a", "b", "c", "d"]

    async def test_single_after_writes_one_task_and_one_edge(self, repo) -> None:
        task = lower("CREATE TASK t1 AFTER a AS INSERT INTO t SELECT 1")
        result = await persist_lowered_task(task, created_by="alice")

        assert result.task["name"] == "t1"
        assert result.task["created_by"] == "alice"
        assert result.task["definition"] == "INSERT INTO t SELECT 1"
        assert len(result.edges) == 1
        edge = result.edges[0]
        assert (edge["parent_task"], edge["child_task"], edge["edge_kind"]) == (
            "a",
            "t1",
            "after",
        )

    async def test_multiple_after_writes_two_edges(self, repo) -> None:
        task = lower("CREATE TASK t1 AFTER a, b AS INSERT INTO t SELECT 1")
        result = await persist_lowered_task(task, created_by="alice")
        assert {(e["parent_task"], e["child_task"]) for e in result.edges} == {
            ("a", "t1"),
            ("b", "t1"),
        }

    async def test_finalize_is_stored_with_its_own_kind(self, repo) -> None:
        task = lower("CREATE TASK t1 FINALIZE b AS INSERT INTO t SELECT 1")
        result = await persist_lowered_task(task, created_by="alice")
        assert len(result.edges) == 1
        assert result.edges[0]["edge_kind"] == "finalize"

    async def test_cycle_against_stored_rows_rolls_back(self, repo) -> None:
        # `a AFTER t1` already exists, so adding `t1 AFTER a` closes a loop.
        # Graph ids are qualified (database.schema.root), matching the lowering.
        await repo.create_task(
            {"name": "a", "database_name": "db1", "schema_name": "default", "timezone": "UTC"},
            "alice",
        )
        await repo.create_edge(
            "db1.default.t1",
            {"parent_task": "t1", "child_task": "a", "edge_kind": "after"},
        )

        task = lower("CREATE TASK db1.default.t1 AFTER a AS INSERT INTO t SELECT 1")
        with pytest.raises(TaskLoweringError, match="cycle"):
            await persist_lowered_task(task, created_by="alice")

        # No half-created task survives the rejection.
        assert all(row["name"] != "t1" for row in repo.tasks.values())
        assert all(e["child_task"] != "t1" for e in repo.edges)

    async def test_cycle_across_two_graph_keys_is_still_caught(self, repo) -> None:
        """Edges are keyed per creating graph, so the check must span components.

        `b AFTER a` is stored under graph `b`; `a AFTER b` would be stored under
        graph `a`. A per-graph-key check would see neither, so this proves the
        component-based validation is what actually catches it. `b AFTER a`
        names `a` before `a` exists, which is how the cycle can form at all
        now that a task name is unique within its schema.
        """
        await repo.create_task(
            {"name": "b", "database_name": "db1", "schema_name": "default", "timezone": "UTC"},
            "alice",
        )
        # graph_id differs from the new task's name on purpose: this is the
        # `CREATE TASK b AFTER a` row.
        await repo.create_edge(
            "db1.default.b",
            {"parent_task": "a", "child_task": "b", "edge_kind": "after"},
        )

        tasks_before = len(repo.tasks)
        task = lower("CREATE TASK db1.default.a AFTER b AS INSERT INTO t SELECT 1")
        with pytest.raises(TaskLoweringError, match="cycle"):
            await persist_lowered_task(task, created_by="alice")

        # The rejected task row was rolled back: only the two pre-seeded rows
        # remain, and no edge for the new statement survived.
        assert len(repo.tasks) == tasks_before
        assert not any(e["graph_id"] == "db1.default.a" for e in repo.edges)


async def test_a_task_name_is_unique_within_its_schema(monkeypatch) -> None:
    fake = FakeLoweringRepository()
    monkeypatch.setattr(
        "app.modules.task_orchestration.lowering.task_orchestration_repository", fake
    )
    await persist_lowered_task(lower("CREATE TASK db1.default.a AS INSERT INTO t SELECT 1"),
                               created_by="alice")
    with pytest.raises(TaskLoweringError, match="already exists"):
        await persist_lowered_task(lower("CREATE TASK db1.default.a AS INSERT INTO t SELECT 2"),
                                   created_by="alice")
    # The same name in another schema is another task.
    await persist_lowered_task(lower("CREATE TASK db1.other.a AS INSERT INTO t SELECT 3"),
                               created_by="alice")
    assert sorted((t["schema_name"], t["definition"]) for t in fake.tasks.values()) == [
        ("default", "INSERT INTO t SELECT 1"), ("other", "INSERT INTO t SELECT 3"),
    ]
