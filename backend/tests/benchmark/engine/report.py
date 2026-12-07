"""Aggregate raw benchmark records into the baseline report (BENCHMARK_PROTOCOL B10, B14).

Percentiles are nearest-rank over raw samples of one group, never over
already-aggregated percentiles. Each group reports its sample count, error and
mismatch counts, and a seeded bootstrap 95% interval for p95. A p99 from
fewer than 100 samples is flagged unreliable. Correctness is reported before
latency: a group with any mismatch is marked ``FAILED_CORRECTNESS``.
"""

from __future__ import annotations

import math
import random
from collections.abc import Mapping, Sequence
from typing import Any

P99_MIN_SAMPLES = 100
BOOTSTRAP_ROUNDS = 1000


def percentile(values: list[float], fraction: float) -> float | None:
    """Nearest-rank percentile; ``None`` for an empty sample."""
    if not values:
        return None
    ordered = sorted(values)
    rank = max(1, math.ceil(fraction * len(ordered)))
    return ordered[rank - 1]


def bootstrap_interval(values: Sequence[float], fraction: float, *, seed: int = 7,
                       rounds: int = BOOTSTRAP_ROUNDS) -> tuple[float, float] | None:
    if len(values) < 2:
        return None
    rng = random.Random(seed)
    estimates = []
    for _ in range(rounds):
        sample = [values[rng.randrange(len(values))] for _ in values]
        value = percentile(sample, fraction)
        if value is not None:
            estimates.append(value)
    estimates.sort()
    low = estimates[int(0.025 * (len(estimates) - 1))]
    high = estimates[int(0.975 * (len(estimates) - 1))]
    return (low, high)


def _key(record: Mapping[str, Any]) -> tuple[Any, ...]:
    load = record["load_mode"]
    level = record["arrival_rate"] if load == "open" else record["concurrency"]
    return (load, level, record["cache_mode"], record["query_class"])


def aggregate(records: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    groups: dict[tuple[Any, ...], list[Mapping[str, Any]]] = {}
    for record in records:
        groups.setdefault(_key(record), []).append(record)
    rows = []
    for (load, level, cache, query_class), members in sorted(
        groups.items(), key=lambda pair: tuple(str(part) for part in pair[0]),
    ):
        latencies = [
            float(m["query_total_ms"]) for m in members
            if m["success"] and m["query_total_ms"] is not None
        ]
        engine = [float(m["engine_ms"]) for m in members if m.get("engine_ms") is not None]
        mismatches = sum(1 for m in members if m["correctness_status"] == "MISMATCH")
        errors = sum(1 for m in members if m["correctness_status"] == "ERROR")
        not_admitted = sum(1 for m in members if not m["admitted"])
        interval = bootstrap_interval(latencies, 0.95)
        rows.append({
            "load_mode": load,
            "level": level,
            "cache_mode": cache,
            "query_class": query_class,
            "requests": len(members),
            "successes": len(latencies),
            "errors": errors,
            "mismatches": mismatches,
            "not_admitted": not_admitted,
            "status": "FAILED_CORRECTNESS" if mismatches else "OK",
            "p50_ms": percentile(latencies, 0.50),
            "p95_ms": percentile(latencies, 0.95),
            "p95_ci_ms": interval,
            "p99_ms": percentile(latencies, 0.99),
            "p99_reliable": len(latencies) >= P99_MIN_SAMPLES,
            "engine_p50_ms": percentile(engine, 0.50),
            "engine_p95_ms": percentile(engine, 0.95),
        })
    return rows


def throughput(records: Sequence[Mapping[str, Any]], seconds: float) -> float:
    if seconds <= 0:
        return 0.0
    return sum(1 for record in records if record["success"]) / seconds


def _ms(value: float | None) -> str:
    return "—" if value is None else f"{value:.1f}"


def markdown(manifest: Mapping[str, Any], rows: Sequence[Mapping[str, Any]]) -> str:
    lines = [
        "# Engine baseline report",
        "",
        f"- Run group: `{manifest.get('run_group_id', '')}`",
        f"- Engine: {manifest.get('engine', {}).get('version', 'unknown')}",
        f"- Path: {manifest.get('path', '')}, role `{manifest.get('active_role', '')}`",
        f"- Dataset: `{manifest.get('dataset', {}).get('database', '')}` "
        f"({manifest.get('dataset', {}).get('description', '')})",
        f"- Result cache: {manifest.get('controls', {}).get('result_cache', 'unknown')}",
        f"- Sign-off: {manifest.get('signoff', 'not signed off')}",
        "",
        "## Correctness",
        "",
    ]
    failed = [row for row in rows if row["status"] != "OK"]
    errors = sum(row["errors"] for row in rows)
    lines.append(
        "All groups matched their reference results." if not failed else
        f"{len(failed)} group(s) returned results that differ from the reference."
    )
    lines.append(f"Failed requests: {errors}.")
    lines += [
        "",
        "## Latency (client-perceived, ms)",
        "",
        "| Load | Level | Cache | Class | n | Errors | p50 | p95 (95% CI) | p99 | Engine p95 |",
        "|---|---|---|---|---|---|---|---|---|---|",
    ]
    for row in rows:
        interval = row["p95_ci_ms"]
        ci = f" ({interval[0]:.1f}–{interval[1]:.1f})" if interval else ""
        p99 = _ms(row["p99_ms"]) + ("" if row["p99_reliable"] else " *")
        lines.append(
            f"| {row['load_mode']} | {row['level']} | {row['cache_mode']} | "
            f"{row['query_class']} | {row['requests']} | {row['errors']} | "
            f"{_ms(row['p50_ms'])} | {_ms(row['p95_ms'])}{ci} | {p99} | "
            f"{_ms(row['engine_p95_ms'])} |"
        )
    lines += ["", "\\* fewer than 100 samples; p99 is not reliable.", ""]
    return "\n".join(lines)
