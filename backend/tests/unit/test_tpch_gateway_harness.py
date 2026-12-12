"""The TPC-H gateway harness's comparator and exit gate (W5 R14).

A run passes only with every table loaded, both tracks, all queries and one
cold plus the warm attempts matching DuckDB; it always writes its report.
"""

from __future__ import annotations

import json
import sys
import types
from contextlib import contextmanager
from typing import Any

import pyarrow as pa
import pytest

from tests.benchmark.engine import tpch_gateway as tpch
from tests.benchmark.engine.tpch_gateway import CONTRACTS, Contract, compare

Q4 = CONTRACTS[4]  # ORDER BY o_orderpriority


def test_q4_rows_with_different_keys_in_the_wrong_order_mismatch() -> None:
    oracle = [("1-URGENT", 10594), ("2-HIGH", 10476)]
    engine = [("2-HIGH", 10476), ("1-URGENT", 10594)]
    verdict = compare(engine, oracle, Q4, [0])
    assert verdict["verdict"] == "mismatch"
    assert "ORDER BY key" in verdict["detail"]


def test_rows_tied_on_the_order_by_key_may_change_places() -> None:
    contract = Contract((("revenue", True),))
    oracle = [(9.0, "a"), (5.0, "b"), (5.0, "c"), (1.0, "d")]
    engine = [(9.0, "a"), (5.0, "c"), (5.0, "b"), (1.0, "d")]
    assert compare(engine, oracle, contract, [0]) == {
        "verdict": "match", "order": "ties_reordered", "values": "exact"}


def test_a_tied_group_with_other_rows_mismatches() -> None:
    contract = Contract((("revenue", True),))
    oracle = [(5.0, "b"), (5.0, "c")]
    engine = [(5.0, "c"), (5.0, "x")]
    assert compare(engine, oracle, contract, [0])["verdict"] == "mismatch"


def test_the_same_order_is_exact() -> None:
    oracle = [("1-URGENT", 10594), ("2-HIGH", 10476)]
    assert compare(list(oracle), oracle, Q4, [0]) == {
        "verdict": "match", "order": "exact", "values": "exact"}


def test_unordered_results_keep_multiplicity() -> None:
    contract = Contract(())
    assert compare([(2,), (1,), (1,)], [(1,), (1,), (2,)], contract, [])["order"] == "unordered"
    assert compare([(1,), (1,), (2,)], [(1,), (2,), (2,)], contract, [])["verdict"] == "mismatch"


def test_tolerance_is_reported_and_never_called_exact() -> None:
    contract = Contract(())
    near = compare([(100.0000001,)], [(100.0,)], contract, [])
    assert near == {"verdict": "match", "order": "unordered", "values": "within_tolerance"}
    assert compare([(100.5,)], [(100.0,)], contract, [])["verdict"] == "mismatch"
    assert compare([(None,)], [(0.0,)], contract, [])["verdict"] == "mismatch"


def test_a_limit_cut_may_keep_other_tied_rows_but_only_at_the_cut() -> None:
    contract = Contract((("total", True),), 2)
    oracle = [(9.0, "a"), (5.0, "b")]
    engine = [(9.0, "a"), (5.0, "z")]  # another row tied on 5.0 survived the LIMIT
    assert compare(engine, oracle, contract, [0])["order"] == "limit_boundary_tie"
    short = Contract((("total", True),), 3)  # fewer rows than the LIMIT: nothing was cut
    assert compare(engine, oracle, short, [0])["verdict"] == "mismatch"
    assert compare([(9.0, "z"), (5.0, "b")], oracle, contract, [0])["verdict"] == "mismatch"


def test_row_counts_must_match() -> None:
    assert compare([("a", 1)], [("a", 1), ("b", 2)], Q4, [0])["verdict"] == "mismatch"


def test_contracts_cover_22_queries_and_read_the_query_text() -> None:
    assert sorted(CONTRACTS) == list(range(1, 23))
    text = "select a, b from t group by a order by\n  b desc,\n  a\nlimit 10;"
    assert tpch.parsed_contract(text) == Contract((("b", True), ("a", False)), 10)
    assert tpch.parsed_contract("select sum(x) as s from t where y < 3;") == Contract(())
    assert tpch.contract_drift(["select 1"])[0].startswith("expected 22 queries")


def test_key_positions_name_result_columns() -> None:
    assert tpch.key_positions(CONTRACTS[9], ["nation", "o_year", "sum_profit"]) == [0, 1]
    with pytest.raises(ValueError):
        tpch.key_positions(CONTRACTS[9], ["nation", "year"])


def entry(**fields: Any) -> dict[str, Any]:
    return {"outcome": "match", "order": "exact", "values": "exact", "attempts": 6} | fields


def full(names: tuple[str, ...] = tpch.TRACKS, count: int = 22) -> dict[str, Any]:
    return {name: {f"Q{n}": entry() for n in range(1, count + 1)} for name in names}


TABLES = {"region": 5, "nation": 25}
LOAD = {"region": {"rows": 5}, "nation": {"rows": 25}}


@pytest.mark.parametrize(("tracks", "load", "expected"), [
    (full(), LOAD, None),
    (full() | {"iceberg": full()["iceberg"] | {"Q3": entry(outcome="error", error="boom",
                                                                attempts=1)}},
     LOAD, "iceberg Q3: error: boom"),
    (full() | {"parquet": full()["parquet"] | {"Q4": entry(outcome="mismatch",
                                                                detail="row 1")}},
     LOAD, "parquet Q4: mismatch: row 1"),
    (full() | {"parquet": full()["parquet"] | {"Q7": entry(attempts=5)}},
     LOAD, "parquet Q7: 5 of 6 attempts"),
    (full(("parquet",)), LOAD, "track iceberg: not run"),
    ({"iceberg": full()["iceberg"], "parquet": full(count=21)["parquet"]}, LOAD,
     "parquet Q22: not run"),
    (full(), {"region": {"error": "refused"}, "nation": {"rows": 25}}, "load region: refused"),
    (full(), {"region": {"rows": 4}, "nation": {"rows": 25}}, "load region: 4 rows, expected 5"),
])
def test_gate_fails_every_incomplete_or_wrong_run(tracks, load, expected) -> None:
    failures = tpch.gate(load, TABLES, tracks, 22, 6, [])
    assert failures == ([] if expected is None else [expected])


def test_partial_totals_are_marked() -> None:
    track = full()["iceberg"] | {"Q2": entry(outcome="error", error="x", attempts=0)}
    for number in range(1, 23):
        track[f"Q{number}"] |= {"cold_ms": 100.0, "warm_p50_ms": 90.0}
    del track["Q2"]["cold_ms"], track["Q2"]["warm_p50_ms"]
    summary = tpch.summarize(track, 22)
    assert summary["totals"] == "partial"
    assert summary["passed"] == 21 and summary["errors"] == 1
    assert summary["cold_total_s"] == 2.1
    assert tpch.summarize({k: v for k, v in full()["iceberg"].items()}, 22)["totals"] == "complete"


# ── main() end to end, with a fake gateway ────────────────────────────────

QUERIES = {
    n: (f"select {', '.join(name for name, _ in c.order) or 'total'} from t"
        + (" order by " + ", ".join(f"{name}{' desc' if desc else ''}" for name, desc in c.order)
           if c.order else "")
        + (f" limit {c.limit}" if c.limit else "") + ";")
    for n, c in CONTRACTS.items()
}


class Cursor:
    def __init__(self, sql: str) -> None:
        number = next(n for n, q in QUERIES.items() if q == sql)
        names = [name for name, _ in CONTRACTS[number].order] or ["total"]
        self.description = [(name,) for name in names]
        self.rows = [tuple(1 for _ in names)]

    def fetchall(self) -> list[tuple]:
        return self.rows


class Oracle:
    def execute(self, sql: str) -> Cursor:
        return Cursor(sql)


class Result:
    def __init__(self, rows: list[tuple], width: int) -> None:
        arrays = [pa.array([row[i] for row in rows]) for i in range(width)]
        self.batches = [pa.RecordBatch.from_arrays(arrays, names=[f"c{i}" for i in range(width)])]


class Session:
    """Answers each query like DuckDB, except where ``faults`` says: a
    ``(track, query number, attempt)`` raises or swaps rows."""

    def __init__(self, faults: dict[tuple[str, int, int], str]) -> None:
        self.faults, self.schema, self.calls = faults, "", {}

    def query(self, sql: str) -> Result:
        if sql.startswith("USE SCHEMA "):
            self.schema = sql.split()[-1]
        if sql.startswith(("USE ", "CREATE ", "DROP ")):
            return Result([], 0)
        if sql.startswith("SELECT count(*)"):
            return Result([(TABLES_COUNTS[sql.split(".")[-1]],)], 1)
        number = next(n for n, q in QUERIES.items() if q == sql)
        key = ("parquet" if self.schema.startswith("tpch_src") else "iceberg", number)
        attempt = self.calls.get(key, 0)
        self.calls[key] = attempt + 1
        fault = self.faults.get((*key, attempt))
        if fault == "error":
            raise RuntimeError("engine refused the statement")
        width = len(CONTRACTS[number].order) or 1
        return Result([tuple(2 if fault == "wrong" else 1 for _ in range(width))], width)

    def close(self) -> None:
        pass


TABLES_COUNTS = {table: 10 for table in tpch.TABLES}


def run_main(tmp_path, monkeypatch, faults,
             gateway_starts: bool = True) -> tuple[int, dict[str, Any]]:
    session = Session(faults)
    client = types.SimpleNamespace(open_session=lambda assertion: session, close=lambda: None)

    @contextmanager
    def fake_gateway(config, work):
        if not gateway_starts:
            raise RuntimeError("the gateway exited before listening")
        yield "127.0.0.1:1"

    monkeypatch.setitem(sys.modules, "duckdb", types.SimpleNamespace(__version__="fake"))
    monkeypatch.setenv("LAKESPACE_INSPECT_TEST_CATALOG", str(tmp_path))
    monkeypatch.setattr(tpch, "stack_values", lambda directory: {})
    monkeypatch.setattr(tpch, "iceberg_config", lambda values: {"engine_db": "x"})
    monkeypatch.setattr(tpch, "generate", lambda duckdb, scale, directory: (
        Oracle(), dict(TABLES_COUNTS), [QUERIES[n] for n in range(1, 23)]))
    monkeypatch.setattr(tpch, "gateway", fake_gateway)
    monkeypatch.setattr(tpch, "GatewayClient", lambda *a, **k: client)
    monkeypatch.setattr(tpch, "sign_assertion", lambda *a, **k: "assertion")
    monkeypatch.setattr(sys, "argv", ["tpch", "--warm", "5", "--out", str(tmp_path / "out")])
    code = tpch.main()
    out = tmp_path / "out"
    assert (out / "report.md").is_file() and (out / "raw_results.jsonl").is_file()
    return code, json.loads((out / "summary.json").read_text())


def test_main_passes_a_complete_run(tmp_path, monkeypatch) -> None:
    code, summary = run_main(tmp_path, monkeypatch, {})
    assert code == 0 and summary["status"] == "pass"
    assert summary["tracks"]["iceberg"]["totals"] == "complete"
    raw = (tmp_path / "out" / "raw_results.jsonl").read_text().splitlines()
    assert len(raw) == 2 * 22 * 6


@pytest.mark.parametrize(("faults", "failure"), [
    ({("iceberg", 5, 3): "error"}, "iceberg Q5: error: engine refused the statement"),
    ({("iceberg", 8, 2): "wrong"}, "iceberg Q8: mismatch"),
])
def test_main_fails_on_a_warm_attempt_after_a_good_cold_one(tmp_path, monkeypatch, faults,
                                                             failure) -> None:
    code, summary = run_main(tmp_path, monkeypatch, faults)
    assert code == 1 and summary["status"] == "fail"
    assert any(f.startswith(failure) for f in summary["failures"]), summary["failures"]
    assert summary["tracks"]["iceberg"]["totals"] == "partial"
    assert "FAILED" in (tmp_path / "out" / "report.md").read_text()


def test_main_still_reports_when_the_run_aborts(tmp_path, monkeypatch) -> None:
    code, summary = run_main(tmp_path, monkeypatch, {}, gateway_starts=False)
    assert code == 1
    assert summary["failures"][0] == ("run aborted: RuntimeError: "
                                      "the gateway exited before listening")
    assert "track iceberg: not run" in summary["failures"]
    assert "Not run." in (tmp_path / "out" / "report.md").read_text()
