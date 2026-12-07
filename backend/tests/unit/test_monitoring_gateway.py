"""Monitoring on the LakeSpace gateway: SHOW QUERIES, CANCEL QUERY and its metrics.

Everything runs in the caller's own gateway session; the gateway decides what
the caller sees or stops. StarRocks stays the default and is unchanged.
"""

from __future__ import annotations

import shutil
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta

import pyarrow.flight as flight
import pytest

from app.core.exceptions import StarRocksError
from app.modules.access_control.security_context import SecurityContext
from app.modules.monitoring import gateway as monitoring_gateway
from app.modules.monitoring.service import monitoring_service
from app.modules.query.repository import QueryResult
from app.sql_frontend.engine.gateway import GatewayClient, GatewayFailure
from tests.unit.test_gateway_client import FakeGateway

ADMIN = SecurityContext(principal="alice", active_role="ACCOUNTADMIN", session_id="sid-1",
                        security_context_version=3)
QUERY_ID = "0b6f1d1e-8c1e-4d5c-9a51-6d3f0e2b7a10"

EXPOSITION = """\
# HELP lakespace_gateway_statements_total Statements run, by active role and outcome.
# TYPE lakespace_gateway_statements_total counter
lakespace_gateway_statements_total{role="analyst",outcome="ok"} 7
lakespace_gateway_statements_total{role="analyst",outcome="error"} 2
lakespace_gateway_statements_total{role="accountadmin",outcome="ok"} 1
lakespace_gateway_statement_errors_total{role="analyst",code="LAKESPACE_TIMEOUT"} 2
# TYPE lakespace_gateway_statement_seconds histogram
lakespace_gateway_statement_seconds_bucket{role="analyst",le="0.005"} 4
lakespace_gateway_statement_seconds_bucket{role="analyst",le="0.1"} 8
lakespace_gateway_statement_seconds_bucket{role="analyst",le="+Inf"} 9
lakespace_gateway_statement_seconds_sum{role="analyst"} 0.9
lakespace_gateway_statement_seconds_count{role="analyst"} 9
lakespace_gateway_statement_seconds_bucket{role="accountadmin",le="0.005"} 1
lakespace_gateway_statement_seconds_bucket{role="accountadmin",le="0.1"} 1
lakespace_gateway_statement_seconds_bucket{role="accountadmin",le="+Inf"} 1
lakespace_gateway_statement_seconds_sum{role="accountadmin"} 0.1
lakespace_gateway_statement_seconds_count{role="accountadmin"} 1
lakespace_gateway_statements_cancelled_total{reason="client"} 3
# TYPE lakespace_gateway_sessions_active gauge
lakespace_gateway_sessions_active 4
# TYPE lakespace_gateway_result_cache_hits_total counter
lakespace_gateway_result_cache_hits_total 5
lakespace_gateway_pool_running{pool="default"} 2
lakespace_gateway_pool_running{pool="etl"} 1
lakespace_gateway_pool_queued{pool="default"} 3
"""


RUN_COLUMNS = ["run_id", "name", "database_name", "schema_name", "kind", "trigger", "state",
               "run_as_user", "run_as_role", "requested_by", "scheduled_at", "started_at",
               "finished_at", "attempt", "failed_statement", "error_code", "reason"]


LOAD_COLUMNS = ["load_id", "table_name", "database_name", "schema_name", "stage_name",
                "user_name", "role_name", "pipe_name", "task_run_id", "state", "error_code",
                "files_loaded", "files_failed", "rows_loaded", "rows_rejected",
                "first_rejected_file", "first_rejected_row", "first_rejected_column",
                "first_rejected_reason", "started_at", "finished_at", "load_log"]


class Session:
    def __init__(self, engine: Engine) -> None:
        self.engine = engine

    async def execute(self, sql: str, *, role: str, **_: object) -> QueryResult:
        self.engine.statements.append((sql, role))
        if self.engine.refuse:
            raise StarRocksError("SQL error: refused (LAKESPACE_PERMISSION_DENIED)")
        result = QueryResult(executed_sql=sql)
        if sql.startswith("SHOW TASK RUNS"):
            result.columns = RUN_COLUMNS
            result.rows = self.engine.runs
            return result
        if sql.startswith("SHOW LOADS"):
            result.columns = LOAD_COLUMNS
            result.rows = self.engine.loads
            return result
        if sql == "SHOW TASKS IN ACCOUNT":
            result.columns = ["name", "database_name", "schema_name", "state", "schedule",
                              "definition", "created_at", "run_as_role", "next_run_at",
                              "last_run_state", "last_run_at"]
            result.rows = self.engine.tasks
            return result
        if sql == "SHOW QUERIES":
            result.columns = ["query_id", "user_name", "role_name", "pool", "kind", "state",
                              "error_code", "reason", "started_at", "finished_at",
                              "rows_scanned", "bytes_read", "estimated_rows",
                              "peak_memory_bytes", "cpu_time_ms"]
            result.rows = self.engine.records
        return result

    async def gateway_metrics(self) -> str:
        if self.engine.refuse:
            raise StarRocksError("SQL error: only accountadmin reads the gateway's metrics")
        return EXPOSITION


class Engine:
    name = "nova"

    def __init__(self) -> None:
        self.statements: list[tuple[str, str]] = []
        self.opened: list[tuple[str, str, SecurityContext | None]] = []
        self.records: list[list] = []
        self.runs: list[list] = []
        self.loads: list[list] = []
        self.tasks: list[list] = []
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


# ── running statements ────────────────────────────────────────────────


async def test_running_statements_come_from_the_callers_show_queries(engine) -> None:
    started = datetime.now(UTC) - timedelta(seconds=42)
    engine.records = [
        [QUERY_ID, "bob", "analyst", "default", "read", "running", None, None, started, None,
         2_100_000, 134_000_000, 4_900_000, 64_000_000],
        ["11111111-2222-3333-4444-555555555555", "bob", "analyst", "etl", "write",
         "succeeded", None, None, started, started, None, None, None, None],
        ["22222222-3333-4444-5555-666666666666", "carol", "analyst", "etl", "write",
         "running", None, None, started, None, None, None, None, None],
    ]
    rows = await monitoring_service.get_active_queries(actor=ADMIN)
    # The caller's own identity, never a password or an administrative login.
    assert engine.opened == [("alice", "", ADMIN)]
    assert engine.statements == [("SHOW QUERIES", "ACCOUNTADMIN")]
    assert len(rows) == 2
    row, without_rows = rows
    assert row["progress"] == {"rows_scanned": 2_100_000, "estimated_rows": 4_900_000,
                               "bytes_read": 134_000_000, "peak_memory_bytes": 64_000_000}
    assert without_rows["progress"] is None
    assert row["id"] == row["query_id"] == QUERY_ID
    assert (row["user"], row["role"], row["pool"], row["state"]) == (
        "bob", "analyst", "default", "running"
    )
    assert row["command"] == "Query" and 41 <= row["time"] <= 60
    assert row["info"] is None  # the gateway never keeps statement text


async def test_cancel_runs_cancel_query_in_the_callers_session(engine) -> None:
    assert await monitoring_service.kill_query(QUERY_ID, actor=ADMIN) is True
    assert engine.statements == [(f"CANCEL QUERY '{QUERY_ID}'", "ACCOUNTADMIN")]


@pytest.mark.parametrize("query_id", ["12", "x' OR '1'='1", "", QUERY_ID + "'"])
async def test_only_a_query_id_reaches_cancel_query(engine, query_id) -> None:
    assert await monitoring_service.kill_query(query_id, actor=ADMIN) is False
    assert engine.statements == [] and engine.opened == []


@pytest.mark.asyncio
async def test_ops_admin_termination_audits_the_active_actor_before_and_after(engine, monkeypatch):
    from app.modules.monitoring import service

    events = []
    actor = SecurityContext("dwicky", "OPS_ADMIN", session_id="ops", security_context_version=7)

    async def record(**event):
        events.append(event)
        if event["status"] == "STARTED":
            assert not engine.statements
        return "request-id"

    monkeypatch.setattr(service, "write_audit_log", record)
    assert await monitoring_service.kill_query(QUERY_ID, actor=actor)
    assert [e["status"] for e in events] == ["STARTED", "SUCCESS"]
    assert events[1]["query_id"] == "request-id"
    for event in events:
        identity = (event["user_name"], event["active_role"], event["session_id"])
        assert identity == ("dwicky", "OPS_ADMIN", "ops")
        assert event["security_context_version"] == 7
        assert (event["action"], event["object_name"]) == ("STOP_QUERY", QUERY_ID)




async def test_a_cancel_the_gateway_refuses_is_reported_as_failed(engine) -> None:
    engine.refuse = True
    assert await monitoring_service.kill_query(QUERY_ID, actor=ADMIN) is False


# ── metrics ───────────────────────────────────────────────────────────


def test_the_summary_totals_statements_latency_sessions_and_pools() -> None:
    summary = monitoring_gateway.summarize(EXPOSITION)
    assert summary["query_total"] == 10
    assert summary["query_success"] == 8
    assert summary["query_err"] == 2
    assert summary["query_cancelled"] == 3
    assert summary["connection_total"] == 4
    assert summary["result_cache_hits"] == 5
    assert summary["queries_running"] == 3 and summary["queries_queued"] == 3
    assert summary["query_latency_ms"] == 100.0  # 1.0 s over 10 statements
    # 9 of 10 within 100 ms; the 95th and 99th fall in the open bucket.
    assert "query_latency_95th_ms" not in summary


def test_quantiles_use_the_bucket_bounds() -> None:
    text = (
        'lakespace_gateway_statement_seconds_bucket{role="r",le="0.005"} 96\n'
        'lakespace_gateway_statement_seconds_bucket{role="r",le="0.1"} 99\n'
        'lakespace_gateway_statement_seconds_bucket{role="r",le="+Inf"} 100\n'
    )
    summary = monitoring_gateway.summarize(text)
    assert summary["query_latency_95th_ms"] == 5.0
    assert summary["query_latency_99th_ms"] == 100.0


def test_an_empty_or_malformed_exposition_gives_zero_totals() -> None:
    summary = monitoring_gateway.summarize("garbage line\nlakespace_gateway_sessions_active x\n")
    assert summary == {"query_total": 0, "query_success": 0, "query_err": 0,
                       "query_cancelled": 0}


async def test_metrics_are_read_in_the_callers_session(engine) -> None:
    summary = await monitoring_service.get_fe_metrics_summary(actor=ADMIN)
    assert summary["query_total"] == 10
    assert engine.opened == [("alice", "", ADMIN)]


async def test_a_caller_who_may_not_read_metrics_gets_none(engine) -> None:
    engine.refuse = True
    assert await monitoring_service.get_fe_metrics_summary(actor=ADMIN) == {}


# ── task runs ─────────────────────────────────────────────────────────


def _run(run_id: str, name: str, state: str, minute: int, **fields: object) -> list:
    at = datetime(2026, 12, 6, 9, minute, tzinfo=UTC)
    record = {"run_id": run_id, "name": name, "database_name": "sales",
              "schema_name": "public", "kind": "task", "trigger": "schedule",
              "state": state, "run_as_user": "bob", "run_as_role": "loader",
              "requested_by": None, "scheduled_at": at, "started_at": at,
              "finished_at": None, "attempt": 1, "failed_statement": None,
              "error_code": None, "reason": None, **fields}
    return [record[c] for c in RUN_COLUMNS]


async def test_task_runs_come_from_the_callers_show_task_runs(engine) -> None:
    engine.runs = [
        _run("r3", "nightly", "running", 3),
        _run("r2", "p", "failed", 2, kind="pipe", error_code="LAKESPACE_LOAD_FAILED",
             reason="file missing"),
        _run("r1", "nightly", "succeeded", 1),
    ]
    page = await monitoring_service.get_task_runs(actor=ADMIN, limit=2, offset=0)
    assert engine.opened == [("alice", "", ADMIN)]
    assert engine.statements == [("SHOW TASK RUNS IN ACCOUNT", "ACCOUNTADMIN")]
    assert page["total"] == 3
    first, second = page["items"]
    assert first["task_name"] == "sales.public.nightly"
    assert first["state"] == "RUNNING" and first["finish_time"] == ""
    assert first["create_time"] == "2026-12-06T09:03:00+00:00"
    assert second["error_message"] == "LAKESPACE_LOAD_FAILED: file missing"
    assert second["properties"]["kind"] == "pipe"
    assert second["properties"]["run_as_role"] == "loader"

    failed = await monitoring_service.get_task_runs(actor=ADMIN, limit=50, offset=0,
                                                    state="failed")
    assert [i["properties"]["run_id"] for i in failed["items"]] == ["r2"]


async def test_a_task_name_filter_is_a_plain_name_in_like(engine) -> None:
    engine.runs = [_run("r1", "nightly", "succeeded", 1), _run("r2", "nightly2", "succeeded", 2)]
    page = await monitoring_service.get_task_runs(actor=ADMIN, limit=50, offset=0,
                                                  task_name="sales.public.nightly")
    assert engine.statements[-1] == ("SHOW TASK RUNS LIKE 'nightly' IN ACCOUNT", "ACCOUNTADMIN")
    assert [i["properties"]["run_id"] for i in page["items"]] == ["r1"]


@pytest.mark.parametrize("task_name", ["x' OR '1'='1", "a%", "1abc", "a b"])
async def test_a_filter_that_is_not_a_task_name_never_reaches_sql(engine, task_name) -> None:
    page = await monitoring_service.get_task_runs(actor=ADMIN, limit=50, offset=0,
                                                  task_name=task_name)
    assert page == {"items": [], "total": 0}
    assert engine.statements == [] and engine.opened == []


async def test_tasks_come_from_the_callers_show_tasks(engine) -> None:
    at = datetime(2026, 12, 6, 9, 0, tzinfo=UTC)
    engine.tasks = [["nightly", "sales", "public", "started", "EVERY 1 HOURS",
                     "insert into t select 1", at, "loader", None, "succeeded", at]]
    (task,) = await monitoring_service.get_tasks(actor=ADMIN)
    assert engine.statements == [("SHOW TASKS IN ACCOUNT", "ACCOUNTADMIN")]
    assert task["task_name"] == "sales.public.nightly"
    assert task["database"] == "sales" and task["schedule"] == "EVERY 1 HOURS"
    assert task["properties"]["last_run_state"] == "succeeded"


async def test_a_refused_task_run_listing_is_an_error(engine) -> None:
    engine.refuse = True
    with pytest.raises(StarRocksError):
        await monitoring_service.get_task_runs(actor=ADMIN, limit=50, offset=0)


# ── loads ─────────────────────────────────────────────────────────────


def _load(load_id: str, state: str, minute: int, **fields: object) -> list:
    at = datetime(2026, 12, 6, 9, minute, tzinfo=UTC)
    record = {"load_id": load_id, "table_name": "orders", "database_name": "sales",
              "schema_name": "public", "stage_name": "sales.public.landing",
              "user_name": "bob", "role_name": "loader", "pipe_name": None,
              "task_run_id": None, "state": state, "error_code": None, "files_loaded": 1,
              "files_failed": 0, "rows_loaded": 9, "rows_rejected": 0,
              "first_rejected_file": None, "first_rejected_row": None,
              "first_rejected_column": None, "first_rejected_reason": None,
              "started_at": at, "finished_at": at + timedelta(seconds=2),
              "load_log": '[{"file":"daily/a.csv","status":"LOADED","rows_loaded":9,'
                          '"rows_rejected":0,"note":null}]', **fields}
    return [record[c] for c in LOAD_COLUMNS]


async def test_loads_come_from_the_callers_show_loads_with_rejected_rows(engine) -> None:
    engine.loads = [
        _load("l3", "partially_loaded", 3, pipe_name="p", task_run_id="run-1",
              rows_loaded=7, rows_rejected=2, first_rejected_file="daily/b.csv",
              first_rejected_row=4, first_rejected_column="qty",
              first_rejected_reason="does not cast to INT"),
        _load("l2", "load_failed", 2, rows_loaded=0, error_code="LAKESPACE_INVALID_CAST"),
        _load("l1", "loaded", 1),
    ]
    page = await monitoring_service.get_data_loads(actor=ADMIN, limit=2, offset=0)
    assert engine.opened == [("alice", "", ADMIN)]
    assert engine.statements == [("SHOW LOADS IN ACCOUNT", "ACCOUNTADMIN")]
    assert page["total"] == 3
    partial, failed = page["items"]
    assert (partial["label"], partial["state"], partial["load_type"]) == (
        "l3", "PARTIALLY_LOADED", "PIPE")
    assert (partial["sink_rows"], partial["scan_rows"], partial["rows_rejected"]) == (7, 9, 2)
    assert partial["first_rejected"] == {"file": "daily/b.csv", "row": 4, "column": "qty",
                                         "reason": "does not cast to INT"}
    assert partial["pipe_name"] == "p"
    assert partial["load_log"][0]["file"] == "daily/a.csv"
    assert (failed["state"], failed["error_msg"], failed["load_commit_time"]) == (
        "LOAD_FAILED", "LAKESPACE_INVALID_CAST", None)
    assert failed["first_rejected"] is None and failed["load_type"] == "COPY"

    only_failed = await monitoring_service.get_data_loads(
        actor=ADMIN, limit=50, offset=0, state="load_failed", db_name="sales", load_type="copy")
    assert engine.statements[-1] == ('SHOW LOADS IN DATABASE "sales"', "ACCOUNTADMIN")
    assert [i["label"] for i in only_failed["items"]] == ["l2"]

    console_failed = await monitoring_service.get_data_loads(
        actor=ADMIN, limit=50, offset=0, state="CANCELLED")
    assert [i["label"] for i in console_failed["items"]] == ["l2"]
    console_finished = await monitoring_service.get_data_loads(
        actor=ADMIN, limit=50, offset=0, state="FINISHED")
    assert "l2" not in [i["label"] for i in console_finished["items"]]
    assert "l3" in [i["label"] for i in console_finished["items"]]

    stats = await monitoring_service.get_load_stats(actor=ADMIN)
    assert stats == {"total": 3, "finished": 2, "cancelled": 1, "loading": 0, "other": 0}


@pytest.mark.parametrize("db_name", ['sales"; DROP', "a b", "1db"])
async def test_a_database_filter_that_is_not_a_name_never_reaches_sql(engine, db_name) -> None:
    page = await monitoring_service.get_data_loads(actor=ADMIN, limit=50, offset=0,
                                                   db_name=db_name)
    assert page == {"items": [], "total": 0}
    assert engine.statements == [] and engine.opened == []


def test_a_malformed_load_log_reads_as_empty() -> None:
    record = dict(zip(LOAD_COLUMNS, _load("l1", "loaded", 1, load_log="not json"), strict=True))
    assert monitoring_gateway._load_item(record)["load_log"] == []


# ── CPU time on the Cost page ─────────────────────────────────────────

def _cost_event(log_id: str, *engine_ids: str) -> dict:
    return {"log_id": log_id, "query_id": log_id, "event_time": "", "user_name": "bob",
            "database_name": "sales", "sql_text": "select 1", "duration_ms": 9,
            "rows_affected": 1, "status": "SUCCESS", "error_message": None,
            "engine_query_ids": list(engine_ids)}


@pytest.fixture
def cost_events(monkeypatch):
    from app.modules.monitoring import service as service_module

    events: list[dict] = []

    async def history(**kwargs) -> dict:
        return {"items": [dict(e) for e in events], "total": len(events)}

    monkeypatch.setattr(service_module.monitoring_repo, "get_query_cost_history", history)
    return events


async def test_cost_history_adds_the_cpu_time_the_caller_may_see(engine, cost_events) -> None:
    other = "11111111-2222-3333-4444-555555555555"
    hidden = "99999999-2222-3333-4444-555555555555"
    engine.records = [
        [QUERY_ID, "bob", "analyst", "default", "read", "succeeded", None, None, None, None,
         3, 10, 3, 64, 40],
        [other, "bob", "analyst", "default", "read", "succeeded", None, None, None, None,
         3, 10, 3, 64, 2],
        # A record written before CPU time was counted.
        ["22222222-3333-4444-5555-666666666666", "bob", "analyst", "default", "read",
         "succeeded", None, None, None, None, 1, 1, 1, 1, None],
    ]
    cost_events.extend([
        _cost_event("a", QUERY_ID.upper(), other),  # a script: both statements
        _cost_event("b", hidden),                    # not visible to the caller
        _cost_event("c"),                            # no engine statement
        _cost_event("d", "22222222-3333-4444-5555-666666666666"),
    ])
    result = await monitoring_service.get_query_cost_history(actor=ADMIN, limit=50, offset=0)
    assert engine.opened == [("alice", "", ADMIN)]
    assert engine.statements == [("SHOW QUERIES", "ACCOUNTADMIN")]
    assert [i["cpu_time_ms"] for i in result["items"]] == [42, None, None, None]
    assert all("engine_query_ids" not in i for i in result["items"])


async def test_cost_history_keeps_its_rows_when_the_gateway_refuses(engine, cost_events) -> None:
    engine.refuse = True
    cost_events.append(_cost_event("a", QUERY_ID))
    result = await monitoring_service.get_query_cost_history(actor=ADMIN, limit=50, offset=0)
    assert [i["cpu_time_ms"] for i in result["items"]] == [None]


async def test_cost_history_without_engine_statements_opens_no_session(
    engine, cost_events
) -> None:
    cost_events.append(_cost_event("a"))
    result = await monitoring_service.get_query_cost_history(actor=ADMIN, limit=50, offset=0)
    assert result["items"][0]["cpu_time_ms"] is None and engine.opened == []


# ── the default engine ────────────────────────────────────────────────


async def test_starrocks_keeps_its_process_list_kill_and_frontend_metrics(monkeypatch) -> None:
    from app.modules.monitoring import service as service_module
    from app.sql_frontend import engine as engine_package
    from app.sql_frontend.engine.starrocks import StarRocksEngine

    monkeypatch.setattr(engine_package, "current_engine", lambda: StarRocksEngine())
    calls: list[tuple] = []

    async def active(*, actor) -> list:
        assert actor == ADMIN
        calls.append(("active",))
        return []

    async def kill(connection_id: int, *, actor) -> bool:
        assert actor == ADMIN
        calls.append(("kill", connection_id))
        return True

    async def metrics() -> dict:
        calls.append(("fe",))
        return {}

    repo = service_module.monitoring_repo
    monkeypatch.setattr(repo, "get_active_queries", active)
    monkeypatch.setattr(repo, "kill_query", kill)
    monkeypatch.setattr(repo, "get_fe_metrics_summary", metrics)
    await monitoring_service.get_active_queries(actor=ADMIN)
    assert await monitoring_service.kill_query(17, actor=ADMIN) is True
    assert await monitoring_service.kill_query("17", actor=ADMIN) is True
    assert await monitoring_service.kill_query(QUERY_ID, actor=ADMIN) is False
    await monitoring_service.get_fe_metrics_summary(actor=ADMIN)
    assert calls == [("active",), ("kill", 17), ("kill", 17), ("fe",)]


# ── the gateway client ────────────────────────────────────────────────


@pytest.fixture
def server():
    fake = FakeGateway()  # runs from construction; see test_gateway_client.server
    try:
        yield fake
    finally:
        fake.shutdown()
        shutil.rmtree(fake._directory, ignore_errors=True)


def test_the_gateway_session_reads_the_metrics_action(server, monkeypatch) -> None:
    real = server.do_action

    def do_action(context, action):
        if action.type == "Metrics":
            return [flight.Result(EXPOSITION.encode())]
        return real(context, action)

    monkeypatch.setattr(server, "do_action", do_action)
    client = GatewayClient(server.uri, timeout_seconds=5)
    try:
        with client.open_session(server.accepted_assertion) as session:
            assert session.metrics() == EXPOSITION
    finally:
        client.close()


def test_a_refused_metrics_action_is_a_gateway_failure(server, monkeypatch) -> None:
    def do_action(context, action):
        raise flight.FlightUnauthorizedError("only accountadmin reads the gateway's metrics")

    client = GatewayClient(server.uri, timeout_seconds=5)
    try:
        with client.open_session(server.accepted_assertion) as session:
            monkeypatch.setattr(server, "do_action", do_action)
            with pytest.raises(GatewayFailure, match="only accountadmin"):
                session.metrics()
    finally:
        client.close()


# ── alerts ────────────────────────────────────────────────────────────


def _serving(monkeypatch, engine: Engine, serving: bool) -> None:
    from app.sql_frontend.engine import lakespace

    class Gateway(Engine, lakespace.LakeSpaceEngine):  # type: ignore[misc]
        def __init__(self) -> None:  # the fake's state, not a gateway client
            Engine.__init__(self)

        async def serving(self) -> bool:
            return serving

    fake = Gateway()
    fake.statements, fake.opened, fake.refuse = engine.statements, engine.opened, engine.refuse
    from app.sql_frontend import engine as engine_package

    monkeypatch.setattr(engine_package, "current_engine", lambda: fake)


@pytest.fixture(autouse=True)
def no_operational_rules(monkeypatch) -> None:
    """Operational alert rules live in metadata, which these tests leave out."""
    from app.modules.monitoring import operational_rules

    async def none(actor, *, deleted=False):
        return []

    monkeypatch.setattr(operational_rules, "list_rules", none)


async def test_alerts_on_the_gateway_are_its_own_rules_read_as_the_caller(
    engine, monkeypatch
) -> None:
    _serving(monkeypatch, engine, True)
    report = await monitoring_service.get_alerts(actor=ADMIN)
    by_id = {alert["id"]: alert for alert in report["alerts"]}
    # No StarRocks FE, BE, journal, heap or compaction rule on LakeSpace.
    assert list(by_id) == [
        "lakespace_gateway_unreachable",
        "lakespace_query_error_rate_high",
        "lakespace_query_latency_high",
    ]
    assert by_id["lakespace_gateway_unreachable"]["status"] == "ok"
    # 2 errors of 10 statements: above the 10% threshold.
    assert by_id["lakespace_query_error_rate_high"]["status"] == "firing"
    assert by_id["lakespace_query_error_rate_high"]["value"] == pytest.approx(0.2)
    # The 95th percentile falls in the +Inf bucket: unknown, never guessed.
    assert by_id["lakespace_query_latency_high"]["status"] == "unknown"
    assert report["summary"]["overall"] == "warning"
    assert engine.opened == [("alice", "", ADMIN)]  # metrics read as the caller


async def test_without_accountadmin_the_metric_rules_are_unknown_not_ok(
    engine, monkeypatch
) -> None:
    engine.refuse = True
    _serving(monkeypatch, engine, True)
    analyst = SecurityContext(principal="bob", active_role="analyst")
    report = await monitoring_service.get_alerts(actor=analyst)
    statuses = {alert["id"]: alert["status"] for alert in report["alerts"]}
    assert statuses == {
        "lakespace_gateway_unreachable": "ok",
        "lakespace_query_error_rate_high": "unknown",
        "lakespace_query_latency_high": "unknown",
    }
    assert report["summary"]["overall"] == "degraded"


async def test_a_gateway_that_is_not_serving_fires_and_opens_no_session(
    engine, monkeypatch
) -> None:
    _serving(monkeypatch, engine, False)
    report = await monitoring_service.get_alerts(actor=ADMIN)
    statuses = {alert["id"]: alert["status"] for alert in report["alerts"]}
    assert statuses["lakespace_gateway_unreachable"] == "firing"
    assert statuses["lakespace_query_error_rate_high"] == "unknown"
    assert report["summary"]["overall"] == "unavailable"
    assert engine.opened == []


# ── readiness ─────────────────────────────────────────────────────────


@pytest.fixture
def readiness(engine, monkeypatch):
    from app.modules.monitoring import repository as monitoring_repository
    from app.sql_frontend.engine import lakespace as lakespace_module

    async def starrocks(*_args, **_kwargs):  # pragma: no cover - must never be reached
        raise AssertionError("the StarRocks readiness audit on LakeSpace")

    state = {"serving": True}

    async def serving():
        return state["serving"]

    monkeypatch.setattr(lakespace_module, "LakeSpaceEngine", Engine)
    monkeypatch.setattr(engine, "serving", serving, raising=False)
    monkeypatch.setattr(monitoring_repository.monitoring_repo, "collect_audit_input", starrocks)
    return state


def _statuses(report: dict) -> dict[str, str]:
    return {f["name"]: f["status"] for f in report["findings"]}


async def test_readiness_on_lakespace_is_the_gateways_own_read_as_the_caller(
    engine, readiness,
) -> None:
    report = await monitoring_service.get_readiness(actor=ADMIN)
    statuses = _statuses(report)
    assert statuses["Gateway serving"] == "PASS"
    assert statuses["Gateway metrics"] == "PASS"
    assert statuses["Gateway replicas"] == "REVIEW"
    assert statuses["Off-host recovery"] == "REVIEW"
    # No StarRocks membership, root account or repository check is emitted.
    assert not {"Root password policy", "Backup repository"} & set(statuses)
    assert report["result"] == "PRODUCTION_ACCEPTANCE_PENDING"
    assert report["metadata"]["engine_reachable"] is True
    assert engine.opened == [("alice", "", ADMIN)]


async def test_unreadable_metrics_are_unproven_and_a_silent_gateway_blocks(
    engine, readiness,
) -> None:
    engine.refuse = True
    assert _statuses(await monitoring_service.get_readiness(actor=ADMIN))[
        "Gateway metrics"] == "REVIEW"
    readiness["serving"] = False
    engine.opened.clear()
    report = await monitoring_service.get_readiness(actor=ADMIN)
    assert _statuses(report)["Gateway serving"] == "BLOCKED"
    assert "Gateway metrics" not in _statuses(report)
    assert report["result"] == "PRODUCTION_ACCEPTANCE_BLOCKED"
    assert report["metadata"]["engine_reachable"] is False
    # A gateway that does not serve is not asked for a session.
    assert engine.opened == []
