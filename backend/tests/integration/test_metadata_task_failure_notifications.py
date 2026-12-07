"""0086: task failure targets and the failure events kept for them, on the real PG17 fixture.

Stored and shown only: LakeSpace sends nothing to Slack or email.
"""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta

import psycopg
import pytest

from app.core.metadata_db import (
    MetadataIntegrityViolation,
    MetadataPermissionDenied,
    MetadataReadOnlyMaintenance,
)
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_tasks import Tasks, tasks  # noqa: F401

pytestmark = pytest.mark.metadata_pg
GRAPH = "sales_db.default.daily_revenue_rollup"


async def failed_run(tasks, run_id="run-1", graph=GRAPH):  # noqa: F811
    async with tasks.transaction("scheduler") as (repo, _):
        await repo.create_graph_run_once({"id": run_id, "graph_id": graph,
                                          "trigger_type": "schedule"})
    async with tasks.transaction("task") as (repo, _):
        generation = await repo.claim_graph_run(run_id, ["pending"], "running")
        assert await repo.transition_graph_run(run_id, ["running"], "failed",
                                               generation=generation)


async def test_a_failed_run_records_one_event_per_target(tasks):  # noqa: F811
    async with tasks.transaction() as (repo, _):
        await repo.replace_notifications(GRAPH, ["#revenue", "finance@example.com"])
        targets = await repo.notifications(GRAPH)
    assert [(t["target"], t["channel"], t["created_by"]) for t in targets] == [
        ("#revenue", "slack", "task-owner"), ("finance@example.com", "email", "task-owner")]
    await failed_run(tasks)
    # A success records nothing; another graph's failure is not this graph's.
    async with tasks.transaction("scheduler") as (repo, _):
        await repo.create_graph_run_once({"id": "run-ok", "graph_id": GRAPH})
    async with tasks.transaction("task") as (repo, _):
        generation = await repo.claim_graph_run("run-ok", ["pending"], "running")
        await repo.transition_graph_run("run-ok", ["running"], "success", generation=generation)
    await failed_run(tasks, "run-other", "sales_db.default.other")
    async with tasks.transaction("query", read_only=True) as (repo, _):
        events = await repo.failure_events(GRAPH, datetime.now(UTC) - timedelta(days=1))
    assert sorted((e["graph_run_id"], e["target"], e["channel"]) for e in events) == [
        ("run-1", "#revenue", "slack"), ("run-1", "finance@example.com", "email")]


async def test_removing_a_target_keeps_its_past_events(tasks):  # noqa: F811
    async with tasks.transaction() as (repo, _):
        await repo.replace_notifications(GRAPH, ["#revenue"])
    await failed_run(tasks)
    async with tasks.transaction() as (repo, _):
        await repo.replace_notifications(GRAPH, [])
        assert await repo.notifications(GRAPH) == []
        events = await repo.failure_events(GRAPH, datetime.now(UTC) - timedelta(days=1))
    assert [e["target"] for e in events] == ["#revenue"]


@pytest.mark.parametrize("target", ["revenue", "#Revenue Team", "a@b", "#" + "x" * 90, ""])
async def test_targets_are_a_channel_or_an_email_address(tasks, target):  # noqa: F811
    with pytest.raises(MetadataIntegrityViolation):
        async with tasks.transaction() as (repo, _):
            await repo.replace_notifications(GRAPH, [target])


async def test_only_the_web_workload_changes_targets(tasks):  # noqa: F811
    for workload in ("query", "scheduler", "task"):
        with pytest.raises(MetadataPermissionDenied):
            async with tasks.transaction(workload) as (repo, _):
                await repo.replace_notifications(GRAPH, ["#revenue"])
    for workload in ("agent", "automation"):
        with pytest.raises(MetadataPermissionDenied):
            async with tasks.transaction(workload, read_only=True) as (repo, _):
                await repo.notifications(GRAPH)


async def test_events_cannot_be_invented_changed_or_deleted(tasks):  # noqa: F811
    async with tasks.transaction() as (repo, _):
        await repo.replace_notifications(GRAPH, ["#revenue"])
    async with tasks.transaction("scheduler") as (repo, _):
        await repo.create_graph_run_once({"id": "run-live", "graph_id": GRAPH})
    insert = ("INSERT INTO lakespace_meta.audit_task_failure_events "
              "(graph_run_id,graph_id,target,channel,failed_at) VALUES (%s,%s,%s,'slack',now())")
    # A run that did not fail, and a target that is not configured, are refused.
    for run_id, target in (("run-live", "#revenue"), ("run-live", "#other")):
        with pytest.raises(MetadataPermissionDenied):
            async with tasks.transaction("task") as (_, conn):
                await conn.execute(insert, (run_id, GRAPH, target))
    await failed_run(tasks, "run-2")
    for statement in ("UPDATE lakespace_meta.audit_task_failure_events SET target='#x'",
                      "DELETE FROM lakespace_meta.audit_task_failure_events"):
        for workload in ("web", "task"):
            with pytest.raises(MetadataPermissionDenied):
                async with tasks.transaction(workload) as (_, conn):
                    await conn.execute(statement)
    with pytest.raises(MetadataPermissionDenied):
        async with tasks.transaction("query") as (_, conn):
            await conn.execute(insert, ("run-2", GRAPH, "#revenue"))


async def test_maintenance_blocks_target_changes(tasks):  # noqa: F811
    await tasks.admin("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    with pytest.raises(MetadataReadOnlyMaintenance):
        async with tasks.transaction() as (repo, _):
            await repo.replace_notifications(GRAPH, ["#revenue"])
    await tasks.admin("UPDATE lakespace_meta.deployment_state SET maintenance=false")


async def test_the_migration_reverts_in_maintenance_and_reapplies(environment, tmp_path):  # noqa: F811
    (tmp_path / "rollback").mkdir()
    for path in sorted(MIGRATION_DIRECTORY.glob("*.sql")):
        (tmp_path / path.name).write_bytes(path.read_bytes())
    for path in (MIGRATION_DIRECTORY / "rollback").glob("*.sql"):
        (tmp_path / "rollback" / path.name).write_bytes(path.read_bytes())
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=tmp_path)
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    latest = len(load_migrations(tmp_path))
    for version in range(latest, 85, -1):
        assert (await revert(migrator, version=version, directory=tmp_path)).schema_version \
            == version - 1
    cursor = await environment.admin.execute(
        "SELECT count(*) AS n FROM pg_class WHERE relnamespace='lakespace_meta'::regnamespace "
        "AND relname IN ('config_task_notifications','audit_task_failure_events')")
    assert (await cursor.fetchall()) == [{"n": 0}]
    assert (await migrate(migrator, app_version="d" * 40, directory=tmp_path)).applied_versions \
        == tuple(range(86, latest + 1))
    async with await psycopg.AsyncConnection.connect(migrator.dsn) as conn:
        cursor = await conn.execute(
            "SELECT tgname FROM pg_trigger WHERE tgname='config_task_graph_runs_failure_events'")
        assert len(await cursor.fetchall()) == 1


def test_the_reversal_drops_exactly_what_0073_adds():
    [migration] = [m for m in load_migrations() if m.name.startswith("0086_")]
    reversal = (MIGRATION_DIRECTORY / "rollback" / migration.name).read_text()
    for name in ("config_task_notifications", "audit_task_failure_events",
                 "task_notification_guard", "task_run_failure_events",
                 "config_task_graph_runs_failure_events"):
        assert re.search(rf"\b{name}\b", migration.statement)
        assert re.search(rf"\b{name}\b", reversal)
