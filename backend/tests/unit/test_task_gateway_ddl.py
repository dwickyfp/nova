"""App-owned tasks from the LakeSpace engine's analysis (W5 R11).

A Python task, a task after an app task, and ALTER, DROP or EXECUTE TASK of
one are applied through the app scheduler from the gateway's ``task`` and
``task_alter`` details; the app's SQL grammar is never consulted.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.modules.task_orchestration import gateway_ddl
from app.modules.task_orchestration.ddl import TaskDDLError
from app.modules.task_orchestration.lowering import TaskLoweringError
from app.sql_frontend.engine.analysis import TaskAlteration, TaskDefinition

USER = {"username": "alice", "active_role": "etl", "assigned_roles": ["etl"],
        "session_id": "s1", "security_context_version": 1}


@pytest.fixture(autouse=True)
def no_app_grammar(monkeypatch):
    def refuse(*args, **kwargs):
        raise AssertionError("the app grammar is not used for gateway task statements")

    # The app has no grammar (W5 R11); nothing local may parse a task again.
    monkeypatch.setattr("app.modules.task_orchestration.ddl.parse_create_task", refuse,
                        raising=False)


def _definition(**changes) -> TaskDefinition:
    values = dict(name="score", language="python", body=("print(1)",), after=(), when=None,
                  properties={"LANGUAGE": "PYTHON"})
    values.update(changes)
    return TaskDefinition(**values)


def _lower(definition: TaskDefinition):
    return gateway_ddl.lower_definition(
        definition, database="etl", schema="public", timezone="UTC",
    )


def test_a_python_task_lowers_to_the_python_handler() -> None:
    task = _lower(_definition(properties={
        "LANGUAGE": "PYTHON", "RUNTIME_VERSION": "3.11", "PACKAGES": ["pandas==2.2.3"],
        "SCHEDULE": {"cron": "0 2 * * *", "timezone": "Asia/Jakarta"}, "OVERLAP": "QUEUE",
    }))
    assert (task.name, task.database_name, task.schema_name) == ("score", "etl", "public")
    assert task.handler == "python" and task.body == "print(1)"
    assert task.packages == ("pandas==2.2.3",) and task.runtime_version == "3.11"
    assert (task.schedule_kind, task.schedule_expr, task.timezone) == (
        "cron", "0 2 * * *", "Asia/Jakarta",
    )
    assert task.overlap_policy == "queue"


def test_a_sql_task_after_an_app_task_and_a_script() -> None:
    child = _lower(_definition(
        name='etl.public."Load"', language="sql", body=("INSERT INTO a SELECT 1",),
        after=("etl.public.score",), properties={},
    ))
    assert child.name == "Load" and child.after == ("score",) and child.handler == "sql"
    script = _lower(_definition(
        language="sql", body=("DELETE FROM a", "INSERT INTO a SELECT 1"), properties={
            "SCHEDULE": {"every": "5 MINUTES"},
        },
    ))
    assert script.handler == "sql_script" and len(script.statements) == 2
    assert (script.schedule_kind, script.schedule_expr) == ("interval", "5 MINUTES")


def test_when_binds_and_before_or() -> None:
    # Gateway streams, named as the gateway resolves them: one part in the
    # session's schema, two parts schema.stream, three database.schema.stream.
    task = _lower(_definition(when={
        "streams": ["s1", "raw.s2", "db2.raw.s3"], "connectives": ["or", "and"],
    }))
    assert task.when_tree == {"op": "or", "args": [
        {"op": "has_data", "stream": "etl.public.s1"},
        {"op": "and", "args": [
            {"op": "has_data", "stream": "etl.raw.s2"},
            {"op": "has_data", "stream": "db2.raw.s3"},
        ]},
    ]}
    assert task.stream_names == ("etl.public.s1", "etl.raw.s2", "db2.raw.s3")
    assert task.schedule_kind == "stream"


@pytest.mark.parametrize(("changes", "message"), [
    ({"properties": {"LANGUAGE": "PYTHON", "RETRIES": "3"}}, "RETRIES"),
    ({"after": ("other.score",)}, "another schema"),
    ({"after": ("a", "a")}, "more than once"),
    ({"name": "score", "after": ("score",)}, "itself"),
    ({"language": "sql", "body": ("SELECT 1",), "properties": {"PACKAGES": ["x"]}},
     "need LANGUAGE"),
    ({"properties": {"SCHEDULE": {"cron": "not cron"}}}, None),
    ({"body": ("def (",)}, "syntax error"),
    ({"when": {"streams": ["a.b.c.d"], "connectives": []}}, "not a task name"),
])
def test_what_the_app_scheduler_cannot_hold_is_refused(changes, message) -> None:
    with pytest.raises(TaskDDLError, match=message):
        _lower(_definition(**changes))


class _Repository:
    def __init__(self, tasks=None, edges=()):
        self.tasks = tasks or {}
        self.edges = list(edges)
        self.updates: list[tuple[str, dict]] = []

    async def find_task(self, name, database, schema):
        return self.tasks.get((database, schema, name))

    async def get_engine_timezone(self):
        return "UTC"

    async def list_all_edges(self):
        return self.edges

    async def update_task(self, task_id, data):
        self.updates.append((task_id, data))
        return data


@pytest.fixture
def repository(monkeypatch):
    held = _Repository({("etl", "public", "score"): {
        "id": "t1", "name": "score", "owner_role": "etl", "database_name": "etl",
        "schema_name": "public",
    }})
    monkeypatch.setattr(
        "app.modules.task_orchestration.repository.task_orchestration_repository", held,
    )
    return held


def _item(**changes):
    values = dict(task=None, task_alter=None, kind="", target=None)
    values.update(changes)
    return SimpleNamespace(**values)


async def _apply(item):
    return await gateway_ddl.apply_task_statement(
        item, user=USER, session_id="s1", database="etl", schema="public",
    )


async def test_create_persists_the_lowered_task_as_the_caller(monkeypatch, repository) -> None:
    saved = []

    async def persist(task, *, created_by, owner_role, bind_streams):
        saved.append((task.qualified_name, created_by, owner_role))

    monkeypatch.setattr("app.modules.task_orchestration.lowering.persist_lowered_task", persist)
    summary = await _apply(_item(task=_definition(name="nightly")))
    assert saved == [("etl.public.nightly", "alice", "etl")]
    assert "saved" in summary
    assert "already exists" in await _apply(_item(task=_definition(if_not_exists=True)))
    with pytest.raises(TaskLoweringError, match="drop the task first"):
        await _apply(_item(task=_definition(or_replace=True)))


async def test_alter_resumes_suspends_and_sets_schedule_and_overlap(
    monkeypatch, repository,
) -> None:
    changed = []

    async def lifecycle(name, database, schema, action, user):
        changed.append((name, database, schema, action, user["active_role"]))
        return {"lifecycle_state": "STARTED" if action == "resume" else "SUSPENDED"}

    monkeypatch.setattr("app.modules.task_orchestration.lowering.set_task_lifecycle", lifecycle)
    assert await _apply(_item(task_alter=TaskAlteration("resume", "score", {}))) == (
        "Task etl.public.score is started"
    )
    await _apply(_item(task_alter=TaskAlteration("suspend", "etl.public.score", {})))
    assert [c[3] for c in changed] == ["resume", "suspend"]

    await _apply(_item(task_alter=TaskAlteration("set", "score", {
        "OVERLAP": "ALLOW", "SCHEDULE": {"every": "10 MINUTES"},
    })))
    assert repository.updates == [("t1", {
        "overlap_policy": "allow", "schedule_kind": "interval", "schedule_expr": "10 MINUTES",
    })]
    for alteration, message in [
        (TaskAlteration("set", "score", {"RETRIES": "2"}), "SCHEDULE and OVERLAP"),
        (TaskAlteration("add_after", "score", {}, after=("x",)), "drop and create"),
        (TaskAlteration("resume", "score", {}, resume_after="2026-12-01T00:00:00Z"),
         "RESUME AFTER"),
        (TaskAlteration("set", "missing", {"OVERLAP": "SKIP"}), "does not exist"),
    ]:
        with pytest.raises(TaskLoweringError, match=message):
            await _apply(_item(task_alter=alteration))


async def test_alter_if_exists_of_a_task_the_role_cannot_see_changes_nothing(
    monkeypatch, repository,
) -> None:
    async def lifecycle(name, database, schema, action, user):
        return None  # not found, or another role's

    monkeypatch.setattr("app.modules.task_orchestration.lowering.set_task_lifecycle", lifecycle)
    for alteration in (
        TaskAlteration("resume", "gone", {}, if_exists=True),
        TaskAlteration("set", "missing", {"OVERLAP": "SKIP"}, if_exists=True),
    ):
        assert await _apply(_item(task_alter=alteration)) == (
            f"Task etl.public.{alteration.name} does not exist; nothing changed"
        )
    assert repository.updates == []
    with pytest.raises(TaskLoweringError, match="does not exist"):
        await _apply(_item(task_alter=TaskAlteration("resume", "gone", {})))


async def test_a_child_task_is_not_scheduled_alone(repository) -> None:
    repository.edges = [{"child_task": "score", "parent_task": "load",
                         "graph_id": "etl.public.load"}]
    with pytest.raises(TaskLoweringError, match="graph's root"):
        await _apply(_item(task_alter=TaskAlteration("set", "score", {
            "SCHEDULE": {"every": "1 HOUR"},
        })))


async def test_drop_and_execute_use_the_resolved_target(monkeypatch, repository) -> None:
    dropped, queued = [], []

    async def drop(name, database, schema, user):
        dropped.append((database, schema, name))
        return {"id": "t1"}

    async def resolve(name, database, schema, user):
        return f"{database}.{schema}.{name}"

    async def enqueue(graph_id, user):
        queued.append((graph_id, user["username"]))
        return {"id": "run-1"}

    class _Sessions:
        async def get(self, session_id):
            return {"username": "alice"} if session_id == "s1" else None

    monkeypatch.setattr("app.modules.task_orchestration.lowering.drop_lakespace_task", drop)
    monkeypatch.setattr(
        "app.modules.task_orchestration.router.resolve_execute_target", resolve,
    )
    monkeypatch.setattr("app.modules.task_orchestration.router.enqueue_manual_run", enqueue)
    monkeypatch.setattr("app.core.redis.session_store", _Sessions())
    target = SimpleNamespace(name=("etl", "public", "Score"))
    await _apply(_item(kind="drop task", target=target))
    assert dropped == [("etl", "public", "Score")]
    summary = await _apply(_item(kind="execute task", target=target))
    assert queued == [("etl.public.Score", "alice")] and "run-1" in summary
