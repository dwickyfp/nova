"""The BR0 proxy-overhead gate (docs/roadmap/BACKEND_RUST.md, "backend-performance").

Starts one Uvicorn worker serving a small FastAPI fixture and one
lakespace-server in front of it, then measures the same workloads direct and
through the proxy on this host:

* JSON reads at a fixed concurrency, from one client process per client CPU:
  the throughput ratio, as the median of each alternating pair's own ratio.
* JSON reads at the same offered load on both sides (40% of the direct
  throughput by default, shared by the client processes): the added p99 latency.
* A 32-frame SSE stream: added p99 delay of each frame against the direct
  stream, first frame included.

The app, the proxy and the client each get their own CPUs (the app one,
the proxy one, the client the rest), so the client is never the bottleneck
on one side only. Every response is checked before it is timed; a wrong or dropped response
fails the run. Each workload runs ``--rounds`` alternating direct/proxied
pairs (five by default) and the gate uses the median of the rounds, so one
noisy neighbour on a shared runner does not decide it. A baseline whose
interquartile range is over 10% of its median reruns the whole measurement
once; noise that stays fails the run. Exits non-zero when a limit is broken.

    uv run python scripts/benchmark_front_door.py --server ../engine/target/release/lakespace-server
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import socket
import statistics
import subprocess
import sys
import tempfile
import textwrap
import time
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from multiprocessing import get_context
from pathlib import Path

import httpx

#: Proposed acceptance limits for BR0 alone (BACKEND_RUST.md).
ADDED_P99_MS = 1.0
THROUGHPUT_RATIO = 0.95
SSE_FRAME_ADDED_P99_MS = 20.0
#: Baseline interquartile range over median that makes a run noisy.
NOISE = 0.10

FRAMES = 32
FRAME_INTERVAL = 0.005

FIXTURE = textwrap.dedent(
    f"""
    import asyncio
    from fastapi import FastAPI
    from fastapi.responses import StreamingResponse

    app = FastAPI()
    ROWS = [{{"id": index, "name": f"row-{{index}}", "value": index * 1.5}} for index in range(20)]

    @app.get("/api/v1/bench/items")
    async def items():
        return {{"items": ROWS, "total": len(ROWS)}}

    @app.get("/api/v1/bench/events")
    async def events():
        async def frames():
            for index in range({FRAMES}):
                yield f"id: {{index}}\\ndata: {{index}}\\n\\n"
                await asyncio.sleep({FRAME_INTERVAL})
        return StreamingResponse(frames(), media_type="text/event-stream")
    """
)


def pinned(cpus: set[int] | None):
    """A preexec_fn that pins the child to ``cpus`` (None: leave it alone)."""
    if not cpus:
        return None
    return lambda: os.sched_setaffinity(0, cpus)


def placement() -> tuple[set[int] | None, set[int] | None, set[int] | None]:
    """CPUs for the app, the proxy and the client: one each, the rest to the client.

    With fewer than four CPUs nothing is pinned and the run says so.
    """
    available = sorted(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else []
    if len(available) < 4:
        print("backend-performance: fewer than 4 CPUs, running unpinned", file=sys.stderr)
        return None, None, None
    return {available[0]}, {available[1]}, set(available[2:])


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def wait_ready(url: str, deadline: float = 30.0) -> None:
    end = time.monotonic() + deadline
    while time.monotonic() < end:
        try:
            if httpx.get(url, timeout=1.0).status_code < 500:
                return
        except httpx.HTTPError:
            pass
        time.sleep(0.1)
    raise SystemExit(f"{url} did not answer within {deadline:.0f}s")


@dataclass
class Reads:
    p50_ms: float
    p99_ms: float
    per_second: float


async def reads(base: str, requests: int, concurrency: int) -> Reads:
    limits = httpx.Limits(max_connections=concurrency, max_keepalive_connections=concurrency)
    latencies: list[float] = []
    async with httpx.AsyncClient(base_url=base, limits=limits, timeout=10.0) as client:
        for _ in range(concurrency):  # warm every connection
            (await client.get("/api/v1/bench/items")).raise_for_status()
        remaining = requests

        async def worker() -> None:
            nonlocal remaining
            while remaining > 0:
                remaining -= 1
                started = time.perf_counter()
                response = await client.get("/api/v1/bench/items")
                elapsed = time.perf_counter() - started
                if response.status_code != 200 or response.json()["total"] != 20:
                    raise SystemExit(f"wrong response from {base}: {response.status_code}")
                latencies.append(elapsed)

        started = time.perf_counter()
        await asyncio.gather(*(worker() for _ in range(concurrency)))
        wall = time.perf_counter() - started
    if len(latencies) != requests:
        raise SystemExit(f"{base} dropped {requests - len(latencies)} requests")
    latencies.sort()
    return Reads(
        p50_ms=statistics.median(latencies) * 1000,
        p99_ms=latencies[int(len(latencies) * 0.99) - 1] * 1000,
        per_second=requests / wall,
    )


async def offered(base: str, requests: int, rate: float) -> list[float]:
    """Latencies at a fixed offered load: request i starts at i / rate."""
    latencies: list[float] = []
    limits = httpx.Limits(max_connections=64, max_keepalive_connections=64)
    async with httpx.AsyncClient(base_url=base, limits=limits, timeout=10.0) as client:
        for _ in range(16):
            (await client.get("/api/v1/bench/items")).raise_for_status()

        async def one() -> None:
            started = time.perf_counter()
            response = await client.get("/api/v1/bench/items")
            elapsed = time.perf_counter() - started
            if response.status_code != 200 or response.json()["total"] != 20:
                raise SystemExit(f"wrong response from {base}: {response.status_code}")
            latencies.append(elapsed)

        tasks = []
        origin = time.perf_counter()
        for index in range(requests):
            delay = origin + index / rate - time.perf_counter()
            if delay > 0:
                await asyncio.sleep(delay)
            tasks.append(asyncio.create_task(one()))
        await asyncio.gather(*tasks)
    if len(latencies) != requests:
        raise SystemExit(f"{base} dropped {requests - len(latencies)} requests")
    return sorted(latency * 1000 for latency in latencies)


def p99(values: list[float]) -> float:
    return values[int(len(values) * 0.99) - 1]


async def stream(base: str) -> list[float]:
    """Arrival time of each frame, in ms after the request was sent."""
    arrivals: list[float] = []
    async with httpx.AsyncClient(base_url=base, timeout=10.0) as client:
        started = time.perf_counter()
        async with client.stream("GET", "/api/v1/bench/events") as response:
            if response.status_code != 200:
                raise SystemExit(f"stream from {base} answered {response.status_code}")
            buffer = ""
            async for chunk in response.aiter_text():
                buffer += chunk
                while "\n\n" in buffer:
                    frame, buffer = buffer.split("\n\n", 1)
                    expected = len(arrivals)
                    if f"data: {expected}" not in frame:
                        raise SystemExit(f"stream from {base} sent {frame!r} for frame {expected}")
                    arrivals.append((time.perf_counter() - started) * 1000)
    if len(arrivals) != FRAMES:
        raise SystemExit(f"stream from {base} sent {len(arrivals)} of {FRAMES} frames")
    return arrivals


async def streams(base: str, count: int) -> list[list[float]]:
    return [await stream(base) for _ in range(count)]


def _reads_in_process(base: str, requests: int, concurrency: int, cpus: set[int] | None) -> Reads:
    if cpus:
        os.sched_setaffinity(0, cpus)
    return asyncio.run(reads(base, requests, concurrency))


def _offered_in_process(
    base: str, requests: int, rate: float, cpus: set[int] | None
) -> list[float]:
    if cpus:
        os.sched_setaffinity(0, cpus)
    return asyncio.run(offered(base, requests, rate))


def offered_split(
    base: str, args: argparse.Namespace, rate: float, clients: list[set[int] | None]
) -> list[float]:
    """Open-loop latencies with the offered rate shared by the client processes."""
    share = len(clients)
    with ProcessPoolExecutor(max_workers=share, mp_context=get_context("spawn")) as pool:
        parts = pool.map(
            _offered_in_process,
            [base] * share,
            [args.requests // share] * share,
            [rate / share] * share,
            clients,
        )
        return sorted(value for part in parts for value in part)


def saturated(base: str, args: argparse.Namespace, clients: list[set[int] | None]) -> Reads:
    """Closed-loop reads from one client process per client CPU, started together.

    One Python client tops out near the rate of one Uvicorn worker, so a single
    client would measure itself rather than the server behind it.
    """
    share, per = len(clients), max(1, args.concurrency // len(clients))
    with ProcessPoolExecutor(max_workers=share, mp_context=get_context("spawn")) as pool:
        parts = list(
            pool.map(
                _reads_in_process,
                [base] * share,
                [args.requests // share] * share,
                [per] * share,
                clients,
            )
        )
    return Reads(
        p50_ms=statistics.median(part.p50_ms for part in parts),
        p99_ms=max(part.p99_ms for part in parts),
        per_second=sum(part.per_second for part in parts),
    )


def median(rounds: list[Reads]) -> Reads:
    return Reads(
        p50_ms=statistics.median(round_.p50_ms for round_ in rounds),
        p99_ms=statistics.median(round_.p99_ms for round_ in rounds),
        per_second=statistics.median(round_.per_second for round_ in rounds),
    )


def noise(values: list[float]) -> float:
    """Interquartile range over median: above NOISE the run is rerun once."""
    quartiles = statistics.quantiles(values, n=4, method="inclusive")
    return (quartiles[2] - quartiles[0]) / statistics.median(values)


async def measure(
    direct: str, proxied: str, args: argparse.Namespace, clients: list[set[int] | None]
) -> dict:
    direct_rounds, proxied_rounds = [], []
    for _ in range(args.rounds):  # interleaved, so drift hits both sides
        direct_rounds.append(await asyncio.to_thread(saturated, direct, args, clients))
        proxied_rounds.append(await asyncio.to_thread(saturated, proxied, args, clients))
    direct_reads, proxied_reads = median(direct_rounds), median(proxied_rounds)
    # Each pair ran back to back, so its own ratio cancels drift between pairs.
    ratios = [
        proxied_round.per_second / direct_round.per_second
        for direct_round, proxied_round in zip(direct_rounds, proxied_rounds, strict=True)
    ]

    # Latency at the same offered load on both sides, well under saturation.
    rate = direct_reads.per_second * args.load
    direct_latency, proxied_latency = [], []
    for _ in range(args.rounds):
        direct_latency.append(await asyncio.to_thread(offered_split, direct, args, rate, clients))
        proxied_latency.append(await asyncio.to_thread(offered_split, proxied, args, rate, clients))
    direct_p99 = statistics.median(p99(values) for values in direct_latency)
    proxied_p99 = statistics.median(p99(values) for values in proxied_latency)

    added: list[float] = []
    for _ in range(args.rounds):
        direct_runs = await streams(direct, args.streams)
        proxied_runs = await streams(proxied, args.streams)
        # Pair each frame with the median direct arrival of the same frame.
        baseline = [statistics.median(run[index] for run in direct_runs) for index in range(FRAMES)]
        added.append(
            p99(
                sorted(
                    run[index] - baseline[index] for run in proxied_runs for index in range(FRAMES)
                )
            )
        )
    return {
        "saturated": {"direct": vars(direct_reads), "proxied": vars(proxied_reads)},
        "offered_per_second": rate,
        "offered_p99_ms": {"direct": direct_p99, "proxied": proxied_p99},
        "added_p99_ms": proxied_p99 - direct_p99,
        "throughput_ratio": statistics.median(ratios),
        "throughput_ratios": ratios,
        "direct_noise": noise([round_.per_second for round_ in direct_rounds]),
        "sse_frame_added_p99_ms": statistics.median(added),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--server", required=True, help="the lakespace-server binary")
    parser.add_argument("--requests", type=int, default=3000)
    parser.add_argument("--concurrency", type=int, default=32)
    parser.add_argument("--streams", type=int, default=10)
    parser.add_argument("--rounds", type=int, default=5)
    parser.add_argument(
        "--load",
        type=float,
        default=0.4,
        help="offered load for the latency gate, as a share of direct throughput",
    )
    parser.add_argument("--output", help="write the measurements here as JSON")
    args = parser.parse_args()

    app_cpus, proxy_cpus, client_cpus = placement()
    app_port, proxy_port, health_port = free_port(), free_port(), free_port()
    with tempfile.TemporaryDirectory() as directory:
        Path(directory, "bench_fixture.py").write_text(FIXTURE)
        app = subprocess.Popen(
            [
                sys.executable,
                "-m",
                "uvicorn",
                "bench_fixture:app",
                "--port",
                str(app_port),
                "--log-level",
                "warning",
                "--no-access-log",
            ],
            cwd=directory,
            preexec_fn=pinned(app_cpus),
        )
        target = f"http://127.0.0.1:{app_port}"
        proxy = subprocess.Popen(
            [args.server],
            env={
                **os.environ,
                "LAKESPACE_SERVER_LISTEN": f"127.0.0.1:{proxy_port}",
                "LAKESPACE_SERVER_HEALTH_LISTEN": f"127.0.0.1:{health_port}",
                "LAKESPACE_SERVER_FRONTEND_URL": target,
                "LAKESPACE_SERVER_WEB_URL": target,
                "LAKESPACE_SERVER_QUERY_URL": target,
                "LAKESPACE_SERVER_LOG": "warn",
                "LAKESPACE_SERVER_WORKERS": "1",
            },
            preexec_fn=pinned(proxy_cpus),
        )
        if client_cpus:
            os.sched_setaffinity(0, client_cpus)
        clients: list[set[int] | None] = (
            [{cpu} for cpu in sorted(client_cpus)] if client_cpus else [None, None]
        )
        try:
            wait_ready(f"{target}/api/v1/bench/items")
            wait_ready(f"http://127.0.0.1:{health_port}/healthz")
            proxied_url = f"http://127.0.0.1:{proxy_port}"
            result = asyncio.run(measure(target, proxied_url, args, clients))
            if result["direct_noise"] > NOISE:
                # BACKEND_RUST.md: a noisy baseline triggers one whole paired rerun.
                print(
                    f"backend-performance: noisy runner ({result['direct_noise']:.2f}), rerunning",
                    file=sys.stderr,
                )
                result = asyncio.run(measure(target, proxied_url, args, clients)) | {"rerun": True}
        finally:
            for process in (proxy, app):
                process.terminate()
                process.wait(timeout=30)

    print(json.dumps(result, indent=2))
    if args.output:
        Path(args.output).write_text(json.dumps(result, indent=2) + "\n")
    failures = []
    if result["direct_noise"] > NOISE:
        failures.append(f"unresolved noise: baseline IQR/median {result['direct_noise']:.2f}")
    if result["added_p99_ms"] > ADDED_P99_MS:
        failures.append(f"added p99 {result['added_p99_ms']:.2f} ms > {ADDED_P99_MS} ms")
    if result["throughput_ratio"] < THROUGHPUT_RATIO:
        failures.append(f"throughput {result['throughput_ratio']:.3f}x < {THROUGHPUT_RATIO}x")
    if result["sse_frame_added_p99_ms"] > SSE_FRAME_ADDED_P99_MS:
        added = result["sse_frame_added_p99_ms"]
        failures.append(f"SSE frame added p99 {added:.2f} ms > {SSE_FRAME_ADDED_P99_MS} ms")
    for failure in failures:
        print(f"backend-performance: {failure}", file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
