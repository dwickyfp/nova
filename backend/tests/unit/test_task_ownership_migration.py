from datetime import UTC, datetime

import pytest

from app.modules.task_orchestration import ownership_migration as om
from app.modules.task_orchestration.ownership_migration import plan_ownership
from tests.unit.single_engine import starrocks_path


def task(name, handler="sql", schema="public"):
    return dict(
        id=f"{schema}/{name}",
        name=name,
        database_name="lake",
        schema_name=schema,
        handler=handler,
        owner_role="analyst",
        created_by="author",
    )


def test_mixed_graph_stays_whole_and_standalone_sql_moves_with_execution_account():
    tasks = [
        task("source"),
        task("script", "python"),
        task("sql"),
        task("monitor", "agents.quality"),
    ]
    edges = [dict(graph_id="lake.public.source", parent_task="source", child_task="script")]
    report = plan_ownership(tasks, edges, {"analyst": "execution_account"})
    assert report == plan_ownership(list(reversed(tasks)), edges, {"analyst": "execution_account"})
    rows = {g["graph_id"]: g for g in report["graphs"]}
    assert (
        rows["lake.public.source"]["target_owner"],
        rows["lake.public.monitor"]["target_owner"],
    ) == ("pg", "pg")
    assert [t["name"] for t in rows["lake.public.source"]["tasks"]] == ["script", "source"]
    native = rows["lake.public.sql"]
    assert native["target_owner"] == "gateway" and not native["refusals"]
    assert native["tasks"][0]["scheduled_principal"] == "execution_account"
    assert native["tasks"][0]["creator"] == "author"
    assert not report["unassigned_task_ids"]


def test_missing_binding_reports_task_and_dangling_dependency():
    tasks = [task("one")]
    edges = [dict(graph_id="lake.public.one", parent_task="one", child_task="absent")]
    graph = plan_ownership(tasks, edges, {})["graphs"][0]
    assert graph["tasks"][0]["task_id"] == "public/one"
    assert graph["refusals"] == [
        "Expected one task for absent, found 0",
        "Scheduled execution principal has no recorded role binding",
    ]


def test_multi_root_sql_graph_stays_pg_without_refusal_or_cadence_change():
    tasks = [task("a"), task("b"), task("join")]
    for row in tasks[:2]:
        row["schedule_kind"] = "interval"
    edges = [
        dict(graph_id="lake.public.a", parent_task=root, child_task="join") for root in ("a", "b")
    ]
    graph = plan_ownership(tasks, edges, {})["graphs"][0]
    assert graph["roots"] == ["a", "b"]
    assert graph["retained_multi_root"] and graph["target_owner"] == "pg"
    assert not graph["refusals"]
    assert all(t["cadence_change"] is None for t in graph["tasks"])


def test_every_member_of_scheduled_migrated_graph_is_reported():
    root = {**task("a"), "schedule_kind": "cron"}
    tasks = [root, task("child"), task("final")]
    edges = [
        dict(graph_id="lake.public.a", parent_task="a", child_task="child", edge_kind="after"),
        dict(graph_id="lake.public.a", parent_task="a", child_task="final", edge_kind="finalize"),
    ]
    graph = plan_ownership(tasks, edges, {"analyst": "scheduled"})["graphs"][0]
    assert graph["roots"] == ["a"] and not graph["retained_multi_root"]
    assert graph["target_owner"] == "gateway"
    assert [t["cadence_change"] for t in graph["tasks"]] == ["catch_up_to_coalesce"] * 3


# ── the transfer tool ────────────────────────────────────────────────


def snapshot(tasks, edges=(), active=()):
    edges = list(edges)
    users = {"analyst": "runner"}
    return {
        "format": om.EXPORT_FORMAT, "tasks": tasks, "edges": edges, "execution_users": users,
        "watermarks": {t["id"]: "2026-12-01T00:00:00+00:00" for t in tasks},
        "active_graphs": list(active), "transfers": {},
        "ownership": plan_ownership(tasks, edges, users),
    }


def sql_task(name, **changes):
    return {**task(name), "definition": f"INSERT INTO t_{name} SELECT 1",
            "schedule_kind": "manual", "timezone": "UTC", **changes}


def translated(*tasks, manual=()):
    out = {}
    for t in tasks:
        if t["name"] in manual:
            out[t["id"]] = {"id": t["id"], "status": "manual",
                            "manual": [{"code": "insert_overwrite", "detail": "x"}]}
        else:
            out[t["id"]] = {"id": t["id"], "status": "translated",
                            "target": f"lake.public.{t['name']}",
                            "statements": [f"INSERT INTO lake.public.t_{t['name']} SELECT 1"]}
    return out


def dag():
    root = sql_task("root", schedule_kind="cron", schedule_expr="0  2 * * *",
                    timezone="Asia/Jakarta", overlap_policy="queue")
    child = sql_task("child", handler="sql_script", definition=None,
                     handler_config={"statements": ["DELETE FROM a", "INSERT INTO a SELECT 1"]})
    final = sql_task("final")
    edges = [
        dict(graph_id="lake.public.root", parent_task="root", child_task="child",
             edge_kind="after"),
        dict(graph_id="lake.public.root", parent_task="root", child_task="final",
             edge_kind="finalize"),
    ]
    return [root, child, final], edges


def test_a_sql_dag_becomes_root_first_gateway_tasks_with_pinned_identity():
    tasks, edges = dag()
    snap = snapshot(tasks, edges)
    t = om.graph_transfer(snap["ownership"]["graphs"][0], snap, translated(*tasks))
    assert not t.held and t.root_task_id == "public/root"
    root, *others = t.tasks
    assert root.create_sql == (
        "CREATE TASK lake.public.root SCHEDULE = CRON '0 2 * * *' TIMEZONE 'Asia/Jakarta' "
        "OVERLAP = QUEUE COMMENT = 'lakespace-task-transfer:public/root' "
        "AS INSERT INTO lake.public.t_root SELECT 1"
    )
    by_name = {x.name: x.create_sql for x in others}
    assert by_name["child"].startswith("CREATE TASK lake.public.child AFTER lake.public.root ")
    assert by_name["final"].startswith(
        "CREATE TASK lake.public.final FINALIZER_OF = lake.public.root ")
    assert om.ownership_sql(root) == [
        "GRANT OWNERSHIP ON TASK lake.public.root TO ROLE analyst",
        'ALTER TASK lake.public.root SET RUN_AS_USER = "runner"',
    ]
    # The bodies file carries the stored statements; reports carry none.
    bodies = om.bodies_file(snap)
    assert bodies["format"] == "lakespace-app-tasks/1"
    assert {b["name"]: b["statements"] for b in bodies["tasks"]}["child"] == [
        "DELETE FROM a", "INSERT INTO a SELECT 1"]
    rows = om.dry_run_rows(snap, translated(*tasks))
    assert rows[0]["status"] == "ready" and rows[0]["run_as_user"] == "runner"
    assert "INSERT" not in str(rows)


def test_a_block_body_runs_its_statements_in_order():
    tasks, edges = dag()
    report = translated(*tasks)
    report["public/root"]["statements"] = ["DELETE FROM a;", "INSERT INTO a SELECT 1"]
    snap = snapshot(tasks, edges)
    t = om.graph_transfer(snap["ownership"]["graphs"][0], snap, report)
    assert t.tasks[0].create_sql.endswith("AS BEGIN DELETE FROM a; INSERT INTO a SELECT 1; END")


@pytest.mark.parametrize(
    ("changes", "manual", "active", "reason"),
    [
        ({"when_expr": "x > 1"}, (), (), "condition_sql:root"),
        ({"when_ast": "{}"}, (), (), "condition_not_translated:root"),
        ({}, ("root",), (), "insert_overwrite:root"),
        ({}, (), ("lake.public.root",), "not_drained"),
        ({"timezone": "+07:00"}, (), (), "schedule_timezone"),
        ({"schedule_kind": "interval", "schedule_expr": "5 SECOND"}, (), (), "schedule_interval"),
        ({"schedule_kind": "manual"}, (), (), "unscheduled_root"),
    ],
)
def test_what_the_gateway_cannot_hold_stays_on_the_app_scheduler(changes, manual, active, reason):
    root = sql_task("root", **{"schedule_kind": "cron", "schedule_expr": "0 2 * * *", **changes})
    snap = snapshot([root], active=active)
    t = om.graph_transfer(snap["ownership"]["graphs"][0], snap, translated(root, manual=manual))
    assert reason in t.held and not t.tasks
    rows = om.dry_run_rows(snap, translated(root, manual=manual))
    result, ok = om.report("dry-run", rows, [])
    assert rows[0]["status"] == "held" and not ok and result["result"] == "NOT_COMPLETE"


def test_interval_schedules_keep_their_unit():
    clause, reason = om.schedule_clause({"schedule_kind": "interval",
                                         "schedule_expr": "EVERY(INTERVAL 15 MINUTE)"})
    assert (clause, reason) == ("EVERY 15 MINUTE", None)


def test_rollback_coalesces_the_window_once_and_floors_at_the_last_time():
    root = {"schedule_kind": "cron", "schedule_expr": "*/5 * * * *", "timezone": "UTC"}
    native = datetime(2026, 12, 6, 1, 0, tzinfo=UTC)
    assert om.rollback_marks(root, native, datetime(2026, 12, 6, 1, 3, tzinfo=UTC)) == (
        None, native)
    assert om.rollback_marks(root, native, datetime(2026, 12, 6, 1, 17, tzinfo=UTC)) == (
        datetime(2026, 12, 6, 1, 5, tzinfo=UTC), datetime(2026, 12, 6, 1, 15, tzinfo=UTC))
    # A window longer than the catch-up cap still coalesces its first time.
    assert om.rollback_marks(root, native, datetime(2026, 12, 9, tzinfo=UTC))[0] == datetime(
        2026, 12, 6, 1, 5, tzinfo=UTC)


class Gateway:
    """The gateway's tasks as SHOW TASKS shows them."""

    def __init__(self):
        self.tasks: dict[str, dict] = {}
        self.sql: list[str] = []

    async def __call__(self, sql):
        self.sql.append(sql)
        words = sql.split()
        if sql.startswith("SHOW TASKS LIKE"):
            name = words[3].strip("'")
            return [t for t in self.tasks.values() if t["name"] == name]
        if sql.startswith("CREATE TASK"):
            comment = sql.split("COMMENT = '")[1].split("'")[0]
            self.tasks[words[2]] = {"name": words[2].split(".")[-1], "comment": comment,
                                    "owner_role": "creator_role", "run_as_user": "op",
                                    "run_as_role": "creator_role", "state": "suspended",
                                    "last_scheduled_at": None}
        elif sql.startswith("GRANT OWNERSHIP"):
            self.tasks[words[4]].update(owner_role=words[-1], run_as_role=words[-1])
        elif "SET RUN_AS_USER" in sql:
            self.tasks[words[2]]["run_as_user"] = words[-1].strip('"')
        elif sql.endswith("SUSPEND"):
            self.tasks[words[2]]["state"] = "suspended"
        elif " RESUME AFTER " in sql:
            self.tasks[words[2]]["state"] = "started"
        return []


@pytest.fixture
def transfer(monkeypatch):
    gateway, records = Gateway(), []

    async def record(graph, creators, actor, change, marks=None):
        records.append((change, graph.graph_id, marks))
        return []

    async def watermark(task_id):
        return datetime(2026, 12, 1, tzinfo=UTC)

    monkeypatch.setattr(om, "_gateway", lambda actor: gateway)
    monkeypatch.setattr(om, "record_transfers", record)
    monkeypatch.setattr(om, "recorded_watermark", watermark)
    return gateway, records


async def test_apply_fences_first_and_is_idempotent(transfer):
    gateway, records = transfer
    tasks, edges = dag()
    snap = snapshot(tasks + [sql_task("py", handler="python")], edges)
    rows = await om._step("apply", snap, translated(*tasks), "operator")
    by_graph = {r["graph_id"]: r for r in rows}
    assert by_graph["lake.public.root"]["status"] == "applied"
    assert by_graph["lake.public.py"]["status"] == "stays"
    assert [r[0] for r in records] == ["fence", "applied"]
    created = [s for s in gateway.sql if s.startswith("CREATE")]
    assert len(created) == 3 and created[0].startswith("CREATE TASK lake.public.root")
    assert all(t["run_as_user"] == "runner" and t["owner_role"] == "analyst"
               for t in gateway.tasks.values())
    gateway.sql.clear()
    again = await om._step("apply", snap, translated(*tasks), "operator")
    assert {r["graph_id"]: r for r in again}["lake.public.root"]["status"] == "applied"
    assert not [s for s in gateway.sql if not s.startswith("SHOW")]


async def test_apply_never_takes_a_task_it_did_not_create(transfer):
    gateway, records = transfer
    root = sql_task("root", schedule_kind="cron", schedule_expr="0 2 * * *")
    gateway.tasks["lake.public.root"] = {"name": "root", "comment": "someone else's"}
    rows = await om._step("apply", snapshot([root]), translated(root), "operator")
    assert rows[0] == {"graph_id": "lake.public.root", "status": "exists_differs",
                       "task": "root"}
    assert [r[0] for r in records] == ["fence"]


async def test_resume_starts_after_the_watermark_and_keeps_a_suspended_root(transfer):
    gateway, records = transfer
    tasks, edges = dag()
    snap = snapshot(tasks, edges)
    await om._step("apply", snap, translated(*tasks), "operator")
    rows = await om._step("resume", snap, translated(*tasks), "operator")
    assert rows[0]["status"] == "resumed"
    assert ("ALTER TASK lake.public.root RESUME AFTER '2026-12-01T00:00:00+00:00'"
            in gateway.sql)
    tasks[0]["lifecycle_state"] = "SUSPENDED"
    rows = await om._step("resume", snapshot(tasks, edges), translated(*tasks), "operator")
    assert rows[0]["status"] == "kept_suspended"


async def test_rollback_suspends_and_hands_back_the_watermarks(transfer):
    gateway, records = transfer
    root = sql_task("root", schedule_kind="cron", schedule_expr="0 2 * * *")
    snap = snapshot([root])
    await om._step("apply", snap, translated(root), "operator")
    await om._step("resume", snap, translated(root), "operator")
    gateway.tasks["lake.public.root"]["last_scheduled_at"] = datetime(2026, 12, 5, 2, tzinfo=UTC)
    rows = await om._step("rollback", snap, translated(root), "operator")
    assert rows[0]["status"] == "rolled_back"
    assert gateway.tasks["lake.public.root"]["state"] == "suspended"
    change, _, marks = records[-1]
    assert change == "rolled_back"
    assert marks["native_watermark"] == datetime(2026, 12, 5, 2, tzinfo=UTC)
    # Whatever the clock says now, the marks satisfy the transfer row's checks.
    coalesced, floor = marks["coalesced_due"], marks["resume_floor"]
    assert floor >= marks["native_watermark"]
    assert coalesced is None or marks["native_watermark"] < coalesced <= floor


def test_inputs_of_another_format_are_refused(tmp_path):
    path = tmp_path / "report.json"
    path.write_text('{"format": "other"}')
    with pytest.raises(om.TransferRefused):
        om.read_translated(path)
    with pytest.raises(om.TransferRefused):
        om.read_snapshot(path)
    path.write_text("{")
    with pytest.raises(om.TransferRefused, match="line 1"):
        om.read_snapshot(path)


def test_a_stream_condition_moves_as_the_roots_when():
    from app.modules.task_orchestration.stream_when import dump

    tree = {"op": "or", "args": [{"op": "has_data", "stream": "lake.feed"},
                                 {"op": "has_data", "stream": "lake.other"}]}
    root = sql_task("root", when_expr="SYSTEM$STREAM_HAS_DATA('feed')",
                    when_ast=dump(tree, {"lake.feed": "s1", "lake.other": "s2"}))
    child = sql_task("child")
    edges = [dict(graph_id="lake.public.root", parent_task="root", child_task="child",
                  edge_kind="after")]
    snap = snapshot([root, child], edges)
    # The bodies file carries the typed tree, never the WHEN text.
    bodies = {b["name"]: b for b in om.bodies_file(snap)["tasks"]}
    assert bodies["root"]["condition"] == tree and "condition" not in bodies["child"]
    report = translated(root, child)
    report["public/root"]["when"] = (
        "STREAM lake.public.feed HAS DATA OR STREAM lake.public.other HAS DATA")
    t = om.graph_transfer(snap["ownership"]["graphs"][0], snap, report)
    # No schedule: a stream-triggered root, checked by the gateway every minute.
    assert not t.held, t.held
    assert t.tasks[0].create_sql.startswith(
        "CREATE TASK lake.public.root WHEN STREAM lake.public.feed HAS DATA OR "
        "STREAM lake.public.other HAS DATA OVERLAP = SKIP COMMENT = ")
    # With a schedule the WHEN comes first and gates each scheduled run.
    root.update(schedule_kind="cron", schedule_expr="0 2 * * *")
    t = om.graph_transfer(snapshot([root, child], edges)["ownership"]["graphs"][0], snap, report)
    assert " HAS DATA SCHEDULE = CRON '0 2 * * *' TIMEZONE 'UTC' OVERLAP" in t.tasks[0].create_sql


def test_a_condition_on_a_child_stays_on_the_app_scheduler():
    from app.modules.task_orchestration.stream_when import dump

    root = sql_task("root", schedule_kind="cron", schedule_expr="0 2 * * *")
    child = sql_task("child", when_ast=dump({"op": "has_data", "stream": "lake.feed"}, {}))
    edges = [dict(graph_id="lake.public.root", parent_task="root", child_task="child",
                  edge_kind="after")]
    snap = snapshot([root, child], edges)
    t = om.graph_transfer(snap["ownership"]["graphs"][0], snap, translated(root, child))
    assert t.held == ["condition_on_child:child"]


# ── bodies of the tasks the app scheduler keeps (W5 R7) ──────────────


def kept_graph():
    """A mixed graph: a Python root and a SQL child the app scheduler keeps."""
    root = sql_task("score", handler="python", definition="print(1)")
    child = sql_task("publish", definition="INSERT INTO `t_publish` SELECT 1")
    edges = [dict(graph_id="lake.public.score", parent_task="score", child_task="publish",
                  edge_kind="after")]
    return [root, child], edges


def test_the_bodies_file_carries_the_sql_tasks_the_app_scheduler_keeps():
    tasks, edges = kept_graph()
    snap = snapshot(tasks, edges)
    assert snap["ownership"]["graphs"][0]["target_owner"] == "pg"
    bodies = {b["name"]: b["statements"] for b in om.bodies_file(snap)["tasks"]}
    assert bodies == {"publish": ["INSERT INTO `t_publish` SELECT 1"]}


def test_a_kept_task_runs_its_translation_as_a_script_in_the_target_scope():
    _, child = kept_graph()[0]
    report = {child["id"]: {
        "id": child["id"], "status": "translated", "target": "lake.etl.publish",
        "statements": ["INSERT INTO lake.etl.t_publish SELECT 1;"]}}
    plan = om.body_rewrite(child, report)
    assert not plan.held
    assert plan.original == {"definition": "INSERT INTO `t_publish` SELECT 1",
                             "handler": "sql", "handler_config": None}
    assert plan.rewritten == {
        "definition": "INSERT INTO lake.etl.t_publish SELECT 1;", "handler": "sql_script",
        "handler_config": {"statements": ["INSERT INTO lake.etl.t_publish SELECT 1"],
                           "gateway_scope": {"database": "lake", "schema": "etl"}},
    }


@pytest.mark.parametrize(
    ("changes", "report", "held"),
    [
        ({}, None, ["not_translated"]),
        ({}, {"status": "manual", "manual": [{"code": "insert_overwrite"}]},
         ["insert_overwrite"]),
        ({"when_expr": "1 = 1"}, {"status": "translated", "target": "lake.public.p",
                                   "statements": ["SELECT 1"]}, ["condition_sql"]),
        ({}, {"status": "translated", "target": "p", "statements": ["SELECT 1"]},
         ["no_target"]),
    ],
)
def test_a_kept_task_without_a_whole_translation_keeps_its_body(changes, report, held):
    child = {**kept_graph()[0][1], **changes}
    plan = om.body_rewrite(child, {} if report is None else {child["id"]: report})
    assert plan.rewritten is None and plan.held == held


class _Rows:
    def __init__(self, rows):
        self._rows = rows

    async def fetchall(self):
        return self._rows


class _Metadata:
    """``config_tasks`` and ``config_task_transfers`` as the migrator sees them."""

    def __init__(self, tasks, moved=()):
        self.rows = {t["id"]: {k: t.get(k) for k in ("id", "definition", "handler",
                                                     "handler_config")} for t in tasks}
        self.moved = list(moved)
        self.updates = []

    async def execute(self, sql, params=()):

        if "config_task_transfers" in sql:
            return _Rows([{"task_id": m} for m in self.moved])
        if sql.startswith("SELECT id"):
            return _Rows([dict(self.rows[i]) for i in params[0] if i in self.rows])
        definition, handler, config, task_id = params
        assert "version=coalesce(version,1)+1" in sql
        self.rows[task_id].update(definition=definition, handler=handler,
                                  handler_config=None if config is None else config.obj)
        self.updates.append(task_id)
        return _Rows([])


@pytest.fixture
def metadata(monkeypatch):
    holder = {}

    async def migrator(body, *, read_only):
        assert not read_only
        return await body(holder["db"])

    monkeypatch.setattr(om, "_migrator", migrator)
    return holder


async def test_rewrite_and_restore_bodies_round_trip_and_never_overwrite(metadata):
    tasks, edges = kept_graph()
    moved = sql_task("moved")
    stale = sql_task("stale")
    snap = snapshot([*tasks, moved, stale], edges)
    report = {t["id"]: {"id": t["id"], "status": "translated", "target": f"lake.etl.{t['name']}",
                        "statements": [f"INSERT INTO lake.etl.t_{t['name']} SELECT 1"]}
              for t in (tasks[1], moved, stale)}
    db = metadata["db"] = _Metadata([*tasks, moved, stale], moved=[moved["id"]])
    db.rows[stale["id"]]["definition"] = "INSERT INTO t_stale SELECT 2"  # changed since

    rows = {r["name"]: r["status"] for r in await om.write_bodies(snap, report, restore=False)}
    assert rows == {"publish": "rewritten", "moved": "moved", "stale": "changed_since_export"}
    assert db.rows[tasks[1]["id"]]["handler"] == "sql_script"
    assert db.updates == [tasks[1]["id"]]
    result, ok = om.report("rewrite-bodies", await om.write_bodies(snap, report, restore=False), [])
    assert not ok and result["counts"]["already_rewritten"] == 1  # stale is not a pass

    restored = {r["name"]: r["status"]
                for r in await om.write_bodies(snap, report, restore=True)}
    assert restored["publish"] == "restored"
    assert db.rows[tasks[1]["id"]] == {
        "id": tasks[1]["id"], "definition": "INSERT INTO `t_publish` SELECT 1",
        "handler": "sql", "handler_config": None}
    assert "INSERT" not in str(result)


@starrocks_path
def test_a_kept_task_selects_its_gateway_scope_only_on_lakespace(monkeypatch):
    from types import SimpleNamespace

    from app.modules.task_orchestration.worker import task_scope
    from app.sql_frontend import engine as engine_package

    task = {"database_name": "sales_sr", "schema_name": "default",
            "handler_config": '{"statements": ["SELECT 1"], '
                              '"gateway_scope": {"database": "lake", "schema": "etl"}}'}
    monkeypatch.setattr(engine_package, "current_engine",
                        lambda: SimpleNamespace(signs_in_by_identity=True))
    assert task_scope(task) == ("lake", "etl")
    monkeypatch.setattr(engine_package, "current_engine",
                        lambda: SimpleNamespace(signs_in_by_identity=False))
    assert task_scope(task) == ("sales_sr", "default")
    assert task_scope({"database_name": "a", "schema_name": "b"}) == ("a", "b")
