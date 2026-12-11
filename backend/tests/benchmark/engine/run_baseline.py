"""Run the StarRocks BI baseline through LakeSpace's product path (C1 S3).

Run from ``backend/`` against an existing, running LakeSpace stack; this command
never starts, stops or recreates containers::

    LAKESPACE_BENCH_USER=<non-root user> LAKESPACE_BENCH_PASSWORD=<password> \\
    uv run python -m tests.benchmark.engine.run_baseline --out <directory>

The user signs in exactly as the browser does (``/auth/login``) and every
statement runs through ``POST /query/execute``: the LakeSpace SQL frontend, the gateway
and audit apply. ``root`` is refused. Without ``LAKESPACE_BENCH_USER`` the
``docker/.env`` test principals are used (``--principal steward|admin``). The
password is never printed or written.

Outputs in ``--out``: ``environment.json`` (B3 manifest), ``raw_results.jsonl``
(one record per request, B14 fields), ``summary.json`` and ``report.md``.
The run is not a signed-off baseline until the owner signs ``report.md``.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import platform
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from tests.benchmark.engine import report
from tests.benchmark.engine.cases import CASES, DEFAULT_DATABASE
from tests.benchmark.engine.runner import (
    Execution,
    Executor,
    HttpExecutor,
    RunConfig,
    Runner,
    record_dicts,
)

TPCH_TABLES = ("region", "nation", "supplier", "customer", "part", "partsupp", "orders",
               "lineitem")


class BaselineRefused(RuntimeError):
    pass


def _levels(text: str) -> list[int]:
    return [int(part) for part in text.split(",") if part.strip()]


def _rates(text: str) -> list[float]:
    return [float(part) for part in text.split(",") if part.strip()]


def _arguments(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--api", default=os.environ.get("LAKESPACE_API",
                                                        "http://127.0.0.1:8000/api/v1"))
    parser.add_argument("--principal", choices=("steward", "admin"), default="steward")
    parser.add_argument("--role", default=None, help="Active role to switch to after sign-in")
    parser.add_argument("--database", default=DEFAULT_DATABASE)
    parser.add_argument("--concurrency", type=_levels, default=[1, 8, 32, 64])
    parser.add_argument("--duration-seconds", type=float, default=120.0)
    parser.add_argument("--warmup", type=int, default=3)
    parser.add_argument("--open-loop-rates", type=_rates, default=[])
    parser.add_argument("--open-loop-seconds", type=float, default=60.0)
    parser.add_argument("--seed", type=int, default=20261130)
    parser.add_argument("--out", required=True, type=Path)
    return parser.parse_args(argv)


def _git_sha() -> str:
    try:
        return subprocess.run(["git", "rev-parse", "HEAD"], capture_output=True, text=True,
                              check=True, timeout=10).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return "unknown"


def _memory_bytes() -> int | None:
    try:
        if sys.platform == "darwin":
            out = subprocess.run(["sysctl", "-n", "hw.memsize"], capture_output=True,
                                 text=True, check=True, timeout=10).stdout
            return int(out.strip())
        with open("/proc/meminfo") as handle:
            for line in handle:
                if line.startswith("MemTotal:"):
                    return int(line.split()[1]) * 1024
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    return None


def fixture_sha256() -> str:
    digest = hashlib.sha256()
    for case in CASES:
        digest.update(json.dumps([case.case_id, case.workload_class, case.template,
                                  list(case.variants), case.ordered]).encode())
    return digest.hexdigest()


async def _scalar(executor: Executor, sql: str) -> Any:
    result: Execution = await executor.run(sql)
    if not result.success or not result.rows:
        return None
    return result.rows[0][-1]


async def manifest(executor: Executor, *, database: str, active_role: str,
                   path: str) -> dict[str, Any]:
    """The B3 environment manifest; refuses to run when the result cache is on."""
    query_cache = await _scalar(executor, "SHOW VARIABLES LIKE 'enable_query_cache'")
    if str(query_cache).lower() in {"true", "1", "on"}:
        raise BaselineRefused("The engine query cache is on; the baseline needs it off")
    counts: dict[str, Any] = {}
    for table in TPCH_TABLES:
        counts[table] = await _scalar(executor, f"SELECT COUNT(*) FROM `{database}`.{table}")
    return {
        "benchmark_id": "LAKESPACE-BENCH-C1-STARROCKS-BASELINE",
        "run_started_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "path": path,
        "active_role": active_role,
        "engine": {
            "name": "starrocks",
            "version": await _scalar(executor, "SELECT current_version()"),
            "mode": "native_olap",
        },
        "lakespace": {"git_sha": _git_sha()},
        "client_host": {
            "platform": platform.platform(),
            "machine": platform.machine(),
            "cpu_count": os.cpu_count(),
            "memory_bytes": _memory_bytes(),
            "python": platform.python_version(),
        },
        "dataset": {
            "database": database,
            "description": "TPC-H lab, about scale factor 0.01 (tests.benchmark.tpch_lab.seed)",
            "row_counts": counts,
            "row_counts_sha256": hashlib.sha256(
                json.dumps(counts, sort_keys=True, default=str).encode()).hexdigest(),
            "query_fixture_sha256": fixture_sha256(),
        },
        "controls": {
            "result_cache": f"disabled (enable_query_cache={query_cache})",
            "metadata_cache": "cold best effort and warm, recorded separately",
            "test_order": "randomized_interleaved",
        },
        "signoff": "not signed off",
    }


async def _session(args: argparse.Namespace) -> tuple[Any, str]:
    from tests.benchmark.lakespace_session import Principal, principal, sign_in

    user = os.environ.get("LAKESPACE_BENCH_USER")
    who = (Principal(user, os.environ["LAKESPACE_BENCH_PASSWORD"], args.role) if user
           else principal(args.principal))
    if args.role:
        who.role = args.role
    if who.username.strip().casefold() == "root":
        raise BaselineRefused("The baseline runs as a LakeSpace user, never as root")
    session = await sign_in(who, api=args.api)
    client = session.lakespace()
    me = await client.get("/auth/me")
    role = me.json().get("active_role", "") if me.status_code == 200 else ""
    return client, role


def write_outputs(out: Path, environment: dict[str, Any], records: list[dict[str, Any]],
                  run_seconds: float) -> None:
    out.mkdir(parents=True, exist_ok=True)
    (out / "environment.json").write_text(json.dumps(environment, indent=2, default=str) + "\n")
    with (out / "raw_results.jsonl").open("w") as handle:
        for record in records:
            handle.write(json.dumps(record, sort_keys=True) + "\n")
    rows = report.aggregate(records)
    summary = {
        "run_group_id": environment.get("run_group_id"),
        "run_seconds": run_seconds,
        "throughput_qps": report.throughput(records, run_seconds),
        "groups": rows,
    }
    (out / "summary.json").write_text(json.dumps(summary, indent=2, default=str) + "\n")
    (out / "report.md").write_text(report.markdown(environment, rows))


async def _main(args: argparse.Namespace) -> int:
    client, role = await _session(args)
    async with client:
        executor = HttpExecutor(client)
        environment = await manifest(executor, database=args.database, active_role=role,
                                     path="HTTP Query API (QueryService)")
        config = RunConfig(
            database=args.database, concurrency=args.concurrency,
            duration_seconds=args.duration_seconds, warmup=args.warmup,
            open_loop_rates=args.open_loop_rates, open_loop_seconds=args.open_loop_seconds,
            seed=args.seed,
        )
        runner = Runner(executor, CASES, config)
        environment["run_group_id"] = runner.state.run_group_id
        environment["config"] = {
            "concurrency": list(config.concurrency), "duration_seconds": config.duration_seconds,
            "warmup": config.warmup, "open_loop_rates": list(config.open_loop_rates),
            "open_loop_seconds": config.open_loop_seconds, "seed": config.seed,
        }
        started = time.perf_counter()
        state = await runner.run()
        elapsed = time.perf_counter() - started
    write_outputs(args.out, environment, record_dicts(state.records), elapsed)
    print(f"{len(state.records)} requests recorded in {args.out}")
    return 0


def main(argv: list[str] | None = None) -> int:
    return asyncio.run(_main(_arguments(argv)))


if __name__ == "__main__":
    sys.exit(main())
