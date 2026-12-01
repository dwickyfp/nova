"""TPC-H result analysis for the R2 benchmark (research only).

Flags timed samples taken while the host was busy, merges reruns and computes
per-query means with 95% Student t intervals, plus the geometric mean of the
per-query means with a bootstrap 95% interval.

A sample is contended when other processes used more than THRESHOLD CPU
percent around the query. Records with `vm_cpu_pct` exclude the bench and the
container VM (it runs the research stack, whose MinIO serves the bench's own
reads); older records exclude only the bench and so over-flag the modes that
read MinIO, which is conservative. The value comes from
the record itself (`load_before`/`load_after`, newer runs) or from an external
sampler log for runs without it (`<epoch> <records done> <load1> <load5>
<load15> <other cpu %>` every 2 s). A sample with no load data is contended.

Usage: python3 -I analyze.py OUT.json RUN.jsonl[:SAMPLER.log] [RERUN.jsonl ...]
"""

from __future__ import annotations

import json
import math
import random
import sys
from collections import defaultdict

THRESHOLD = 350.0  # CPU percent of other processes; 100 = one core
MIN_CLEAN = 5
T975 = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228,
        2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086]


def sampler_index(path):
    """records-done count -> max other-CPU seen while that record ran."""
    peak = {}
    for line in open(path):
        parts = line.split()
        if len(parts) < 6:
            continue
        done, other = int(parts[1]), float(parts[5])
        peak[done] = max(peak.get(done, 0.0), other)
    return peak


def load_records(spec):
    raw, _, sampler = spec.partition(":")
    peak = sampler_index(sampler) if sampler else None
    out = []
    i = 0
    for line in open(raw):
        r = json.loads(line)
        if "load_before" in r:
            vals = [x.get("other_cpu_pct") for x in (r["load_before"], r["load_after"])]
            vals = [v for v in vals if v is not None]
            other = max(vals) if vals else None
        elif peak is not None:
            other = peak.get(i)
        else:
            other = None
        r["other_cpu_pct"] = other
        r["contended"] = other is None or other > THRESHOLD
        r["source"] = raw
        out.append(r)
        i += 1
    return out


def stats(xs):
    n = len(xs)
    mean = sum(xs) / n
    sd = math.sqrt(sum((x - mean) ** 2 for x in xs) / (n - 1)) if n > 1 else float("nan")
    half = (T975[n - 2] if n - 1 <= len(T975) else 1.96) * sd / math.sqrt(n) if n > 1 else float("nan")
    s = sorted(xs)
    med = s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2
    return {"n": n, "mean_ms": mean, "ci95_ms": [mean - half, mean + half],
            "cv": sd / mean if mean else None, "median_ms": med, "min_ms": s[0], "max_ms": s[-1]}


def geomean(xs):
    return math.exp(sum(math.log(x) for x in xs) / len(xs))


def main():
    out_path, specs = sys.argv[1], sys.argv[2:]
    recs = [r for spec in specs for r in load_records(spec)]
    clean = defaultdict(list)
    flagged = defaultdict(int)
    status = {}
    for r in recs:
        key = (r["mode"], r["variant"], r["query"])
        if r["status"] != "MATCH":
            status[key] = r["status"]
            continue
        status.setdefault(key, "MATCH")
        if r["warmup"]:
            continue
        if r["contended"]:
            flagged[key] += 1
        else:
            clean[key].append(r["ms"])
    keys = sorted(status)
    need = sorted(k for k in keys if status[k] == "MATCH" and len(clean[k]) < MIN_CLEAN)
    configs = defaultdict(dict)
    for k in keys:
        mode, variant, q = k
        entry = {"status": status[k], "flagged_samples": flagged[k]}
        if clean[k]:
            entry.update(stats(clean[k]))
        configs[(mode, variant)][f"q{q:02d}"] = entry
    rng = random.Random(20261130)
    summary = []
    for (mode, variant), per in sorted(configs.items()):
        means = {q: e["mean_ms"] for q, e in per.items() if e.get("n", 0) >= MIN_CLEAN}
        complete = len(means) == len(per) and all(e["status"] == "MATCH" for e in per.values())
        row = {"mode": mode, "variant": variant, "queries": len(per),
               "queries_with_clean_ci": len(means), "per_query": per}
        if complete:
            samples = {q: clean[(mode, variant, int(q[1:]))] for q in per}
            boots = sorted(
                geomean([sum(rng.choice(xs) for _ in xs) / len(xs) for xs in samples.values()])
                for _ in range(2000))
            row.update({"geomean_ms": geomean(means.values()),
                        "geomean_ci95_ms": [boots[49], boots[1950]],
                        "sum_of_means_ms": sum(means.values())})
        summary.append(row)
    json.dump({"threshold_other_cpu_pct": THRESHOLD, "min_clean_samples": MIN_CLEAN,
               "inputs": specs, "records": len(recs),
               "contended_timed_samples": sum(flagged.values()),
               "needs_rerun": [list(k) for k in need], "configs": summary},
              open(out_path, "w"), indent=1)
    print(f"records={len(recs)} contended={sum(flagged.values())} needs_rerun={len(need)}")
    for row in summary:
        g = row.get("geomean_ms")
        print(f"{row['mode']:>10} {row['variant']:>7} clean={row['queries_with_clean_ci']}/{row['queries']}"
              + (f" geomean={g:.0f}ms ci95={row['geomean_ci95_ms'][0]:.0f}-{row['geomean_ci95_ms'][1]:.0f}" if g else ""))


if __name__ == "__main__":
    main()
