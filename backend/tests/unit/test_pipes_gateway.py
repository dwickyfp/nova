"""Pipes on the LakeSpace engine: the gateway's pipes, controlled from the app.

Every request runs the gateway's pipe DDL or ``SHOW PIPES`` in the caller's own
gateway session under the active role. The app's StarRocks pipe runner never
starts on LakeSpace: the scheduler skips ``pipe.load`` tasks, the worker refuses
one, and the worksheet's StarRocks pipe statements are refused.
"""

from __future__ import annotations

import json
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest

from app.core.exceptions import StarRocksError
from app.modules.access_control.security_context import SecurityContext
from app.modules.pipes.gateway import GatewayPipeError
from app.modules.pipes.service import PipeError, PipeService
from app.modules.query.repository import QueryResult

CALLER = {
    "username": "alice",
    "encrypted_password": "never-used-on-the-gateway",
    "session_id": "sid-1",
    "role": "LOADER",
    "security_context_version": 4,
}
IDENTITY = SecurityContext(
    principal="alice", active_role="LOADER", session_id="sid-1", security_context_version=4
)
# The columns of SHOW PIPES: those of SHOW TASKS (lakespace-sql plan/tasks.rs).
SHOW_COLUMNS = [
    "name",
    "database_name",
    "schema_name",
    "state",
    "schedule",
    "condition",
    "overlap",
    "retries",
    "timeout_seconds",
    "owner_role",
    "run_as_user",
    "run_as_role",
    "definition",
    "comment",
    "created_at",
    "next_run_at",
    "last_run_state",
    "last_run_at",
    "after",
    "finalizer_of",
]
CREATED = datetime(2026, 12, 6, 8, 0, tzinfo=UTC)


def show_row(name: str, *, state: str = "started", schema: str = "public") -> list:
    return [
        name,
        "sales",
        schema,
        state,
        "1 MINUTE",
        None,
        "skip",
        0,
        None,
        "LOADER",
        "alice",
        "LOADER",
        "COPY INTO orders FROM @landing/orders/",
        None,
        CREATED,
        None,
        "succeeded",
        CREATED,
        None,
        None,
    ]


class Session:
    def __init__(self, engine: Engine) -> None:
        self.engine = engine

    async def execute(self, sql: str, *, role: str, **_: object) -> QueryResult:
        self.engine.statements.append((sql, role))
        if self.engine.refuse:
            raise StarRocksError(
                "SQL error: 'aws.s3.access_key'='AKIA1', 'aws.s3.secret_key'='s3cr3t' "
                "refused (LAKESPACE_PERMISSION_DENIED)"
            )
        result = QueryResult(executed_sql=sql)
        if sql.startswith("SHOW PIPES"):
            result.columns = SHOW_COLUMNS
            result.rows = self.engine.pipes
        elif sql.startswith("SHOW LOADS"):
            result.columns = LOAD_COLUMNS
            result.rows = self.engine.loads
        return result


class Engine:
    name = "nova"

    def __init__(self) -> None:
        self.statements: list[tuple[str, str]] = []
        self.opened: list[tuple[str, str, SecurityContext | None]] = []
        self.pipes: list[list] = []
        self.loads: list[list] = []
        self.refuse = False

    def connect_as_caller(self, username, password, *, database=None, identity=None):
        self.opened.append((username, password, identity))

        @asynccontextmanager
        async def session():
            yield Session(self)

        return session()


@pytest.fixture
def engine(monkeypatch) -> Engine:
    from app.sql_frontend import engine as engine_package

    fake = Engine()
    monkeypatch.setattr(engine_package, "current_engine", lambda: fake)
    return fake


def create_body(**extra) -> dict:
    return {
        "name": "orders_pipe",
        "database": "sales",
        "sql": "COPY INTO orders FROM @landing/orders/ FILE_FORMAT = (TYPE = CSV);",
        **extra,
    }


# ── the control surface ───────────────────────────────────────────────


async def test_create_runs_create_pipe_in_the_callers_session(engine) -> None:
    engine.pipes = [show_row("orders_pipe")]
    pipe = await PipeService().create_pipe(create_body(), **CALLER)
    # The caller's own identity and role; never the stored password.
    assert engine.opened == [("alice", "", IDENTITY), ("alice", "", IDENTITY)]
    assert engine.statements == [
        (
            'CREATE PIPE "sales"."public"."orders_pipe" AUTO_INGEST = TRUE AS '
            "COPY INTO orders FROM @landing/orders/ FILE_FORMAT = (TYPE = CSV)",
            "LOADER",
        ),
        ("""SHOW PIPES LIKE 'orders_pipe' IN SCHEMA "sales"."public\"""", "LOADER"),
    ]
    assert pipe["name"] == "orders_pipe" and pipe["schema_name"] == "public"
    assert pipe["state"] == "STARTED"
    assert pipe["sql"] == "COPY INTO orders FROM @landing/orders/"
    assert pipe["properties"]["OWNER_ROLE"] == "LOADER"
    assert pipe["properties"]["LAST_RUN_STATE"] == "succeeded"


async def test_create_names_the_schema_and_auto_ingest(engine) -> None:
    engine.pipes = [show_row("orders_pipe", schema="raw")]
    await PipeService().create_pipe(create_body(schema_name="raw", auto_ingest=False), **CALLER)
    assert engine.statements[0][0].startswith(
        'CREATE PIPE "sales"."raw"."orders_pipe" AUTO_INGEST = FALSE AS COPY INTO'
    )


async def test_the_api_creates_a_pipe_without_starrocks_defaults(engine) -> None:
    """The route passes only what the client sent: the StarRocks properties'
    defaults are not given, so the gateway's pipe is created."""
    from app.modules.pipes import router
    from app.modules.pipes.schemas import PipeCreate

    engine.pipes = [show_row("orders_pipe")]
    user = {
        "username": "alice",
        "encrypted_password": "never-used-on-the-gateway",
        "session_id": "sid-1",
        "active_role": "LOADER",
        "default_role": "LOADER",
        "roles": ["LOADER"],
        "assigned_roles": ["LOADER"],
        "security_context_version": 4,
    }
    created = await router.create_pipe(PipeCreate(**create_body()), user)
    assert created.name == "orders_pipe"
    assert engine.statements[0][0].startswith('CREATE PIPE "sales"."public"."orders_pipe"')
    with pytest.raises(GatewayPipeError, match="poll_interval are StarRocks pipe properties"):
        await router.create_pipe(PipeCreate(**create_body(poll_interval=30)), user)


@pytest.mark.parametrize(
    "field,value", [("poll_interval", 30), ("batch_size", "10MB"), ("batch_files", 5)]
)
async def test_starrocks_pipe_properties_are_refused(engine, field, value) -> None:
    with pytest.raises(GatewayPipeError, match="StarRocks pipe properties"):
        await PipeService().create_pipe(create_body(**{field: value}), **CALLER)
    assert engine.statements == []


@pytest.mark.parametrize(
    "sql",
    [
        "INSERT INTO orders SELECT * FROM FILES('path' = 's3://bucket/orders/')",
        "COPY INTO orders FROM @landing/; DROP TABLE orders",
    ],
)
async def test_only_one_copy_into_is_a_pipe_body(engine, sql) -> None:
    with pytest.raises(GatewayPipeError):
        await PipeService().create_pipe(create_body(sql=sql), **CALLER)
    assert engine.statements == []


async def test_a_semicolon_inside_a_string_stays_in_the_body(engine) -> None:
    engine.pipes = [show_row("orders_pipe")]
    sql = "COPY INTO orders FROM @landing/ FILE_FORMAT = (TYPE = CSV FIELD_DELIMITER = ';')"
    await PipeService().create_pipe(create_body(sql=sql), **CALLER)
    assert engine.statements[0][0].endswith(f"AS {sql}")


async def test_a_pipe_is_named_with_its_database(engine) -> None:
    with pytest.raises(GatewayPipeError, match="database"):
        await PipeService().drop_pipe("orders_pipe", **CALLER)
    assert engine.statements == []


@pytest.mark.parametrize("name", ['p"; DROP TABLE x; --', "p q", ""])
async def test_invalid_names_never_reach_the_gateway(engine, name) -> None:
    with pytest.raises(Exception):  # noqa: B017 - the identifier check's own error
        await PipeService().suspend_pipe(name, database="sales", **CALLER)
    assert engine.statements == []


async def test_list_scopes_follow_the_request(engine) -> None:
    engine.pipes = [show_row("a"), show_row("b")]
    service = PipeService()
    assert [p["name"] for p in await service.list_pipes(**CALLER)] == ["a", "b"]
    await service.list_pipes(database="sales", **CALLER)
    await service.list_pipes(database="sales", schema="raw", **CALLER)
    assert [sql for sql, _ in engine.statements] == [
        "SHOW PIPES IN ACCOUNT",
        'SHOW PIPES IN DATABASE "sales"',
        'SHOW PIPES IN SCHEMA "sales"."raw"',
    ]


async def test_get_keeps_only_the_exact_name(engine) -> None:
    # LIKE treats `_` as any character: orders_pipe also matches ordersXpipe.
    engine.pipes = [show_row("ordersXpipe")]
    assert await PipeService().get_pipe("orders_pipe", database="sales", **CALLER) is None
    engine.pipes = [show_row("ordersXpipe"), show_row("orders_pipe")]
    pipe = await PipeService().get_pipe("orders_pipe", database="sales", **CALLER)
    assert pipe is not None and pipe["name"] == "orders_pipe"


async def test_suspend_resume_and_drop_run_the_gateway_ddl(engine) -> None:
    service = PipeService()
    suspended = await service.suspend_pipe("orders_pipe", database="sales", **CALLER)
    resumed = await service.resume_pipe("orders_pipe", database="sales", schema="raw", **CALLER)
    dropped = await service.drop_pipe("orders_pipe", database="sales", **CALLER)
    assert [sql for sql, _ in engine.statements] == [
        'ALTER PIPE "sales"."public"."orders_pipe" SUSPEND',
        'ALTER PIPE "sales"."raw"."orders_pipe" RESUME',
        'DROP PIPE "sales"."public"."orders_pipe"',
    ]
    assert suspended["message"] == "Pipe 'orders_pipe' suspended"
    assert resumed["message"] == "Pipe 'orders_pipe' resumed"
    assert dropped["success"] is True


async def test_a_gateway_refusal_is_redacted(engine) -> None:
    engine.refuse = True
    with pytest.raises(GatewayPipeError) as raised:
        await PipeService().drop_pipe("orders_pipe", database="sales", **CALLER)
    assert "s3cr3t" not in str(raised.value) and "AKIA1" not in str(raised.value)
    assert "LAKESPACE_PERMISSION_DENIED" in str(raised.value)


# The columns of SHOW LOADS (lakespace-sql plan/loads.rs) the file history reads.
LOAD_COLUMNS = ["load_id", "pipe_schema", "pipe_name", "finished_at", "load_log"]
FINISHED = datetime(2026, 12, 6, 9, 0, tzinfo=UTC)
SHOW_ORDERS_PIPE = ("SHOW PIPES LIKE 'orders_pipe' IN SCHEMA \"sales\".\"public\"", "LOADER")


def load_row(load_id: str, pipe: str | None, files: list[dict], schema: str = "public") -> list:
    return [load_id, schema if pipe else None, pipe, FINISHED, json.dumps(files)]


def logged(file: str, status: str, note: str | None = None) -> dict:
    return {"file": file, "status": status, "rows_loaded": 1, "rows_rejected": 0, "note": note}


async def test_per_file_history_comes_from_the_pipes_loads(engine) -> None:
    engine.pipes = [show_row("orders_pipe")]
    engine.loads = [
        load_row("l2", "orders_pipe", [
            logged("daily/b.csv", "PARTIALLY_LOADED"),
            logged("daily/c.csv", "LOAD_FAILED", "LAKESPACE_INVALID_FILE"),
        ]),
        # Another schema's pipe of the same name, and alice's own COPY.
        load_row("l3", "orders_pipe", [logged("x.csv", "LOADED")], schema="raw"),
        load_row("l4", None, [logged("y.csv", "LOADED")]),
        load_row("l1", "orders_pipe", [logged("daily/a.csv", "LOADED")]),
    ]
    files = await PipeService().list_pipe_files("orders_pipe", database="sales", **CALLER)
    assert engine.opened == [("alice", "", IDENTITY)] * 2
    assert engine.statements == [SHOW_ORDERS_PIPE, ('SHOW LOADS IN DATABASE "sales"', "LOADER")]
    assert [(f["file_name"], f["state"], f["error_message"]) for f in files] == [
        ("daily/b.csv", "PARTIALLY_LOADED", None),
        ("daily/c.csv", "LOAD_FAILED", "LAKESPACE_INVALID_FILE"),
        ("daily/a.csv", "LOADED", None),
    ]
    assert files[0]["loaded_at"] == str(FINISHED) and files[0]["file_size"] is None


async def test_per_file_history_of_a_pipe_the_role_cannot_see_is_empty(engine) -> None:
    engine.loads = [load_row("l1", "orders_pipe", [logged("a.csv", "LOADED")])]
    files = await PipeService().list_pipe_files("orders_pipe", database="sales", **CALLER)
    assert files == []
    assert engine.statements == [SHOW_ORDERS_PIPE]


async def test_per_file_history_needs_the_pipes_database(engine) -> None:
    with pytest.raises(GatewayPipeError, match="named with its database"):
        await PipeService().list_pipe_files("orders_pipe", **CALLER)
    assert engine.statements == []


async def test_starrocks_pipes_have_no_schema() -> None:
    with pytest.raises(PipeError, match="no schema"):
        await PipeService().drop_pipe("orders_pipe", database="sales", schema="raw", **CALLER)


# ── the app's StarRocks pipe runner never starts on LakeSpace ─────────


def test_the_scheduler_skips_pipe_loads_on_the_gateway(engine) -> None:
    from app.modules.task_orchestration.scheduler import _scheduled_here

    tasks = [
        {"name": "nightly", "handler": "sql"},
        {"name": "p", "handler": "pipe.load"},
        {"name": "legacy"},
    ]
    assert [t["name"] for t in _scheduled_here(tasks)] == ["nightly", "legacy"]


def test_the_scheduler_keeps_pipe_loads_on_starrocks() -> None:
    from app.modules.task_orchestration.scheduler import _scheduled_here

    tasks = [{"name": "p", "handler": "pipe.load"}]
    assert _scheduled_here(tasks) == tasks


async def test_the_worker_refuses_a_pipe_load_on_the_gateway(engine, monkeypatch) -> None:
    from app.modules.pipes import runner
    from app.modules.task_orchestration.dag import NodeState
    from app.modules.task_orchestration.worker import GraphRunWorker

    async def never(*_args, **_kwargs):
        raise AssertionError("the StarRocks pipe runner must not run on LakeSpace")

    monkeypatch.setattr(runner, "run_pipe_task", never)
    finalized: list[tuple] = []
    worker = object.__new__(GraphRunWorker)

    async def finalize(job, task, run_id, lease, owner, state, **kwargs):
        finalized.append((state, kwargs))

    worker._finalize = finalize  # type: ignore[method-assign]
    job = SimpleNamespace(execution_role="LOADER")
    await worker._execute_pipe(job, {"handler": "pipe.load"}, "run-1", 1, "alice")
    [(state, details)] = finalized
    assert state == NodeState.FAILED
    assert "CREATE PIPE ... AS COPY INTO" in details["error"]


async def test_worksheet_pipe_statements_are_refused_on_the_gateway(engine) -> None:
    from app.sql_frontend.errors import CapabilityUnsupportedError
    from app.sql_frontend.execution.adapters import FeatureAdapters

    adapters = object.__new__(FeatureAdapters)
    with pytest.raises(CapabilityUnsupportedError, match="gateway"):
        await adapters.pipe_statement(SimpleNamespace(), SimpleNamespace())
