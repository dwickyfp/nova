"""Task graph metadata on the real PG fixture: CAS, fencing, idempotency, scope."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from uuid import uuid4

import psycopg
import pytest
import pytest_asyncio
from psycopg.rows import dict_row

from app.core.metadata_bootstrap import WORKLOAD_ROLES
from app.core.metadata_db import (
    MetadataConflict,
    MetadataDatabase,
    MetadataIntegrityViolation,
    MetadataOperationFailed,
    MetadataPermissionDenied,
    MetadataReadOnlyMaintenance,
)
from app.core.metadata_migrations import migrate
from app.core.metadata_schema import load_migrations
from app.modules.access_control.security_context import SecurityContext
from app.modules.task_orchestration.metadata_repository import (
    TaskMetadataRepository,
    TaskOwnedByGateway,
    node_run_id,
)
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_workspaces import session

pytestmark = pytest.mark.metadata_pg
READERS = {"web", "query", "scheduler", "task"}


class Tasks:
    def __init__(self, env, epoch):
        self.environment = env
        self.epoch = epoch

    @asynccontextmanager
    async def transaction(self, workload="web", *, name="task-owner", read_only=False):
        user = session(name, active="ANALYST")
        db = MetadataDatabase(self.environment.role_config("lakespace_meta_" + workload))
        try:
            await db.open(schema_version=len(load_migrations()), metadata_epoch=self.epoch)
            actor = SecurityContext.from_session(user)
            async with db.transaction(actor, read_only=read_only) as conn:
                yield TaskMetadataRepository(conn, actor), conn
        finally:
            await db.close()

    async def admin(self, query, params=()):
        cursor = await self.environment.admin.execute(query, params)
        return await cursor.fetchall() if cursor.description else None


@pytest_asyncio.fixture
async def tasks(environment):  # noqa: F811
    await environment.bootstrap()
    await migrate(environment.role_config("lakespace_meta_migrator"), app_version="d" * 40)
    epoch = str(uuid4())
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=false", (epoch,),
    )
    return Tasks(environment, epoch)


def task(**changes):
    return {"name": "load_orders", "database_name": "sales", "schema_name": None,
            "definition": "INSERT INTO t SELECT 1", "schedule_kind": "interval",
            "schedule_expr": "5 MINUTE", "timezone": "UTC", "overlap_policy": "skip",
            "handler_config": {"retries": 1}, **changes}


async def create_task(tasks, **changes):
    async with tasks.transaction() as (repo, _):
        return await repo.create_task(task(**changes))


async def test_internal_handler_allowlist_preserves_definition_and_version_guards(tasks):
    from app.modules.task_orchestration.internal_handlers import HANDLERS

    for handler in sorted(HANDLERS):
        row = await create_task(tasks, name=handler, handler=handler, definition="")
        assert row["handler"] == handler and row["provenance"] == "runtime"
        async with tasks.transaction() as (repo, _):
            updated = await repo.update_task(
                row["id"], {"handler_config": {"revision": 2}}, expected_version=1,
            )
        assert updated["version"] == 2 and updated["handler"] == handler
        with pytest.raises(MetadataConflict):
            async with tasks.transaction() as (repo, _):
                await repo.update_task(row["id"], {"handler_config": {}}, expected_version=1)
        with pytest.raises(MetadataPermissionDenied):
            async with tasks.transaction() as (_, conn):
                await conn.execute(
                    "UPDATE lakespace_meta.config_tasks SET handler='sql',version=version+1 "
                    "WHERE id=%s", (row["id"],),
                )
    for handler in ("intelligence.unknown", "agents.unknown", "python.exec", "sql_scripts"):
        with pytest.raises(MetadataIntegrityViolation):
            await create_task(tasks, name=handler, handler=handler)


async def test_every_user_task_handler_is_accepted(tasks):
    """CREATE TASK writes each user handler, including a BEGIN ... END script."""
    from app.modules.task_orchestration.ddl import USER_HANDLERS

    for handler in sorted(USER_HANDLERS):
        config = {"statements": ["INSERT INTO t SELECT 1"]} if handler == "sql_script" else {}
        row = await create_task(
            tasks, name="user_" + handler, handler=handler, handler_config=config,
        )
        assert row["handler"] == handler and row["version"] == 1


async def test_definition_changes_need_the_version_they_read(tasks):
    row = await create_task(tasks)
    assert row["version"] == 1 and row["created_by"] == "task-owner"
    assert row["handler_config"] == {"retries": 1}
    ready = asyncio.Barrier(2)

    async def edit(expr):
        async with tasks.transaction() as (repo, _):
            await ready.wait()
            return await repo.update_task(row["id"], {"schedule_expr": expr}, expected_version=1)

    results = await asyncio.gather(edit("1 MINUTE"), edit("2 MINUTE"), return_exceptions=True)
    assert sum(isinstance(r, dict) for r in results) == 1
    assert sum(isinstance(r, MetadataConflict) for r in results) == 1
    winner = next(r for r in results if isinstance(r, dict))
    assert winner["version"] == 2
    with pytest.raises(MetadataIntegrityViolation):
        async with tasks.transaction() as (_, conn):
            await conn.execute("UPDATE lakespace_meta.config_tasks SET definition='x' WHERE id=%s",
                               (row["id"],))


async def test_failure_counter_is_atomic_and_not_a_definition_change(tasks):
    row = await create_task(tasks)

    async def fail():
        async with tasks.transaction("task") as (repo, _):
            return await repo.increment_consecutive_failures(row["id"])

    results = await asyncio.gather(*(fail() for _ in range(6)))
    assert sorted(results) == [1, 2, 3, 4, 5, 6]
    async with tasks.transaction("task") as (repo, _):
        await repo.reset_consecutive_failures(row["id"])
        current = await repo.get_task(row["id"])
    assert current["consecutive_fail_count"] == 0 and current["version"] == 1
    actions = await tasks.admin(
        "SELECT action FROM lakespace_meta.audit_log WHERE metadata_table='config_tasks'")
    assert [a["action"] for a in actions] == ["CREATE"]
    with pytest.raises(MetadataPermissionDenied):
        async with tasks.transaction("task") as (repo, _):
            await repo.update_task(row["id"], {"schedule_expr": "x"}, expected_version=1)


async def test_scoped_names_compare_null_scopes_deliberately(tasks):
    await create_task(tasks, schema_name=None)
    await create_task(tasks, schema_name="public")
    with pytest.raises(MetadataConflict):
        await create_task(tasks, schema_name=None)
    async with tasks.transaction(read_only=True) as (repo, _):
        assert len(await repo.find_task("load_orders", "sales", None)) == 1
        assert len(await repo.find_task("load_orders", "sales", "public")) == 1
        assert await repo.find_task("load_orders", None, None) == []


@pytest.mark.parametrize("bad", [
    {"schedule_kind": "hourly"}, {"overlap_policy": "replace"}, {"handler": "java"},
    {"lifecycle_state": "PAUSED"}, {"name": " "},
])
async def test_invalid_definitions_are_refused(tasks, bad):
    with pytest.raises(MetadataIntegrityViolation):
        await create_task(tasks, **bad)


async def test_edges_are_unique_scoped_and_not_self_loops(tasks):
    async with tasks.transaction() as (repo, _):
        edge = await repo.create_edge("g1", {"parent_task": "a", "child_task": "b"})
        await repo.create_edge("g1", {"parent_task": "a", "child_task": "b",
                                      "edge_kind": "finalize"})
        assert len(await repo.list_edges("g1")) == 2
    with pytest.raises(MetadataConflict):
        async with tasks.transaction() as (repo, _):
            await repo.create_edge("g1", {"parent_task": "a", "child_task": "b"})
    for bad in ({"parent_task": "a", "child_task": "a"},
                {"parent_task": "a", "child_task": "c", "edge_kind": "before"}):
        with pytest.raises(MetadataIntegrityViolation):
            async with tasks.transaction() as (repo, _):
                await repo.create_edge("g1", bad)
    async with tasks.transaction() as (repo, _):
        assert await repo.delete_edge(edge["id"]) is True


async def test_graph_runs_are_created_once_and_never_reset(tasks):
    async def create():
        async with tasks.transaction("scheduler") as (repo, _):
            return await repo.create_graph_run_once({"id": "run-1", "graph_id": "g1",
                                                     "trigger_type": "schedule"})

    results = await asyncio.gather(*(create() for _ in range(4)))
    assert sum(created for _, created in results) == 1
    async with tasks.transaction("task") as (repo, _):
        generation = await repo.claim_graph_run("run-1", ["pending"], "running")
    assert generation == 1
    async with tasks.transaction("scheduler") as (repo, _):
        again, created = await repo.create_graph_run_once({"id": "run-1", "graph_id": "g1"})
    assert created is False and again["state"] == "running"
    with pytest.raises(MetadataConflict):
        async with tasks.transaction("scheduler") as (repo, _):
            await repo.create_graph_run_once({"id": "run-1", "graph_id": "other"})


async def test_graph_ids_hold_the_longest_qualified_task_name(tasks):
    """database (128) . schema (128) . name (256): revision 0058 widened the id."""
    graph_id = ".".join(("d" * 128, "s" * 128, "t" * 256))
    assert len(graph_id) == 514
    async with tasks.transaction() as (repo, _):
        edge = await repo.create_edge(graph_id, {"parent_task": "a", "child_task": "b"})
        assert [row["graph_id"] for row in await repo.list_edges(graph_id)] == [graph_id]
        await repo.delete_edge(edge["id"])
    async with tasks.transaction("scheduler") as (repo, _):
        run, created = await repo.create_graph_run_once(
            {"id": "run-long", "graph_id": graph_id, "trigger_type": "schedule"})
    assert created is True and run["graph_id"] == graph_id
    # One octet more is refused by the column (SQLSTATE 22001), never truncated.
    with pytest.raises(MetadataOperationFailed):
        async with tasks.transaction("scheduler") as (repo, _):
            await repo.create_graph_run_once({"id": "run-longer", "graph_id": graph_id + "x"})


async def test_the_query_workload_records_a_manual_run_but_cannot_move_it(tasks):
    """EXECUTE TASK from a SQL worksheet runs in the query workload (revision 47)."""
    async with tasks.transaction("query") as (repo, _):
        run, created = await repo.create_graph_run_once(
            {"id": "run-q", "graph_id": "g1", "trigger_type": "manual",
             "execution_user": "task-owner", "execution_role": "ANALYST"},
        )
    assert created and run["state"] == "pending"
    with pytest.raises(MetadataPermissionDenied):
        async with tasks.transaction("query") as (repo, _):
            await repo.claim_graph_run("run-q", ["pending"], "running")


async def test_a_stale_graph_worker_cannot_move_or_heartbeat_the_run(tasks):
    async with tasks.transaction("scheduler") as (repo, _):
        await repo.create_graph_run_once({"id": "run-2", "graph_id": "g1"})
    async with tasks.transaction("task") as (repo, _):
        old = await repo.claim_graph_run("run-2", ["pending"], "running")
        new = await repo.claim_graph_run("run-2", ["running"], "running")
        assert (old, new) == (1, 2)
        assert await repo.heartbeat_graph_run("run-2", generation=old) is False
        assert await repo.transition_graph_run("run-2", ["running"], "failed",
                                               generation=old) is False
        assert await repo.transition_graph_run("run-2", ["running"], "success",
                                               generation=new) is True
        done = await repo.get_graph_run("run-2")
        assert done["state"] == "success" and done["finished_at"] is not None
        assert await repo.claim_graph_run("run-2", ["success"], "running") is None


async def test_node_runs_use_the_source_ids_and_fence_stale_workers(tasks):
    async def create():
        async with tasks.transaction("task") as (repo, _):
            return await repo.create_task_run_once("run-3", "task-a", 1)

    results = await asyncio.gather(*(create() for _ in range(3)))
    assert sum(created for _, created in results) == 1
    assert results[0][0]["id"] == node_run_id("run-3", "task-a", 1)
    run_id = results[0][0]["id"]
    async with tasks.transaction("task") as (repo, _):
        first = await repo.claim_task_run(run_id, ["pending"])
        assert await repo.claim_task_run(run_id, ["pending"]) is None
    await asyncio.sleep(0.05)  # the heartbeat lapses for a zero-second threshold
    async with tasks.transaction("task") as (repo, _):
        assert await repo.abandon_stale_task_runs(older_than_seconds=0) == [run_id]
        second = await repo.claim_task_run(run_id, ["abandoned"])
        assert second == first + 1
        # The first worker comes back late: it can neither heartbeat nor finish.
        assert await repo.heartbeat_task_run(run_id, generation=first) is False
        assert await repo.finish_task_run(run_id, "failed", generation=first,
                                          error_message="late") is False
        assert await repo.finish_task_run(run_id, "success", generation=second,
                                          query_id="q-1") is True
        node = (await repo.list_task_runs("run-3"))[0]
        assert node["state"] == "success" and node["starrocks_query_id"] == "q-1"
        assert node["error_message"] is None and node["finished_at"] is not None
    with pytest.raises(MetadataIntegrityViolation):
        async with tasks.transaction("task") as (_, conn):
            await conn.execute("UPDATE lakespace_meta.config_task_runs SET state='running',"
                               "lease_generation=lease_generation+1 WHERE id=%s", (run_id,))


async def test_abandon_keeps_verification_evidence_and_refuses_stale_generation(tasks):
    async with tasks.transaction("task") as (repo, _):
        row, _ = await repo.create_task_run_once("uncertain-run", "task-a", 1)
        generation = await repo.claim_task_run(row["id"], ["pending"])
        assert await repo.abandon_task_run(
            row["id"], generation=generation, query_id="engine-receipt",
            error_message="External outcome is unknown",
        )
        stored = (await repo.list_task_runs("uncertain-run"))[0]
        assert stored["state"] == "abandoned"
        assert stored["starrocks_query_id"] == "engine-receipt"
        assert stored["error_message"] == "External outcome is unknown"
        next_generation = await repo.claim_task_run(row["id"], ["abandoned"])
        assert next_generation == generation + 1
        assert not await repo.abandon_task_run(
            row["id"], generation=generation, query_id="stale-receipt",
            error_message="stale failure",
        )
        stored = (await repo.list_task_runs("uncertain-run"))[0]
        assert stored["state"] == "running"
        assert stored["starrocks_query_id"] == "engine-receipt"


async def test_existing_occurrences_are_found_across_bounded_batches(tasks):
    async with tasks.transaction("scheduler") as (repo, _):
        for run_id in ("batch-first", "batch-last"):
            await repo.create_graph_run_once({"id": run_id, "graph_id": "sales.public.job"})
        requested = ["batch-first", *[f"missing-{i}" for i in range(1000)], "batch-last"]
        assert await repo.existing_graph_run_ids(requested) == {"batch-first", "batch-last"}
        assert await repo.existing_graph_run_ids([]) == set()


async def test_role_bindings_are_revisioned_and_attributed(tasks):
    async with tasks.transaction(name="admin-1") as (repo, _):
        first = await repo.bind_role_execution_user("ANALYST", "svc_analyst")
        second = await repo.bind_role_execution_user("ANALYST", "svc_analyst_2")
        assert (first["metadata_revision"], second["metadata_revision"]) == (1, 2)
        assert second["configured_by"] == "admin-1"
        assert await repo.get_role_execution_user("ANALYST") == "svc_analyst_2"
    with pytest.raises(MetadataPermissionDenied):
        async with tasks.transaction("task") as (repo, _):
            await repo.bind_role_execution_user("ANALYST", "other")


@pytest.mark.parametrize(
    "workload", [role.removeprefix("lakespace_meta_") for role in WORKLOAD_ROLES],
)
async def test_workload_privileges(tasks, workload):
    row = await create_task(tasks)
    if workload not in READERS:
        with pytest.raises(MetadataPermissionDenied):
            async with tasks.transaction(workload, read_only=True) as (repo, _):
                await repo.get_task(row["id"])
        return
    async with tasks.transaction(workload, read_only=True) as (repo, _):
        assert (await repo.get_task(row["id"]))["name"] == "load_orders"
    if workload in {"scheduler", "task"}:
        with pytest.raises(MetadataPermissionDenied):
            async with tasks.transaction(workload) as (repo, _):
                await repo.delete_task(row["id"])
    if workload in {"web", "query", "scheduler"}:
        with pytest.raises(MetadataPermissionDenied):
            async with tasks.transaction(workload) as (repo, _):
                await repo.create_task_run_once("run-x", row["id"])


async def test_run_history_cannot_be_deleted(tasks):
    async with tasks.transaction("scheduler") as (repo, _):
        await repo.create_graph_run_once({"id": "run-4", "graph_id": "g1"})
    for workload in ("web", "task"):
        with pytest.raises(MetadataPermissionDenied):
            async with tasks.transaction(workload) as (_, conn):
                await conn.execute("DELETE FROM lakespace_meta.config_task_graph_runs")


async def test_maintenance_blocks_writes(tasks):
    row = await create_task(tasks)
    await tasks.admin("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    with pytest.raises(MetadataReadOnlyMaintenance):
        async with tasks.transaction("task") as (repo, _):
            await repo.increment_consecutive_failures(row["id"])
    async with tasks.transaction(read_only=True) as (repo, _):
        assert await repo.get_task(row["id"])


async def test_import_keeps_legacy_rows_including_ambiguous_names(tasks):
    env = tasks.environment
    async with await psycopg.AsyncConnection.connect(
        env.role_config("lakespace_meta_migrator").dsn, autocommit=True,
    ) as conn:
        await tasks.admin("UPDATE lakespace_meta.deployment_state SET maintenance=true")
        async with conn.transaction():
            await conn.execute("SET LOCAL ROLE lakespace_meta_owner")
            for identity in ("legacy-1", "legacy-2"):
                await conn.execute(
                    "INSERT INTO lakespace_meta.config_tasks (id,name,database_name,schema_name,"
                    "schedule_kind,timezone,version,created_at) "
                    "VALUES (%s,'dup','sales',NULL,'manual','UTC',7,NULL)", (identity,))
            await conn.execute(
                "INSERT INTO lakespace_meta.config_task_runs (id,graph_run_id,task_id,state) "
                "VALUES ('legacy-node','run-old','legacy-1','running')")
        await tasks.admin("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    async with tasks.transaction() as (repo, _):
        assert [row["id"] for row in await repo.find_task("dup", "sales", None)] == [
            "legacy-1", "legacy-2"]
        updated = await repo.update_task("legacy-1", {"definition": "x"}, expected_version=7)
        assert updated["version"] == 8
    async with tasks.transaction("task") as (repo, _):
        # An imported running node has no live lease: it must be retaken first.
        assert await repo.finish_task_run("legacy-node", "success", generation=1) is False
        assert await repo.claim_task_run("legacy-node", ["running"]) == 1


async def test_process_factory_reserves_due_tasks_under_its_live_pg_lease(tasks, monkeypatch):
    from unittest.mock import AsyncMock

    from app.core.metadata_runtime import install_metadata_db, uninstall_metadata_db
    from app.modules.query_autopilot import jobs as autopilot_jobs
    from app.modules.task_orchestration import stream_triggers
    from app.modules.task_orchestration.repository import task_orchestration_repository
    from app.modules.task_orchestration.service import build_scheduler_service

    await create_task(tasks, schedule_expr="EVERY(INTERVAL 1 SECOND)")
    await asyncio.sleep(1.05)
    monkeypatch.setattr(
        task_orchestration_repository, "get_engine_timezone", AsyncMock(return_value="UTC"),
    )
    monkeypatch.setattr(stream_triggers, "plan_stream_triggers", AsyncMock(return_value=[]))
    monkeypatch.setattr(autopilot_jobs, "schedule_due_jobs", AsyncMock())
    transport = AsyncMock()
    database = MetadataDatabase(tasks.environment.role_config("lakespace_meta_scheduler"))
    await database.open(schema_version=len(load_migrations()), metadata_epoch=tasks.epoch)
    install_metadata_db(database)
    first, second = build_scheduler_service(transport), build_scheduler_service(transport)
    try:
        assert await first.run_once() is True
        assert await second.run_once() is False
        assert await first.run_once() is True
        runs = await tasks.admin("SELECT id,job_id,state FROM "
                                 "lakespace_meta.config_task_graph_runs")
        assert len(runs) == 1 and runs[0]["state"] == "pending" and runs[0]["job_id"]
        assert len(await tasks.admin("SELECT id FROM lakespace_meta.job_queue")) == 1
        assert len(await tasks.admin("SELECT id FROM lakespace_meta.outbox_events")) == 1
        transport.publish_graph_run.assert_awaited_once()
        await first._leader_lock.release()
        assert await second.run_once() is True
        assert len(await tasks.admin("SELECT id FROM lakespace_meta.config_task_graph_runs")) == 1
        transport.publish_graph_run.assert_awaited_once()
    finally:
        await first._leader_lock.release()
        await second._leader_lock.release()
        uninstall_metadata_db(database)
        await database.close()


async def test_run_tallies_carry_average_time_and_day_and_month_windows(tasks):
    """Frames 08–08e: the Tasks figures read these windows from one grouped query."""
    rows = [
        # id, state, started hours ago, duration seconds
        ("w-1", "success", 1, 40), ("w-2", "success", 3, 44), ("w-3", "failed", 2, 5),
        ("w-4", "success", 30, 60), ("w-5", "failed", 40, 9),
        ("w-6", "success", 24 * 40, 30), ("w-7", "cancelled", 5, None),
    ]
    # Only the migrator, as the owner and in maintenance, writes run rows directly.
    await tasks.admin("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    await _as_migrator(tasks, *(
        ("INSERT INTO lakespace_meta.config_task_graph_runs "
         "(id,graph_id,trigger_type,state,started_at,finished_at) VALUES "
         "(%s,'g-tally','schedule',%s,now()-make_interval(hours=>%s),"
         "now()-make_interval(hours=>%s)+make_interval(secs=>%s))",
         (run_id, state, hours, hours, seconds))
        for run_id, state, hours, seconds in rows
    ))
    await tasks.admin("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    async with tasks.transaction(read_only=True) as (repo, _):
        rows = await repo.count_graph_runs_by_graph()
        tally = next(row for row in rows if row["graph_id"] == "g-tally")
    assert (tally["total"], tally["success"], tally["failed"]) == (7, 4, 2)
    # Successful runs only: (40 + 44 + 60 + 30) / 4 seconds.
    assert int(tally["avg_duration_ms"]) == 43500
    assert (tally["runs_day"], tally["runs_prev_day"]) == (4, 2)
    assert (tally["failed_day"], tally["failed_prev_day"]) == (1, 1)
    assert (tally["success_30d"], tally["finished_30d"]) == (3, 5)
    assert (tally["success_prev_30d"], tally["finished_prev_30d"]) == (1, 1)


# ── W5 task transfers (R7) ───────────────────────────────────────────


async def _as_migrator(tasks, *statements):
    """Run statements as the cutover operator: the migrator through the owner role."""
    async with await psycopg.AsyncConnection.connect(
        tasks.environment.role_config("lakespace_meta_migrator").dsn, autocommit=True,
        row_factory=dict_row,
    ) as conn, conn.transaction():
        await conn.execute("SET LOCAL ROLE lakespace_meta_owner")
        rows = None
        for sql, params in statements:
            cursor = await conn.execute(sql, params)
            rows = await cursor.fetchall() if cursor.description else rows
        return rows


_TRANSFER = (
    "INSERT INTO lakespace_meta.config_task_transfers (task_id,graph_id,root_task_id,gateway_task,"
    "owner_scheduler,state,execution_user,execution_role,creator,cadence_change,pg_watermark,"
    "changed_by) VALUES (%s,%s,%s,'sales.public.load_orders','gateway','fenced','runner',"
    "'ANALYST','task-owner','catch_up_to_coalesce','2026-12-01T00:00:00Z','operator')"
)


async def test_a_transfer_fences_every_run_and_keeps_its_watermark(tasks):
    row = await create_task(tasks)
    graph = "sales.load_orders"
    with pytest.raises(psycopg.errors.ObjectNotInPrerequisiteState):
        # Maintenance is off: even the migrator cannot write a transfer.
        await _as_migrator(tasks, (_TRANSFER, (row["id"], graph, row["id"])))
    await tasks.admin("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    await _as_migrator(tasks, (_TRANSFER, (row["id"], graph, row["id"])))
    with pytest.raises(psycopg.errors.CheckViolation):
        await _as_migrator(tasks, (
            "UPDATE lakespace_meta.config_task_transfers SET "
            "pg_watermark=now(),revision=revision+1",
            ()))
    with pytest.raises(psycopg.errors.CheckViolation):
        await _as_migrator(tasks, (
            "UPDATE lakespace_meta.config_task_transfers SET state='applied'", ()))
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        await _as_migrator(tasks, ("DELETE FROM lakespace_meta.config_task_transfers", ()))
    shown = await _as_migrator(
        tasks,
        ("UPDATE lakespace_meta.config_task_transfers SET state='applied',revision=revision+1", ()),
        ("SELECT state, revision, pg_watermark FROM lakespace_meta.config_task_transfers", ()),
    )
    assert (shown[0]["state"], shown[0]["revision"]) == ("applied", 2)
    await tasks.admin("UPDATE lakespace_meta.deployment_state SET maintenance=false")

    for workload, trigger in (("scheduler", "schedule"), ("query", "manual")):
        with pytest.raises(TaskOwnedByGateway):
            async with tasks.transaction(workload) as (repo, _):
                await repo.create_graph_run_once({"graph_id": graph, "trigger_type": trigger})
    async with tasks.transaction("scheduler", read_only=True) as (repo, _):
        assert [t["task_id"] for t in await repo.list_task_transfers()] == [row["id"]]
        assert await repo.gateway_owns_graph(graph)
    with pytest.raises(MetadataPermissionDenied):
        async with tasks.transaction("web") as (_, conn):
            await conn.execute("UPDATE lakespace_meta.config_task_transfers SET changed_by='me'")


async def test_a_rolled_back_transfer_needs_its_floor_and_returns_the_graph(tasks):
    row = await create_task(tasks)
    graph = "sales.load_orders"
    await tasks.admin("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    await _as_migrator(tasks, (_TRANSFER, (row["id"], graph, row["id"])))
    with pytest.raises(psycopg.errors.CheckViolation):
        await _as_migrator(tasks, (
            "UPDATE lakespace_meta.config_task_transfers SET owner_scheduler='pg',"
            "state='rolled_back',revision=revision+1", ()))
    with pytest.raises(psycopg.errors.CheckViolation):
        # The coalesced time is after the native watermark and at most the floor.
        await _as_migrator(tasks, (
            "UPDATE lakespace_meta.config_task_transfers SET owner_scheduler='pg',"
            "state='rolled_back',native_watermark='2026-12-02T00:00:00Z',"
            "coalesced_due='2026-12-01T00:00:00Z',resume_floor='2026-12-03T00:00:00Z',"
            "revision=revision+1", ()))
    await _as_migrator(tasks, (
        "UPDATE lakespace_meta.config_task_transfers SET owner_scheduler='pg',state='rolled_back',"
        "native_watermark='2026-12-02T00:00:00Z',coalesced_due='2026-12-02T00:05:00Z',"
        "resume_floor='2026-12-03T00:00:00Z',revision=revision+1", ()))
    marks = await _as_migrator(tasks, (
        "SELECT root_task_id, max(scheduled_at) FROM lakespace_meta.scheduled_occurrences "
        "GROUP BY root_task_id", ()))
    assert marks == []
    await tasks.admin("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    async with tasks.transaction("scheduler") as (repo, _):
        assert not await repo.gateway_owns_graph(graph)
        _, created = await repo.create_graph_run_once({"graph_id": graph,
                                                       "trigger_type": "schedule"})
    assert created
