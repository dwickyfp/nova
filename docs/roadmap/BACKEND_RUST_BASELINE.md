# FastAPI baseline for the hybrid backend

The [backend roadmap](BACKEND_RUST.md) uses this experiment to size the HTTP/control plane. The load generator uses TCP, HTTP/1.1 keep-alive, a separate Uvicorn process and fixture responses for the five routes. All successful requests traversed the application’s registered handlers and middleware. The fixture performs no database query, model call or external sign-in.

## Setup and results

- Source commit `f1d4953cbcc8f2949d95d9e2cc40edef1dcc61b6`, 5 December 2026. Existing environment with CPython 3.11.13 arm64, FastAPI 0.137.2, Uvicorn 0.49.0, Starlette 1.3.1, h11 0.16.0, Pydantic 2.13.4 and Arrow 24.0.0. Lockfile SHA-256 `b12ead62b4b81edca1519c044ea39a9bd24f454918d03bf9cdfb7c98adb4c286`.
- Apple M3, macOS 27.0.1. One Uvicorn worker using asyncio/h11. Client and server share a host. The CPU and OS page cache were not isolated. Use same-host ratios for comparisons and establish Linux paired results before a production cutover.
- Three fresh server processes. Each process ran 32 sequential warm-ups per route, followed by eight clients with 256 measured requests each. Nearest-rank latencies include all response bytes. Throughput is completions divided by wall time. RSS comes from `ps` (KiB) immediately after the first health response and about every 50 ms during load. Shorter peaks can escape sampling. The readiness/lifespan path, TLS, real authorization, Flight, PG and Redis are outside this fixture.
- During setup, eager gateway construction required configuration. A second attempt stopped when FastAPI interpreted the variadic fixture dependency as missing query parameters (HTTP 422). The final fixture injects an offline engine before app import and a zero-argument caller dependency. The three completed rounds below had zero HTTP errors. The slow p99 samples remain in the record.

| Workload | Run 1 p50/p99 ms · req/s | Run 2 p50/p99 ms · req/s | Run 3 p50/p99 ms · req/s |
| --- | ---: | ---: | ---: |
| Health | 4.794 / 7.668 · 1,599 | 4.452 / 6.929 · 1,759 | 4.359 / 5.948 · 1,798 |
| Session | 1.216 / 4.195 · 5,544 | 1.169 / 2.041 · 6,728 | 1.167 / 1.941 · 6,750 |
| Catalogs | 3.028 / 32.937 · 1,372 | 1.864 / 3.284 · 4,170 | 1.856 / 2.630 · 4,267 |
| Query (256 rows) | 3.417 / 7.159 · 2,059 | 3.324 / 10.419 · 2,039 | 3.126 / 5.074 · 2,279 |
| Thread listing | 3.827 / 6.325 · 2,004 | 4.383 / 25.427 · 1,400 | 3.413 / 4.196 · 2,322 |

| Process measure | Run 1 | Run 2 | Run 3 | Median |
| --- | ---: | ---: | ---: | ---: |
| Spawn → first HTTP 200 (s) | 4.313 | 4.343 | 4.348 | 4.343 |
| Idle server RSS (MiB) | 497.89 | 502.48 | 501.38 | 501.38 |
| Peak sampled server RSS (MiB) | 498.86 | 503.44 | 502.30 | 502.30 |

A separate recipe check from a fresh source archive needed the SQL documentation at startup and a retry for a transient TCP connect timeout. With the documented inputs, all five routes completed. Its idle/loaded RSS was 434.67/428.31 MiB and startup took 5.359 s. This additional run illustrates host variability and is outside the three-run median.

## Reproduce HTTP timing

From the repository root on macOS or Linux, create a disposable copy of the pinned source. Extract the Python block below into that copy. Use a machine with `uv` and Python 3.11.13 available. Keep the temporary working directory free of deployment configuration.

```sh
bench_dir=$(mktemp -d)
git archive f1d4953c backend docs | tar -x -C "$bench_dir"
awk '/^```python$/{if (++block == 1) emit=1; next} emit && /^```$/{exit} emit' \
  docs/roadmap/BACKEND_RUST_BASELINE.md > "$bench_dir/bench.py"
uv sync --project "$bench_dir/backend" --python 3.11.13 --frozen --no-dev --no-install-project
(
  cd "$bench_dir" || exit 1
  for run in 1 2 3; do
    env -i PATH=/usr/bin:/bin PYTHONPATH="$PWD/backend" PYTHONDONTWRITEBYTECODE=1 \
      LAKESPACE_ENGINE=nova "$PWD/backend/.venv/bin/python" bench.py || exit 1  # rebrand-r8: keep (the pinned source f1d4953c reads this value)
  done
)
```

The engine setting in this command is the historical name at the measured commit. The fixture substitutes the in-process engine before any handler imports it.

```python
import concurrent.futures
import http.client
import json
import math
import socket
import subprocess
import sys
import threading
import time

ROUTES = ("/health", "/api/v1/auth/me", "/api/v1/explorer/catalogs",
          "/api/v1/query/execute", "/api/v1/assistant/threads")

def serve(fd):
    import uvicorn
    from unittest.mock import Mock
    from app.sql_frontend.engine import selection
    selection._ENGINE = Mock(name="offline_engine")
    from app.main import app
    from app.core.deps import get_current_user
    from app.modules.auth import router as auth
    from app.modules.explorer.service import explorer_service
    from app.modules.query.repository import QueryResult
    from app.modules.query.service import query_service
    from app.modules.assistant.repository import assistant_repository

    def fixed(value):
        async def read(*args, **kwargs):
            return value
        return read

    async def caller():
        return dict(
            username="reader", roles=["analyst"], active_role="analyst",
            session_id="fixture", encrypted_password="")
    app.dependency_overrides[get_current_user] = caller
    auth.is_news_enabled = auth.is_must_change_password = fixed(False)
    explorer_service.get_catalogs = fixed({"catalogs": [
        {"name": f"catalog{i}", "databases": ["a", "b"]} for i in range(16)]})
    query_service.execute_statements = fixed([QueryResult(
        original_sql="SELECT 1", columns=["i"], rows=[[i] for i in range(256)],
        row_count=256)])
    assistant_repository.list_threads = fixed([
        dict(thread_id=str(i), title="sample", created_at="2026-01-01T00:00:00Z",
             updated_at="2026-01-01T00:00:00Z") for i in range(16)])
    uvicorn.run(app, fd=fd, loop="asyncio", http="h11", lifespan="off",
                access_log=False, log_level="error")

def fetch(conn, path):
    post = path.endswith("/execute")
    conn.request("POST" if post else "GET", path,
                 '{"sql":"SELECT 1"}' if post else None,
                 {"Content-Type": "application/json"})
    response = conn.getresponse()
    data = response.read()
    if response.status != 200:
        raise RuntimeError((path, response.status))
    return data

def measure():
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    start = time.perf_counter()
    proc = subprocess.Popen([sys.executable, __file__, str(sock.fileno())],
                            pass_fds=(sock.fileno(),))
    sock.close()
    def rss():
        result = subprocess.check_output(["ps", "-o", "rss=", "-p", str(proc.pid)])
        return int(result.strip()) / 1024
    def client():
        return http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        while True:
            if proc.poll() is not None or time.perf_counter() - start > 40:
                raise RuntimeError("fixture startup failed")
            conn = client()
            try:
                assert json.loads(fetch(conn, "/health"))["status"] == "ok"
                break
            except (ConnectionRefusedError, TimeoutError):
                time.sleep(0.01)
            finally:
                conn.close()
        print("cold seconds", round(time.perf_counter() - start, 3))
        print("idle MiB", rss())
        peak = []
        stop = threading.Event()
        def sample():
            while not stop.is_set():
                peak.append(rss())
                stop.wait(0.05)
        sampler = threading.Thread(target=sample)
        sampler.start()
        try:
            with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
                for path in ROUTES:
                    conn = client()
                    for _ in range(32):
                        data = json.loads(fetch(conn, path))
                    assert (data["status"] == "ok" if path == ROUTES[0] else
                            data["username"] == "reader" if path == ROUTES[1] else
                            len(data["catalogs"]) == 16 if path == ROUTES[2] else
                            len(data[0]["rows"]) == 256 if path == ROUTES[3] else
                            data["count"] == 16)
                    conn.close()
                    def batch(_):
                        latencies = []
                        conn = client()
                        try:
                            for _ in range(256):
                                then = time.perf_counter_ns()
                                fetch(conn, path)
                                latencies.append((time.perf_counter_ns()-then)/1e6)
                        finally:
                            conn.close()
                        return latencies
                    then = time.perf_counter()
                    samples = sorted(t for row in pool.map(batch, range(8)) for t in row)
                    rate = len(samples) / (time.perf_counter() - then)
                    print(path, *(round(samples[math.ceil(q*len(samples))-1], 3)
                                  for q in (0.5, 0.99)), round(rate))
        finally:
            stop.set()
            sampler.join()
        print("peak MiB", max(peak))
    finally:
        proc.terminate()
        proc.wait(timeout=10)

if __name__ == "__main__":
    if len(sys.argv) == 2:
        serve(int(sys.argv[1]))
    else:
        measure()
```

## Container image

Build the existing [backend Dockerfile](../../docker/backend.Dockerfile) at the same commit from tracked sources only, for `linux/arm64`. Use its production dependency set (`uv sync --frozen --no-dev`). Export one platform without attestations to an OCI archive. Sum the compressed layer descriptor sizes in the image manifest. Exclude the manifest, config and outer tar padding. Compare candidates on the same platform using the same compression.

```sh
git archive f1d4953c .dockerignore backend docs docker/backend.Dockerfile docker/backend-entrypoint.sh | \
  docker buildx build --platform linux/arm64 --provenance=false \
    -f docker/backend.Dockerfile --output "type=oci,dest=$bench_dir/backend.tar" -
```

The image measured **384,982,559 bytes (367.15 MiB)** of compressed layers. Base manifest list `sha256:9bffe4353b925a1656688797ebc68f9c525e79b1d377a764d232182a519eeec4`. Output manifest `sha256:89dfad4a9598730351f078c61c43dc7230bd3aa95f3988573a25c32e90a84efb`. A different platform, base revision or compression can change this number. Save the following as `layers.py` and run `python3 layers.py "$bench_dir/backend.tar"`.

```python
import json
import sys
import tarfile

with tarfile.open(sys.argv[1]) as archive:
    index = json.load(archive.extractfile("index.json"))
    descriptor, = index["manifests"]
    digest = descriptor["digest"].split(":", 1)[1]
    manifest = json.load(archive.extractfile(f"blobs/sha256/{digest}"))
    size = sum(layer["size"] for layer in manifest["layers"])
    print(f"{size} bytes ({size / 1024**2:.2f} MiB)")
    print("manifest", descriptor["digest"])
    print("config", manifest["config"]["digest"])
```

## Isolated ML fit

The same Linux/arm64 production image ran a seeded 10,000-row, 32-feature Ridge fit through the existing lazy training adapter. One CPU, one native thread, 1 GiB cgroup memory, no network, one warm-up fit and 100 measured fits. The handler returned all 10,000 training rows and R² above 0.99 every time. Lazy module imports took **59.25 MiB RSS**, peak process RSS was **236.74 MiB**, p50/p99 were **33.32/41.43 ms**, and throughput was **1,877 fits/min**. This isolates training, excluding queue admission, model publication and gateway input. The host attempt could not load the macOS SciPy binary. The reported timings come from the unmodified Linux image.

Load the OCI archive, use the image ID printed by `docker load`, save the Python block as `fit.py`, and override the application entrypoint for the fit.

```sh
docker load -i "$bench_dir/backend.tar"
docker run --rm -i --network none --read-only --tmpfs /tmp --cpus 1 --memory 1g \
  --cap-drop ALL --security-opt no-new-privileges -e PYTHONDONTWRITEBYTECODE=1 \
  -e OMP_NUM_THREADS=1 -e OPENBLAS_NUM_THREADS=1 -e MPLCONFIGDIR=/tmp/mpl \
  --entrypoint python "$image_id" - < "$bench_dir/fit.py"
```

```python
import math
import resource
import statistics
import time
from pathlib import Path

import numpy as np
import pyarrow as pa
from app.modules.ml_engine.engines.lazy import train_tabular
from app.modules.ml_engine.spec import ExecutionBudget, MLExecutionSpec, MLSecurityContext, MLTask

rss = next(line for line in Path("/proc/self/status").read_text().splitlines()
           if line.startswith("VmRSS:"))
print("lazy imports RSS MiB", int(rss.split()[1]) / 1024)
rng = np.random.default_rng(7)
features = {f"x{i}": rng.standard_normal(10000) for i in range(32)}
table = pa.table({**features, "y": features["x0"] + features["x1"]})
spec = MLExecutionSpec(task=MLTask.REGRESSION, algorithm="ridge",
                       input_sql="SELECT 1", target_column="y",
                       security=MLSecurityContext("fixture", "", role="reader"),
                       budget=ExecutionBudget(60, 10000, 16 * 1024**2))
times = []
for iteration in range(101):
    start = time.perf_counter()
    result = train_tabular(table, spec)
    elapsed = time.perf_counter() - start
    assert result.training_rows == 10000 and result.metrics["r2"] > 0.99
    if iteration:
        times.append(elapsed)
print("p50/p99 ms, fits/min", 1000*statistics.median(times),
      1000*sorted(times)[math.ceil(len(times)*0.99)-1], 60*len(times)/sum(times))
print("peak MiB (Linux)", resource.getrusage(resource.RUSAGE_SELF).ru_maxrss/1024)
```

Remove the temporary image by its ID after the run and delete the disposable benchmark directory. If using a dedicated buildx builder, remove that builder to discard its cache.
