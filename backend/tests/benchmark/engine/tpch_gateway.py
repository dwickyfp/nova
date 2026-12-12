"""TPC-H on the LakeSpace gateway (W5 R14).

Generates TPC-H at a scale factor with DuckDB, starts a gateway on the
disposable catalog stack, loads the eight tables into Iceberg with
``CREATE TABLE ... AS SELECT`` from the generated Parquet, and runs the 22
TPC-H queries through Flight SQL: one cold pass, then warm passes. It runs the
same queries over the Parquet files (the gateway's static tables) as a second
track. Every result is checked against DuckDB over the same files.

Run from ``backend/`` with the catalog stack started (CI's
"Engine TPC-H benchmark" job)::

    LAKESPACE_GATEWAY_BIN=... LAKESPACE_INSPECT_TEST_CATALOG=engine/catalog-stack \
    uv run --locked --with duckdb==1.1.3 python -m tests.benchmark.engine.tpch_gateway \
        --scale 1 --warm 5 --out /tmp/tpch

Writes ``environment.json``, ``raw_results.jsonl``, ``summary.json`` and
``report.md`` to ``--out``, also when the run fails. Exits 1 unless every
table loads in full and both tracks run all 22 queries with one cold and
``--warm`` warm attempts, each matching DuckDB. A query error, a mismatch, a
missing track, query or attempt, or an aborted run fails it; the totals of a
failed track are marked partial.

Results are compared under each query's written ORDER BY/LIMIT contract
(``CONTRACTS``): rows may change places only among rows tied on the ORDER BY
keys, rows of a query without ORDER BY compare as a multiset, and tied rows at
a LIMIT cut may differ. A numeric value equal only within the tolerance is
reported as ``within_tolerance``, not as exact.
"""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import decimal
import hashlib
import json
import math
import os
import platform
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import uuid4

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from app.sql_frontend.engine.assertion import AssertionKey, sign_assertion
from app.sql_frontend.engine.gateway import GatewayClient, GatewaySession

TABLES = ("region", "nation", "supplier", "customer", "part", "partsupp", "orders", "lineitem")
KEY = AssertionKey("tpch-bench", Ed25519PrivateKey.generate())  # per run, never stored
PRINCIPAL, ROLE = "bench", "bench"


def stack_values(directory: Path) -> dict[str, str]:
    return dict(
        line.split("=", 1)
        for name in (".env", "principals.env")
        for line in (directory / name).read_text().splitlines() if "=" in line
    )


def iceberg_config(values: dict[str, str]) -> dict[str, Any]:
    def credential(role: str) -> str:
        key = f"LAKESPACE_{role}_CLIENT"
        return values[f"{key}_ID"] + ":" + values[f"{key}_SECRET"]

    return {
        "uri": values["LAKESPACE_CATALOG_POLARIS_URI"],
        "warehouse": values["LAKESPACE_CATALOG_NAME"],
        "credential": credential("PLANNER"), "ddl_credential": credential("WRITER"),
        "lake_root": f"s3://{values['LAKE_BUCKET']}/warehouse",
        "storage": {"s3.region": "us-east-1", "s3.path-style-access": "true"},
        "engine_db": (
            f"host={values['LAKESPACE_ENGINE_DB_HOST']} port={values['LAKESPACE_ENGINE_DB_PORT']} "
            "dbname=lakespace_engine user=lakespace_engine_app "
            f"password={values['LAKESPACE_ENGINE_DB_APP_PASSWORD']}"
        ),
    }


def generate(duckdb: Any, scale: float, directory: Path) -> tuple[Any, dict[str, int], list[str]]:
    """The TPC-H Parquet files, their row counts and the 22 queries; the
    DuckDB connection answers over the same files."""
    directory.mkdir(parents=True, exist_ok=True)
    con = duckdb.connect()
    con.execute("INSTALL tpch; LOAD tpch")
    con.execute(f"CALL dbgen(sf={scale})")
    counts = {}
    for table in TABLES:
        path = directory / f"{table}.parquet"
        con.execute(f"COPY {table} TO '{path}' (FORMAT PARQUET, ROW_GROUP_SIZE 122880)")
        counts[table] = con.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
    queries = [row[0] for row in con.execute(
        "SELECT query FROM tpch_queries() ORDER BY query_nr").fetchall()]
    # The oracle reads the files, not DuckDB's own tables.
    oracle = duckdb.connect()
    for table in TABLES:
        oracle.execute(
            f"CREATE VIEW {table} AS SELECT * FROM read_parquet('{directory / table}.parquet')")
    con.close()
    return oracle, counts, queries


@contextmanager
def gateway(config: dict[str, Any], work: Path) -> Iterator[str]:
    """The gateway on loopback. Its config holds the stack's credentials, so
    it lives in a private temporary directory, never beside the report."""
    binary = os.environ["LAKESPACE_GATEWAY_BIN"]
    private = Path(tempfile.mkdtemp(prefix="tpch-gateway-"))
    path = private / "gateway.json"
    path.touch(mode=0o600)
    path.write_text(json.dumps(config))
    audit = (work / "gateway.log").open("w")
    process = subprocess.Popen([binary, "--config", str(path)],
                               stdout=subprocess.PIPE, stderr=audit, text=True)
    try:
        while True:
            line = process.stdout.readline() if process.stdout else ""
            if line.startswith("lakespace-gateway listening on "):
                yield line.strip().rsplit(" ", 1)[-1]
                return
            if not line:
                audit.flush()
                tail = (work / "gateway.log").read_text().strip().splitlines()[-5:]
                raise RuntimeError("the gateway exited before listening:\n" + "\n".join(tail))
    finally:
        process.terminate()
        try:
            process.wait(timeout=20)
        except subprocess.TimeoutExpired:
            process.kill()
        audit.close()
        shutil.rmtree(private, ignore_errors=True)


def lakespace_sql(query: str) -> str:
    """The TPC-H text in LakeSpace SQL (ADR-002): two spellings the dialect
    takes in its own form, as TPC-H allows for minor syntax variants.
    ``EXTRACT(YEAR FROM t)`` becomes ``DATE_PART(year, t)`` and
    ``SUBSTRING(s FROM a FOR n)`` becomes ``SUBSTRING(s, a, n)``."""
    query = re.sub(r"extract\(year FROM ([a-z_]+)\)", r"date_part(year, \1)", query,
                   flags=re.IGNORECASE)
    return re.sub(r"substring\(([a-z_]+) FROM (\d+) FOR (\d+)\)", r"substring(\1, \2, \3)",
                  query, flags=re.IGNORECASE)


def canonical(value: Any) -> Any:
    if isinstance(value, decimal.Decimal | float):
        return float(value)
    if isinstance(value, dt.date):  # dates and timestamps
        return value.isoformat()
    if isinstance(value, str):
        return value.rstrip()
    return value


@dataclass(frozen=True)
class Contract:
    """A query's ORDER BY keys, by output column name with ``True`` for
    ``DESC``, and its LIMIT. Written out per query, not parsed at run time;
    ``contract_drift`` checks it against the query text."""

    order: tuple[tuple[str, bool], ...]
    limit: int | None = None


#: The 22 queries of DuckDB 1.1.3's dbgen (``tpch_queries()``).
CONTRACTS: dict[int, Contract] = {
    1: Contract((("l_returnflag", False), ("l_linestatus", False))),
    2: Contract((("s_acctbal", True), ("n_name", False), ("s_name", False),
                 ("p_partkey", False)), 100),
    3: Contract((("revenue", True), ("o_orderdate", False)), 10),
    4: Contract((("o_orderpriority", False),)),
    5: Contract((("revenue", True),)),
    6: Contract(()),
    7: Contract((("supp_nation", False), ("cust_nation", False), ("l_year", False))),
    8: Contract((("o_year", False),)),
    9: Contract((("nation", False), ("o_year", True))),
    10: Contract((("revenue", True),), 20),
    11: Contract((("value", True),)),
    12: Contract((("l_shipmode", False),)),
    13: Contract((("custdist", True), ("c_count", True))),
    14: Contract(()),
    15: Contract((("s_suppkey", False),)),
    16: Contract((("supplier_cnt", True), ("p_brand", False), ("p_type", False),
                  ("p_size", False))),
    17: Contract(()),
    18: Contract((("o_totalprice", True), ("o_orderdate", False)), 100),
    19: Contract(()),
    20: Contract((("s_name", False),)),
    21: Contract((("numwait", True), ("s_name", False)), 100),
    22: Contract((("cntrycode", False),)),
}

TRACKS = ("iceberg", "parquet")
#: Numeric results are equal within this tolerance; a result that needs it
#: is reported as ``within_tolerance``, never as exact.
REL_TOL, ABS_TOL = 1e-9, 0.011


def parsed_contract(query: str) -> Contract:
    """The ORDER BY keys and LIMIT as the query text states them."""
    body = query.strip().rstrip(";")
    limit_match = re.search(r"\blimit\s+(\d+)\s*$", body, flags=re.IGNORECASE)
    limit = int(limit_match.group(1)) if limit_match else None
    if limit_match:
        body = body[:limit_match.start()]
    order_match = re.search(r"\border\s+by\s+([^()]*?)\s*$", body,
                            flags=re.IGNORECASE | re.DOTALL)
    if not order_match:
        return Contract((), limit)
    keys = []
    for item in order_match.group(1).split(","):
        words = item.split()
        keys.append((words[0].lower(), len(words) > 1 and words[1].lower() == "desc"))
    return Contract(tuple(keys), limit)


def contract_drift(queries: list[str]) -> list[str]:
    """Each query whose text no longer matches its written contract."""
    problems = []
    if len(queries) != len(CONTRACTS):
        problems.append(f"expected {len(CONTRACTS)} queries, dbgen gave {len(queries)}")
    for number, query in enumerate(queries, start=1):
        if number in CONTRACTS and parsed_contract(query) != CONTRACTS[number]:
            problems.append(f"Q{number}: the query text's ORDER BY/LIMIT differs from its contract")
    return problems


def key_positions(contract: Contract, columns: list[str]) -> list[int]:
    """The result positions of the contract's ORDER BY keys."""
    names = [name.lower() for name in columns]
    missing = [name for name, _ in contract.order if name not in names]
    if missing:
        raise ValueError(f"ORDER BY keys {missing} are not result columns {names}")
    return [names.index(name) for name, _ in contract.order]


def value_equality(x: Any, y: Any) -> str | None:
    """``exact``, ``within_tolerance`` or ``None`` when the values differ."""
    if x is None or y is None:
        return "exact" if x is None and y is None else None
    if (isinstance(x, float) or isinstance(y, float)) and not isinstance(x, bool | str) \
            and not isinstance(y, bool | str):
        if x == y:
            return "exact"
        return "within_tolerance" if math.isclose(x, y, rel_tol=REL_TOL, abs_tol=ABS_TOL) else None
    return "exact" if x == y else None


def row_equality(left: tuple, right: tuple) -> str | None:
    if len(left) != len(right):
        return None
    worst = "exact"
    for x, y in zip(left, right, strict=True):
        found = value_equality(x, y)
        if found is None:
            return None
        if found == "within_tolerance":
            worst = found
    return worst


def multiset_equality(left: list[tuple], right: list[tuple]) -> str | None:
    """Rows equal as multisets: each row pairs with one row of the other
    side, exact pairs first, so a duplicate counts as many times as it occurs."""
    if len(left) != len(right):
        return None
    unused = list(range(len(right)))
    pending = []
    for row in left:
        index = next((i for i in unused if row_equality(row, right[i]) == "exact"), None)
        if index is None:
            pending.append(row)
        else:
            unused.remove(index)
    worst = "exact"
    for row in pending:
        index = next((i for i in unused if row_equality(row, right[i]) is not None), None)
        if index is None:
            return None
        unused.remove(index)
        worst = "within_tolerance"
    return worst


def compare(engine: list[tuple], oracle: list[tuple], contract: Contract,
            positions: list[int]) -> dict[str, str]:
    """The engine's rows against the oracle's under the query's contract.

    ``order`` is ``exact`` when every row is in the oracle's position,
    ``ties_reordered`` when rows changed places only among rows with equal
    ORDER BY keys, ``limit_boundary_tie`` when rows tied on the keys at the
    LIMIT cut differ (SQL leaves which tied rows survive open), and
    ``unordered`` for a query without ORDER BY. ``values`` is ``exact`` or
    ``within_tolerance``.
    """
    def mismatch(detail: str) -> dict[str, str]:
        return {"verdict": "mismatch", "detail": detail}

    if len(engine) != len(oracle):
        return mismatch(f"{len(engine)} rows, expected {len(oracle)}")
    if not contract.order:
        values = multiset_equality(engine, oracle)
        if values is None:
            return mismatch("the rows differ as a multiset")
        return {"verdict": "match", "order": "unordered", "values": values}

    def key(row: tuple) -> tuple:
        return tuple(row[p] for p in positions)

    worst = "exact"
    for index, (got, want) in enumerate(zip(engine, oracle, strict=True)):
        found = row_equality(key(got), key(want))
        if found is None:
            return mismatch(f"row {index + 1}: ORDER BY key {key(got)!r}, expected {key(want)!r}")
        if found == "within_tolerance":
            worst = found
    order = "exact"
    start = 0
    while start < len(oracle):
        end = start + 1
        while end < len(oracle) and key(oracle[end]) == key(oracle[start]):
            end += 1
        group, expected = engine[start:end], oracle[start:end]
        positional = [row_equality(a, b) for a, b in zip(group, expected, strict=True)]
        if all(found is not None for found in positional):
            if "within_tolerance" in positional:
                worst = "within_tolerance"
        else:
            values = multiset_equality(group, expected)
            if values is not None:
                order = "ties_reordered" if order == "exact" else order
                if values == "within_tolerance":
                    worst = values
            elif contract.limit is not None and end == len(oracle) == contract.limit:
                order = "limit_boundary_tie"
            else:
                return mismatch(f"rows {start + 1}-{end} (tied on the ORDER BY keys) differ")
        start = end
    return {"verdict": "match", "order": order, "values": worst}


def rows_of(session: GatewaySession, sql: str) -> list[tuple]:
    result = session.query(sql)
    rows: list[tuple] = []
    for batch in result.batches:
        columns = [batch.column(i).to_pylist() for i in range(batch.num_columns)]
        rows.extend(tuple(canonical(v) for v in row) for row in zip(*columns, strict=True))
    return rows


def nearest_rank(samples: list[float], q: float) -> float:
    ordered = sorted(samples)
    return ordered[max(0, math.ceil(q * len(ordered)) - 1)]


ORDER_RANK = {"exact": 0, "ties_reordered": 1, "limit_boundary_tie": 2, "unordered": 3}


def run_track(session: GatewaySession, name: str, schema: str, queries: list[str],
              answers: list[list[tuple]], positions: list[list[int]], warm: int,
              raw: Any) -> dict[str, Any]:
    """Every query, one cold attempt then ``warm`` warm ones. An error or a
    mismatch stops that query's attempts; every attempt is a raw record."""
    list(session.query(f"USE SCHEMA {schema}").batches)
    track: dict[str, Any] = {}
    for number, sql in enumerate(queries, start=1):
        timings: list[float] = []
        entry: dict[str, Any] = {"outcome": "match", "order": "exact", "values": "exact"}
        for attempt in range(1 + warm):
            record = {"track": name, "schema": schema, "query": f"Q{number}", "attempt": attempt,
                      "cache": "COLD_BEST_EFFORT" if attempt == 0 else "WARM"}
            started = time.perf_counter()
            try:
                rows = rows_of(session, sql)
            except Exception as failure:  # the engine's refusal is the result
                entry = {"outcome": "error", "error": str(failure).splitlines()[0][:300]}
                raw.write(json.dumps(record | {"correctness": "error",
                                               "error": entry["error"]}) + "\n")
                break
            elapsed = (time.perf_counter() - started) * 1000
            timings.append(elapsed)
            verdict = compare(rows, answers[number - 1], CONTRACTS[number], positions[number - 1])
            raw.write(json.dumps(record | {"ms": round(elapsed, 3), "rows": len(rows),
                                           "correctness": verdict["verdict"]}
                                 | {k: v for k, v in verdict.items() if k != "verdict"}) + "\n")
            if verdict["verdict"] == "mismatch":
                entry = {"outcome": "mismatch", "detail": verdict["detail"]}
                break
            if ORDER_RANK[verdict["order"]] > ORDER_RANK[entry["order"]]:
                entry["order"] = verdict["order"]
            if verdict["values"] == "within_tolerance":
                entry["values"] = "within_tolerance"
        entry["attempts"] = len(timings)
        if timings:
            entry["cold_ms"] = round(timings[0], 1)
        if len(timings) > 1:
            hot = timings[1:]
            entry |= {"warm_p50_ms": round(nearest_rank(hot, 0.5), 1),
                      "warm_p95_ms": round(nearest_rank(hot, 0.95), 1),
                      "warm_min_ms": round(min(hot), 1)}
        track[f"Q{number}"] = entry
        print(f"{name} Q{number}: {entry}", flush=True)
    return track


def gate(load: dict[str, Any], tables: dict[str, int], tracks: dict[str, Any],
         query_count: int, attempts: int, run_errors: list[str]) -> list[str]:
    """Why the run fails; empty when it passes. A load error or short load, a
    missing track or query, a query error or mismatch, and fewer attempts
    than one cold plus the warm passes each fail the run."""
    failures = list(run_errors)
    for table, expected in tables.items():
        entry = load.get(table)
        if entry is None:
            failures.append(f"load {table}: not run")
        elif "error" in entry:
            failures.append(f"load {table}: {entry['error']}")
        elif entry.get("rows") != expected:
            failures.append(f"load {table}: {entry.get('rows')} rows, expected {expected}")
    for name in TRACKS:
        track = tracks.get(name)
        if track is None:
            failures.append(f"track {name}: not run")
            continue
        for number in range(1, query_count + 1):
            entry = track.get(f"Q{number}")
            if entry is None:
                failures.append(f"{name} Q{number}: not run")
            elif entry["outcome"] != "match":
                reason = entry.get("error") or entry.get("detail") or entry["outcome"]
                failures.append(f"{name} Q{number}: {entry['outcome']}: {reason}")
            elif entry["attempts"] != attempts:
                failures.append(f"{name} Q{number}: {entry['attempts']} of {attempts} attempts")
    return failures


def summarize(track: dict[str, Any], query_count: int) -> dict[str, Any]:
    """Counts and totals for one track. The totals add every attempted
    query's timing; with any query not passing they are marked partial."""
    passed = [e for e in track.values() if e["outcome"] == "match"]
    complete = len(passed) == query_count == len(track)
    timed = [e for e in track.values() if "cold_ms" in e]
    warm = [e["warm_p50_ms"] for e in timed if "warm_p50_ms" in e]
    return {
        "queries": track,
        "passed": len(passed), "expected": query_count,
        "errors": sum(e["outcome"] == "error" for e in track.values()),
        "mismatches": sum(e["outcome"] == "mismatch" for e in track.values()),
        "ties_reordered": sum(e.get("order") in ("ties_reordered", "limit_boundary_tie")
                              for e in passed),
        "within_tolerance": sum(e.get("values") == "within_tolerance" for e in passed),
        "totals": "complete" if complete else "partial",
        "cold_total_s": round(sum(e["cold_ms"] for e in timed) / 1000, 2),
        "warm_p50_total_s": round(sum(warm) / 1000, 2),
        "warm_p50_geomean_ms": geomean(warm),
    }


def geomean(values: list[float]) -> float | None:
    """The geometric mean; ``None`` when a value is not positive (a timing
    that rounds to zero has no logarithm) or there are none."""
    if not values or min(values) <= 0:
        return None
    return round(math.exp(statistics.fmean(math.log(v) for v in values)), 1)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--scale", type=float, default=1.0)
    parser.add_argument("--warm", type=int, default=5)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()

    import duckdb  # supplied with ``uv run --with duckdb``

    out: Path = args.out
    out.mkdir(parents=True, exist_ok=True)
    values = stack_values(Path(os.environ["LAKESPACE_INSPECT_TEST_CATALOG"]))
    data = out / "parquet"
    started = time.perf_counter()
    oracle, counts, queries = generate(duckdb, args.scale, data)
    generate_s = time.perf_counter() - started
    run_errors = contract_drift(queries)
    answers: list[list[tuple]] = []
    positions: list[list[int]] = []
    for number, sql in enumerate(queries, start=1):
        cursor = oracle.execute(sql)
        answers.append([tuple(canonical(v) for v in row) for row in cursor.fetchall()])
        contract = CONTRACTS.get(number, Contract(()))
        try:
            positions.append(key_positions(contract, [d[0] for d in cursor.description]))
        except ValueError as problem:
            run_errors.append(f"Q{number}: {problem}")
            positions.append([])

    engine_queries = [lakespace_sql(sql) for sql in queries]
    run_id = uuid4().hex[:10]
    database, source = f"tpch_{run_id}", "tpch_src"
    lake, files = f"{database}.tpch", f"{source}.tpch"
    iceberg = iceberg_config(values)
    config = {
        "coordinator": {"db": iceberg["engine_db"], "name": database.replace("_", "-")},
        "listen": "127.0.0.1:0",
        "session_ttl_secs": 4 * 3600,
        "assertion_keys": {KEY.kid: base64.b64encode(
            KEY.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        ).decode()},
        "tables": [{"name": f"{files}.{t}", "parquet": str(data / f"{t}.parquet")}
                   for t in TABLES],
        "databases": [{"name": database, "iceberg": iceberg}],
        "users": [{"name": PRINCIPAL, "roles": [ROLE]}],
        # Without a policy store, owning a table grants DDL on it, not reads:
        # the role reads back what it loads by a grant.
        "roles": [{
            "name": ROLE,
            "grants": [{"table": f"{files}.{t}"} for t in TABLES]
                      + [{"table": f"{lake}.{t}"} for t in TABLES],
            "privileges": [{"privilege": "create", "on": database},
                           {"privilege": "create", "on": lake},
                           {"privilege": "ownership", "on": lake}]
                          + [{"privilege": "ownership", "on": f"{lake}.{t}"} for t in TABLES],
        }],
    }

    load: dict[str, Any] = {}
    tracks: dict[str, Any] = {}
    (out / "raw_results.jsonl").write_text("")  # present even when the gateway never starts
    try:
        execute(config, out, run_id, lake, files, counts, engine_queries, answers, positions,
                args.warm, load, tracks)
    except Exception as failure:  # the report still records what ran
        run_errors.append(f"run aborted: {type(failure).__name__}: "
                          + (str(failure).splitlines() or [""])[0][:300])

    failures = gate(load, counts, tracks, len(queries), 1 + args.warm, run_errors)
    fixtures = hashlib.sha256("\n".join(queries).encode()).hexdigest()
    environment = {
        "run_group": run_id,
        "commit": os.environ.get("GITHUB_SHA") or subprocess.run(
            ["git", "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip(),
        "ci_run": os.environ.get("GITHUB_RUN_ID"),
        "gateway_build": os.environ.get("LAKESPACE_BENCH_PROFILE", "unknown"),
        "host": {"platform": platform.platform(), "cpus": os.cpu_count(),
                 "memory_gib": round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
                                     / 2**30, 1)},
        "dataset": {"benchmark": "TPC-H", "scale_factor": args.scale, "generator":
                    f"duckdb {duckdb.__version__} dbgen", "rows": counts,
                    "generate_seconds": round(generate_s, 1)},
        "queries_sha256": fixtures,
        "query_text": "dbgen's 22 queries; EXTRACT and SUBSTRING FROM/FOR in LakeSpace's form",
        "warm_passes": args.warm,
        "catalog": "Polaris + RustFS object store (engine/catalog-stack), single host",
        "client": "Flight SQL, one session, one statement at a time",
        "sign_off": "pending: coordinator under owner delegation",
    }
    summary: dict[str, Any] = {
        "status": "fail" if failures else "pass", "failures": failures,
        "required": {"tracks": list(TRACKS), "queries_per_track": len(queries),
                     "attempts_per_query": 1 + args.warm},
        "load": load,
        "tracks": {name: summarize(track, len(queries)) for name, track in tracks.items()},
    }
    (out / "environment.json").write_text(json.dumps(environment, indent=2))
    (out / "summary.json").write_text(json.dumps(summary, indent=2))
    (out / "report.md").write_text(report(environment, summary))
    print(report(environment, summary))
    step_summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if step_summary:
        with open(step_summary, "a") as handle:
            handle.write(report(environment, summary))
    return 1 if failures else 0


def execute(config: dict[str, Any], out: Path, run_id: str, lake: str, files: str,
            counts: dict[str, int], queries: list[str], answers: list[list[tuple]],
            positions: list[list[int]], warm: int, load: dict[str, Any],
            tracks: dict[str, Any]) -> None:
    """Loads the tables and runs both tracks, filling ``load`` and ``tracks``
    as it goes so a failure part way still leaves what ran."""
    with gateway(config, out) as address, (out / "raw_results.jsonl").open("w") as raw:
        client = GatewayClient("grpc://" + address, timeout_seconds=1800)
        assertion = sign_assertion(KEY, principal=PRINCIPAL, role=ROLE,
                                   security_context_version=1, session=f"tpch-{run_id}")
        session = client.open_session(assertion)
        try:
            list(session.query(f"CREATE SCHEMA {lake}").batches)
            loaded_all = True
            for table in TABLES:
                begun = time.perf_counter()
                try:
                    list(session.query(
                        f"CREATE TABLE {lake}.{table} AS SELECT * FROM {files}.{table}").batches)
                    loaded = rows_of(session, f"SELECT count(*) FROM {lake}.{table}")[0][0]
                    load[table] = {"seconds": round(time.perf_counter() - begun, 2),
                                   "rows": loaded, "expected": counts[table]}
                    loaded_all &= loaded == counts[table]
                except Exception as failure:
                    load[table] = {"error": str(failure).splitlines()[0][:300]}
                    loaded_all = False
                print(f"load {table}: {load[table]}", flush=True)
            if loaded_all:
                tracks["iceberg"] = run_track(session, "iceberg", lake, queries, answers,
                                              positions, warm, raw)
            tracks["parquet"] = run_track(session, "parquet", files, queries, answers,
                                          positions, warm, raw)
        finally:
            for table in TABLES:
                if "rows" in load.get(table, {}):
                    try:
                        list(session.query(f"DROP TABLE {lake}.{table}").batches)
                    except Exception as failure:
                        print(f"drop {table}: {failure}", file=sys.stderr)
            try:
                list(session.query(f"DROP SCHEMA {lake}").batches)
            except Exception as failure:
                print(f"drop schema: {failure}", file=sys.stderr)
            session.close()
            client.close()


def report(environment: dict[str, Any], summary: dict[str, Any]) -> str:
    lines = [
        f"# TPC-H SF{environment['dataset']['scale_factor']:g} on the LakeSpace gateway", "",
        f"Commit `{environment['commit']}`, CI run {environment['ci_run']}, gateway build "
        f"{environment['gateway_build']}, {environment['host']['cpus']} CPUs, "
        f"{environment['host']['memory_gib']} GiB, {environment['catalog']}. "
        f"{environment['client']}; {environment['warm_passes']} warm passes after one cold "
        "pass. Results checked against DuckDB over the same Parquet files.", "",
    ]
    required = summary["required"]
    if summary["failures"]:
        lines += [f"**FAILED.** The run needs both tracks, {required['queries_per_track']} "
                  f"queries per track and {required['attempts_per_query']} successful attempts "
                  "per query. Totals below are partial.", ""]
        lines += [f"- {failure}" for failure in summary["failures"]] + [""]
    else:
        lines += [f"**PASSED.** Both tracks, {required['queries_per_track']} queries each, "
                  f"{required['attempts_per_query']} successful attempts per query.", ""]
    lines += ["## Load (CREATE TABLE AS SELECT into Iceberg)", "",
              "| Table | Rows | Seconds |", "|---|---:|---:|"]
    for table, entry in summary["load"].items():
        lines.append(f"| {table} | {entry.get('rows', '—')} | "
                     f"{entry.get('seconds', entry.get('error', '—'))} |")
    for name, track in summary["tracks"].items():
        totals = "Totals" if track["totals"] == "complete" else "PARTIAL totals (attempted queries)"
        lines += ["", f"## {name.capitalize()} track", "",
                  f"Passed {track['passed']} of {track['expected']}, errors {track['errors']}, "
                  f"mismatches {track['mismatches']}; {track['ties_reordered']} with tied rows "
                  f"in another order, {track['within_tolerance']} equal within the numeric "
                  f"tolerance (rel {REL_TOL:g}, abs {ABS_TOL:g}). {totals}: cold "
                  f"{track['cold_total_s']} s, warm p50 {track['warm_p50_total_s']} s, warm p50 "
                  f"geometric mean {track['warm_p50_geomean_ms']} ms.", "",
                  "| Query | Result | Attempts | Cold ms | Warm p50 ms | Warm p95 ms |",
                  "|---|---|---:|---:|---:|---:|"]
        for query, entry in track["queries"].items():
            if entry["outcome"] == "match":
                result = f"match (order {entry['order']}, values {entry['values']})"
            else:
                result = entry["outcome"] + ": " + (entry.get("error") or entry.get("detail", ""))
            lines.append(f"| {query} | {result.replace('|', '/')} | {entry['attempts']} | "
                         f"{entry.get('cold_ms', '—')} | {entry.get('warm_p50_ms', '—')} | "
                         f"{entry.get('warm_p95_ms', '—')} |")
    for name in TRACKS:
        if name not in summary["tracks"]:
            lines += ["", f"## {name.capitalize()} track", "", "Not run."]
    return "\n".join(lines) + "\n"


if __name__ == "__main__":
    sys.exit(main())
