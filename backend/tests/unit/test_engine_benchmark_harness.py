"""Engine benchmark harness: oracle, runner, report and manifest (C1 S3), offline."""

from __future__ import annotations

import asyncio
import json
from datetime import date, datetime
from decimal import Decimal

import pytest

from tests.benchmark.engine import report, run_baseline
from tests.benchmark.engine.cases import CASES, Case
from tests.benchmark.engine.corpus import WORKLOAD_CLASSES, classify, redact
from tests.benchmark.engine.oracle import canonical, canonical_value, compare
from tests.benchmark.engine.runner import (
    Execution,
    HttpExecutor,
    RunConfig,
    Runner,
    items,
    record_dicts,
    schedule,
)

# ---------------------------------------------------------------- oracle


def test_canonical_values_are_typed_and_lossless() -> None:
    assert canonical_value(1) != canonical_value("1") != canonical_value(1.0)
    assert canonical_value(Decimal("1.10")) == ["decimal", "1.10"]
    assert canonical_value(Decimal("1.10")) != canonical_value(Decimal("1.1"))
    assert canonical_value(0.1) == ["float", "0.1"]
    assert canonical_value(float("nan")) == ["float", "NaN"]
    assert canonical_value(None) == ["null"]
    assert canonical_value(True) == ["bool", True]
    assert canonical_value(date(2026, 3, 29)) == ["date", "2026-03-29"]
    assert canonical_value(datetime(2026, 3, 29, 2, 30)) == ["datetime", "2026-03-29T02:30:00"]
    with pytest.raises(TypeError):
        canonical_value(object())


def test_unordered_results_compare_as_multisets() -> None:
    left = canonical(["a"], [[1], [2], [2]], ordered=False)
    right = canonical(["a"], [[2], [1], [2]], ordered=False)
    assert left.sha256 == right.sha256
    assert compare(left, right).equal
    fewer = canonical(["a"], [[2], [1]], ordered=False)
    outcome = compare(left, fewer)
    assert not outcome.equal and outcome.missing_rows == 1 and outcome.extra_rows == 0


def test_ordered_results_detect_order_schema_and_value_changes() -> None:
    reference = canonical(["a"], [[1], [2]], ordered=True)
    assert compare(reference, canonical(["a"], [[2], [1]], ordered=True)).order_mismatch
    assert compare(reference, canonical(["b"], [[1], [2]], ordered=True)).schema_mismatch
    changed = compare(reference, canonical(["a"], [[1], [3]], ordered=True))
    assert changed.missing_rows == 1 and changed.extra_rows == 1
    assert reference.sha256 != canonical(["a"], [[1], [2]], ordered=False).sha256


# ---------------------------------------------------------------- cases


def test_every_case_renders_each_variant_and_matches_its_class() -> None:
    for case in CASES:
        assert case.workload_class in WORKLOAD_CLASSES
        for variant in range(len(case.variants)):
            sql = case.sql(variant, "LAB")
            assert "{" not in sql
            assert classify(redact(sql)) == case.workload_class, case.case_id
    assert len({case.case_id for case in CASES}) == len(CASES)


def test_every_spec_bi_class_has_a_case() -> None:
    classes = {case.workload_class for case in CASES}
    assert {"kpi", "top_k", "time_intelligence", "crossfilter", "drill"} <= classes


def test_case_rejects_unknown_class_and_empty_variants() -> None:
    with pytest.raises(ValueError):
        Case("x", "unknown", "SELECT 1", ({},), ordered=True)
    with pytest.raises(ValueError):
        Case("x", "kpi", "SELECT 1", (), ordered=True)


def test_schedule_is_seeded_interleaved_and_covers_every_item() -> None:
    all_items = items(CASES)
    first = schedule(all_items, 1, len(all_items) * 3)
    assert first == schedule(all_items, 1, len(all_items) * 3)
    assert first != schedule(all_items, 2, len(all_items) * 3)
    assert {item.key for item in first[: len(all_items)]} == {item.key for item in all_items}


# ---------------------------------------------------------------- runner


class FakeClock:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now

    async def sleep(self, seconds: float) -> None:
        self.now += seconds
        await asyncio.sleep(0)


class FakeExecutor:
    """Answers deterministically; can be told to fail or drift for one case."""

    def __init__(self, clock: FakeClock, *, drift_after: int | None = None,
                 fail_case: str | None = None, step: float = 0.010) -> None:
        self.clock = clock
        self.calls = 0
        self.drift_after = drift_after
        self.fail_case = fail_case
        self.step = step

    async def run(self, sql: str) -> Execution:
        self.calls += 1
        self.clock.now += self.step
        await asyncio.sleep(0)
        if self.fail_case and self.fail_case in sql:
            return Execution(False, error_code="E1")
        value = len(sql)
        if self.drift_after is not None and self.calls > self.drift_after:
            value += 1
        return Execution(True, columns=("v",), rows=((value,),), engine_ms=1.0)


SMALL = (
    Case("t.kpi", "kpi", "SELECT COUNT(*) FROM `{db}`.t WHERE a > {n}",
         ({"n": "1"}, {"n": "2"}), ordered=True),
    Case("t.drill", "drill", "SELECT a FROM `{db}`.t WHERE b = {n} ORDER BY a LIMIT 5",
         ({"n": "3"},), ordered=True),
)


def _runner(executor: FakeExecutor, clock: FakeClock, **config: object) -> Runner:
    settings = {"database": "LAB", "concurrency": (1, 4), "duration_seconds": 0.5,
                "warmup": 1, **config}
    return Runner(executor, SMALL, RunConfig(**settings),  # type: ignore[arg-type]
                  clock=clock, sleep=clock.sleep)


def test_full_run_records_reference_and_closed_loop_samples() -> None:
    clock = FakeClock()
    runner = _runner(FakeExecutor(clock), clock)
    state = asyncio.run(runner.run())
    serial = [r for r in state.records if r.load_mode == "serial"]
    assert len(serial) == 3 and all(r.cache_mode == "COLD_BEST_EFFORT" for r in serial)
    closed = [r for r in state.records if r.load_mode == "closed"]
    assert {r.concurrency for r in closed} == {1, 4}
    assert all(r.correctness_status == "MATCH" for r in state.records)
    assert all(r.query_total_ms is not None and r.query_total_ms > 0 for r in closed)


def test_a_drifting_result_is_a_mismatch_not_a_sample() -> None:
    clock = FakeClock()
    runner = _runner(FakeExecutor(clock, drift_after=3), clock, warmup=0)
    state = asyncio.run(runner.run())
    statuses = {r.correctness_status for r in state.records if r.load_mode == "closed"}
    assert statuses == {"MISMATCH"}
    rows = report.aggregate(record_dicts(state.records))
    assert {row["status"] for row in rows if row["load_mode"] == "closed"} == {
        "FAILED_CORRECTNESS"
    }


def test_errors_are_recorded_and_excluded_from_latency() -> None:
    clock = FakeClock()
    runner = _runner(FakeExecutor(clock, fail_case="ORDER BY"), clock, concurrency=(1,))
    state = asyncio.run(runner.run())
    drill = [r for r in state.records if r.case_id == "t.drill"]
    assert drill and all(r.correctness_status == "ERROR" and r.error_code == "E1"
                         for r in drill)
    group = next(row for row in report.aggregate(record_dicts(state.records))
                 if row["query_class"] == "drill" and row["load_mode"] == "closed")
    assert group["successes"] == 0 and group["p50_ms"] is None
    assert group["errors"] == group["requests"]


def test_open_loop_measures_from_release_time_and_bounds_in_flight() -> None:
    clock = FakeClock()
    executor = FakeExecutor(clock, step=0.5)
    runner = _runner(executor, clock, concurrency=(), open_loop_rates=(10.0,),
                     open_loop_seconds=1.0, warmup=0, max_in_flight=2)
    state = asyncio.run(runner.run())
    opened = [r for r in state.records if r.load_mode == "open"]
    assert len(opened) == 10
    assert any(not r.admitted and r.correctness_status == "NOT_ADMITTED" for r in opened)
    assert all(r.arrival_rate == 10.0 for r in opened)


def test_open_loop_rejects_a_non_positive_rate() -> None:
    clock = FakeClock()
    runner = _runner(FakeExecutor(clock), clock)
    with pytest.raises(ValueError):
        asyncio.run(runner.open_loop(0))


def test_a_transport_exception_is_a_failed_request() -> None:
    class Broken:
        async def run(self, sql: str) -> Execution:
            raise ConnectionError("down")

    clock = FakeClock()
    runner = Runner(Broken(), SMALL, RunConfig(database="LAB", concurrency=(), warmup=0),
                    clock=clock, sleep=clock.sleep)
    state = asyncio.run(runner.run())
    assert {r.error_code for r in state.records} == {"ConnectionError"}


# ---------------------------------------------------------------- report


def _record(ms: float | None, *, status: str = "MATCH", success: bool = True) -> dict:
    return {"load_mode": "closed", "concurrency": 8, "arrival_rate": None,
            "cache_mode": "WARM", "query_class": "kpi", "query_total_ms": ms,
            "engine_ms": None, "success": success, "admitted": True,
            "correctness_status": status}


def test_aggregate_uses_raw_samples_and_flags_small_p99() -> None:
    records = [_record(float(ms)) for ms in range(1, 101)]
    row = report.aggregate(records)[0]
    assert (row["p50_ms"], row["p95_ms"], row["p99_ms"]) == (50.0, 95.0, 99.0)
    assert row["p99_reliable"] and row["status"] == "OK"
    low, high = row["p95_ci_ms"]
    assert low <= 95.0 <= high
    small = report.aggregate(records[:10])[0]
    assert not small["p99_reliable"]


def test_bootstrap_interval_needs_two_samples_and_is_seeded() -> None:
    assert report.bootstrap_interval([1.0], 0.95) is None
    values = [float(v) for v in range(50)]
    assert report.bootstrap_interval(values, 0.95) == report.bootstrap_interval(values, 0.95)


def test_markdown_states_correctness_before_latency_and_signoff() -> None:
    rows = report.aggregate([_record(5.0), _record(None, status="MISMATCH")])
    text = report.markdown({"run_group_id": "g", "signoff": "not signed off"}, rows)
    assert text.index("## Correctness") < text.index("## Latency")
    assert "1 group(s) returned results that differ" in text
    assert "not signed off" in text


def test_throughput_counts_successes_per_second() -> None:
    records = [_record(1.0), _record(1.0), _record(None, success=False)]
    assert report.throughput(records, 2.0) == 1.0
    assert report.throughput(records, 0) == 0.0


# ---------------------------------------------------------------- manifest and HTTP


class ScriptedExecutor:
    def __init__(self, answers: dict[str, object]) -> None:
        self.answers = answers
        self.seen: list[str] = []

    async def run(self, sql: str) -> Execution:
        self.seen.append(sql)
        for prefix, value in self.answers.items():
            if sql.startswith(prefix):
                return Execution(True, columns=("v",), rows=((value,),))
        return Execution(True, columns=("count",), rows=((7,),))


def test_manifest_records_engine_dataset_and_controls() -> None:
    executor = ScriptedExecutor({"SHOW VARIABLES": "false",
                                 "SELECT current_version()": "4.1.4-nova"})
    environment = asyncio.run(run_baseline.manifest(
        executor, database="LAB", active_role="ANALYST", path="HTTP"))
    assert environment["engine"]["version"] == "4.1.4-nova"
    assert environment["dataset"]["row_counts"]["lineitem"] == 7
    assert environment["controls"]["result_cache"].startswith("disabled")
    assert environment["signoff"] == "not signed off"
    assert environment["dataset"]["query_fixture_sha256"] == run_baseline.fixture_sha256()


def test_manifest_refuses_when_the_query_cache_is_on() -> None:
    executor = ScriptedExecutor({"SHOW VARIABLES": "true"})
    with pytest.raises(run_baseline.BaselineRefused):
        asyncio.run(run_baseline.manifest(executor, database="LAB", active_role="R", path="H"))


def test_root_is_refused_before_sign_in(monkeypatch) -> None:
    monkeypatch.setenv("LAKESPACE_BENCH_USER", "root")
    monkeypatch.setenv("LAKESPACE_BENCH_PASSWORD", "unused")
    args = run_baseline._arguments(["--out", "x"])
    with pytest.raises(run_baseline.BaselineRefused):
        asyncio.run(run_baseline._session(args))


def test_arguments_parse_levels_and_rates() -> None:
    args = run_baseline._arguments(["--out", "x", "--concurrency", "1,8", "--open-loop-rates",
                                    "2.5,5"])
    assert args.concurrency == [1, 8] and args.open_loop_rates == [2.5, 5.0]
    assert args.principal == "steward"


class FakeResponse:
    def __init__(self, status: int, body: object) -> None:
        self.status_code = status
        self._body = body

    def json(self) -> object:
        return self._body


class FakeClient:
    def __init__(self, response: FakeResponse) -> None:
        self.response = response
        self.posted: list[dict] = []

    async def post(self, path: str, json: dict) -> FakeResponse:
        self.posted.append({"path": path, **json})
        return self.response


@pytest.mark.parametrize(
    ("status", "body", "expected"),
    [
        (500, None, "HTTP_500"),
        (200, [], "EMPTY_RESPONSE"),
        (200, [{"success": False, "error": "x", "error_code": "1064"}], "1064"),
        (200, [{"success": False, "error": "x"}], "QUERY_ERROR"),
    ],
)
def test_http_executor_maps_failures(status: int, body: object, expected: str) -> None:
    result = asyncio.run(HttpExecutor(FakeClient(FakeResponse(status, body))).run("SELECT 1"))
    assert not result.success and result.error_code == expected


def test_http_executor_reads_the_last_statement_result() -> None:
    client = FakeClient(FakeResponse(200, [
        {"success": True, "columns": ["a"], "rows": [[1], [2]], "engine_ms": 3.5,
         "truncated": False},
    ]))
    result = asyncio.run(HttpExecutor(client, max_rows=10).run("SELECT a FROM t"))
    assert result.success and result.rows == ((1,), (2,)) and result.engine_ms == 3.5
    assert client.posted == [{"path": "/query/execute", "sql": "SELECT a FROM t",
                              "max_rows": 10}]


def test_write_outputs_creates_every_artifact(tmp_path) -> None:
    clock = FakeClock()
    runner = _runner(FakeExecutor(clock), clock, concurrency=(1,))
    state = asyncio.run(runner.run())
    run_baseline.write_outputs(tmp_path, {"run_group_id": state.run_group_id},
                               record_dicts(state.records), 1.0)
    names = {path.name for path in tmp_path.iterdir()}
    assert names == {"environment.json", "raw_results.jsonl", "summary.json", "report.md"}
    summary = json.loads((tmp_path / "summary.json").read_text())
    assert summary["groups"] and summary["throughput_qps"] > 0


class _FakeSession:
    def __init__(self, result=None, error=None):
        self.result, self.error, self.calls = result, error, []

    async def execute(self, sql, **kwargs):
        self.calls.append((sql, kwargs))
        if self.error is not None:
            raise self.error
        return self.result


class _FakeEngine:
    def __init__(self, session):
        self.session, self.logins = session, []

    def connect_as_caller(self, username, password, *, database=None):
        from contextlib import asynccontextmanager

        @asynccontextmanager
        async def opened():
            self.logins.append((username, password))
            yield self.session

        return opened()


async def test_engine_port_executor_runs_as_the_caller_with_one_role():
    from app.modules.query.repository import QueryResult
    from tests.benchmark.engine.runner import EnginePortExecutor

    result = QueryResult(columns=["n"], rows=[[1]], truncated=False)
    result.engine_roundtrip_ms = 4.5
    session = _FakeSession(result)
    engine = _FakeEngine(session)
    executor = EnginePortExecutor(
        engine, username="steward", password="pw", role="analyst", database="NOVA_TPCH_LAB",
        max_rows=10,
    )
    execution = await executor.run("SELECT 1 AS n")
    assert execution.success and execution.columns == ("n",) and execution.rows == ((1,),)
    assert execution.engine_ms == 4.5
    assert engine.logins == [("steward", "pw")]
    assert session.calls == [("SELECT 1 AS n", {
        "role": "analyst", "database": "NOVA_TPCH_LAB", "max_rows": 10})]
    assert "pw" not in repr(executor)


async def test_engine_port_executor_records_refusals_as_outcomes():
    from app.core.exceptions import StarRocksError
    from app.modules.query.repository import QueryResult
    from tests.benchmark.engine.runner import EnginePortExecutor

    refused = EnginePortExecutor(
        _FakeEngine(_FakeSession(error=StarRocksError("denied", engine_code=1045))),
        username="u", password="p", role="r",
    )
    assert (await refused.run("SELECT 1")).error_code == "ENGINE_1045"
    failed = EnginePortExecutor(
        _FakeEngine(_FakeSession(QueryResult(error="bad", error_code="syntax_error"))),
        username="u", password="p", role="r",
    )
    assert (await failed.run("SELEC 1")) == runner_execution(False, "syntax_error")
    with pytest.raises(ValueError, match="one active role"):
        EnginePortExecutor(_FakeEngine(None), username="u", password="p", role="")


def runner_execution(success, code):
    from tests.benchmark.engine.runner import Execution

    return Execution(success, error_code=code)
