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
``report.md`` to ``--out``. Exits 1 when a load fails or a result differs from
DuckDB; a query the engine refuses is reported as an error.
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


def same(left: list[tuple], right: list[tuple]) -> bool:
    if len(left) != len(right):
        return False
    for a, b in zip(left, right, strict=True):
        if len(a) != len(b):
            return False
        for x, y in zip(a, b, strict=True):
            if isinstance(x, float) or isinstance(y, float):
                if x is None or y is None or not math.isclose(x, y, rel_tol=1e-9, abs_tol=0.011):
                    return False
            elif x != y:
                return False
    return True


def compare(engine: list[tuple], oracle: list[tuple]) -> str:
    if same(engine, oracle):
        return "match"

    def key(row: tuple) -> tuple:
        return tuple((v is None, round(v, 1) if isinstance(v, float) else v) for v in row)

    if same(sorted(engine, key=key), sorted(oracle, key=key)):
        return "match_unordered"  # rows tied on the ORDER BY keys
    return "mismatch"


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


def run_track(session: GatewaySession, schema: str, queries: list[str],
              answers: list[list[tuple]], warm: int, raw: Any) -> dict[str, Any]:
    list(session.query(f"USE SCHEMA {schema}").batches)
    track: dict[str, Any] = {}
    for number, sql in enumerate(queries, start=1):
        timings, outcome, error = [], "", ""
        for attempt in range(1 + warm):
            started = time.perf_counter()
            try:
                rows = rows_of(session, sql)
            except Exception as failure:  # the engine's refusal is the result
                outcome, error = "error", str(failure).splitlines()[0][:300]
                break
            elapsed = (time.perf_counter() - started) * 1000
            timings.append(elapsed)
            verdict = compare(rows, answers[number - 1])
            raw.write(json.dumps({"track": schema, "query": f"Q{number}", "attempt": attempt,
                                  "cache": "COLD_BEST_EFFORT" if attempt == 0 else "WARM",
                                  "ms": round(elapsed, 3), "rows": len(rows),
                                  "correctness": verdict}) + "\n")
            if verdict == "mismatch":
                outcome = "mismatch"
                break
            outcome = outcome or verdict
        entry: dict[str, Any] = {"outcome": outcome}
        if error:
            entry["error"] = error
        if timings:
            entry["cold_ms"] = round(timings[0], 1)
        if len(timings) > 1:
            hot = timings[1:]
            entry |= {"warm_p50_ms": round(nearest_rank(hot, 0.5), 1),
                      "warm_p95_ms": round(nearest_rank(hot, 0.95), 1),
                      "warm_min_ms": round(min(hot), 1)}
        track[f"Q{number}"] = entry
        print(f"{schema} Q{number}: {entry}", flush=True)
    return track


def geomean(values: list[float]) -> float | None:
    return round(math.exp(statistics.fmean(math.log(v) for v in values)), 1) if values else None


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
    answers = [[tuple(canonical(v) for v in row) for row in oracle.execute(sql).fetchall()]
               for sql in queries]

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
    failed = False
    with gateway(config, out) as address, (out / "raw_results.jsonl").open("w") as raw:
        client = GatewayClient("grpc://" + address, timeout_seconds=1800)
        assertion = sign_assertion(KEY, principal=PRINCIPAL, role=ROLE,
                                   security_context_version=1, session=f"tpch-{run_id}")
        session = client.open_session(assertion)
        try:
            list(session.query(f"CREATE SCHEMA {lake}").batches)
            for table in TABLES:
                begun = time.perf_counter()
                try:
                    list(session.query(
                        f"CREATE TABLE {lake}.{table} AS SELECT * FROM {files}.{table}").batches)
                    loaded = rows_of(session, f"SELECT count(*) FROM {lake}.{table}")[0][0]
                    load[table] = {"seconds": round(time.perf_counter() - begun, 2),
                                   "rows": loaded, "expected": counts[table]}
                    failed |= loaded != counts[table]
                except Exception as failure:
                    load[table] = {"error": str(failure).splitlines()[0][:300]}
                    failed = True
                print(f"load {table}: {load[table]}", flush=True)
            if not failed:
                tracks["iceberg"] = run_track(session, lake, engine_queries, answers, args.warm,
                                              raw)
            tracks["parquet"] = run_track(session, files, engine_queries, answers, args.warm, raw)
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

    for track in tracks.values():
        failed |= any(entry["outcome"] == "mismatch" for entry in track.values())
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
    summary: dict[str, Any] = {"load": load, "tracks": {}}
    for name, track in tracks.items():
        ok = [e for e in track.values() if e["outcome"] in ("match", "match_unordered")]
        summary["tracks"][name] = {
            "queries": track,
            "passed": len(ok), "errors": sum(e["outcome"] == "error" for e in track.values()),
            "mismatches": sum(e["outcome"] == "mismatch" for e in track.values()),
            "cold_total_s": round(sum(e["cold_ms"] for e in ok) / 1000, 2),
            "warm_p50_total_s": round(sum(e.get("warm_p50_ms", 0) for e in ok) / 1000, 2),
            "warm_p50_geomean_ms": geomean([e["warm_p50_ms"] for e in ok if "warm_p50_ms" in e]),
        }
    (out / "environment.json").write_text(json.dumps(environment, indent=2))
    (out / "summary.json").write_text(json.dumps(summary, indent=2))
    (out / "report.md").write_text(report(environment, summary))
    print(report(environment, summary))
    step_summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if step_summary:
        with open(step_summary, "a") as handle:
            handle.write(report(environment, summary))
    return 1 if failed else 0


def report(environment: dict[str, Any], summary: dict[str, Any]) -> str:
    lines = [
        f"# TPC-H SF{environment['dataset']['scale_factor']:g} on the LakeSpace gateway", "",
        f"Commit `{environment['commit']}`, CI run {environment['ci_run']}, gateway build "
        f"{environment['gateway_build']}, {environment['host']['cpus']} CPUs, "
        f"{environment['host']['memory_gib']} GiB, {environment['catalog']}. "
        f"{environment['client']}; {environment['warm_passes']} warm passes after one cold "
        "pass. Results checked against DuckDB over the same Parquet files.", "",
        "## Load (CREATE TABLE AS SELECT into Iceberg)", "",
        "| Table | Rows | Seconds |", "|---|---:|---:|",
    ]
    for table, entry in summary["load"].items():
        lines.append(f"| {table} | {entry.get('rows', '—')} | "
                     f"{entry.get('seconds', entry.get('error', '—'))} |")
    for name, track in summary["tracks"].items():
        lines += ["", f"## {name.capitalize()} track", "",
                  f"Passed {track['passed']} of 22, errors {track['errors']}, mismatches "
                  f"{track['mismatches']}. Passed queries: cold total {track['cold_total_s']} s, "
                  f"warm p50 total {track['warm_p50_total_s']} s, warm p50 geometric mean "
                  f"{track['warm_p50_geomean_ms']} ms.", "",
                  "| Query | Result | Cold ms | Warm p50 ms | Warm p95 ms |",
                  "|---|---|---:|---:|---:|"]
        for query, entry in track["queries"].items():
            result = entry["outcome"] + (f": {entry['error']}" if "error" in entry else "")
            lines.append(f"| {query} | {result.replace('|', '/')} | {entry.get('cold_ms', '—')} | "
                         f"{entry.get('warm_p50_ms', '—')} | {entry.get('warm_p95_ms', '—')} |")
    return "\n".join(lines) + "\n"


if __name__ == "__main__":
    sys.exit(main())
