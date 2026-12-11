# Engine benchmark

The query-history extractor read statements with the app's StarRocks lexer and
was removed with that grammar (W5 R11); no corpus was extracted. See
[WORKLOAD_INVENTORY](../../../../docs/architecture/native-engine/WORKLOAD_INVENTORY.md).

## Run the harness (S3)

No StarRocks baseline is run: the owner decided on 2026-11-30 that the engine
change needs no StarRocks tests. The harness is tooling for measuring the LakeSpace
engine later. `EnginePortExecutor` in [`runner.py`](runner.py) runs the same
cases directly through the Engine Port (`app.sql_frontend.engine`) as one
caller with one role, for any engine that implements the port.

The command below runs the BI cases in [`cases.py`](cases.py) through the normal
product path: the user signs in through `/auth/login` and every statement goes
through `POST /query/execute`, so the LakeSpace SQL frontend, the gateway and audit
apply. It needs a running LakeSpace backend, StarRocks and the policy store. It never starts,
stops or recreates containers. Check `docker compose ls` and `docker ps` first.

Prerequisites:

- The TPC-H lab database exists (`python -m tests.benchmark.tpch_lab.seed`
  prints its SQL; an administrator loads it once).
- A non-root LakeSpace user whose active role can `SELECT` from it. `root` is
  refused.

```sh
cd backend
LAKESPACE_BENCH_USER=<user> LAKESPACE_BENCH_PASSWORD=<password> \
uv run python -m tests.benchmark.engine.run_baseline \
    --role <active role> --concurrency 1,8,32,64 --duration-seconds 120 \
    --open-loop-rates 5,20 --out <output directory>
```

Without `LAKESPACE_BENCH_USER`, the `docker/.env` test principals are used
(`--principal steward`, the default, or `admin`). The password is never
printed or written. `LAKESPACE_API` (or `--api`) sets the API base URL.

The run has four phases: a serial reference pass, which is also the
best-effort cold sample; a warm-up pass; closed-loop runs at each concurrency;
and open-loop runs at each arrival rate. It refuses to start when the engine
query cache is on. The output directory gets `environment.json`,
`raw_results.jsonl`, `summary.json` and `report.md`. The report states
correctness first and is "not signed off"; see
[BASELINE.md](../../../../docs/architecture/native-engine/BASELINE.md).

## TPC-H on the gateway (W5 R14)

[`tpch_gateway.py`](tpch_gateway.py) measures the LakeSpace engine on TPC-H.
It generates the eight tables at a scale factor with DuckDB, starts a
gateway on the disposable catalog stack (`engine/catalog-stack`, Polaris and the
RustFS object store) and loads the tables into Iceberg with `CREATE TABLE ... AS SELECT`
from the generated Parquet. It then runs the 22 TPC-H queries through Flight
SQL, one session and one statement at a time: one cold pass, then warm passes.
The engine runs dbgen's query text with two spellings in LakeSpace's own form
(`DATE_PART(year, t)` for `EXTRACT(YEAR FROM t)`, `SUBSTRING(s, a, n)` for
`SUBSTRING(s FROM a FOR n)`), as TPC-H allows for minor syntax variants.
The same queries also run over the Parquet files as the gateway's static
tables. DuckDB answers every query over the same files.

Each result is compared under the query's written ORDER BY/LIMIT contract
(`CONTRACTS` in the script, checked against dbgen's query text at the start).
Rows may change places only among rows tied on the ORDER BY keys; rows of a
query without ORDER BY compare as a multiset, so a duplicate row counts as
often as it occurs; and at a LIMIT cut, rows tied on the keys may differ,
because SQL leaves open which of them survive. The report states each match's
order (`exact`, `ties_reordered`, `limit_boundary_tie` or `unordered`) and its
values: `exact`, or `within_tolerance` when a number equals DuckDB's only within
the tolerance (relative 1e-9, absolute 0.011). Tolerance is never reported as
exact equality.

CI's "Engine TPC-H SF1 benchmark (gateway, Iceberg)" job runs it on a release
build of the gateway and keeps the output as the `tpch-sf1-gateway` artifact.
To run it by hand, start the catalog stack (see its README; check
`docker compose ls` first) and build the gateway:

```sh
cd backend
LAKESPACE_GATEWAY_BIN=../engine/target/release/lakespace-gateway \
LAKESPACE_INSPECT_TEST_CATALOG=../engine/catalog-stack LAKESPACE_BENCH_PROFILE=release \
uv run --locked --with duckdb==1.1.3 python -m tests.benchmark.engine.tpch_gateway \
    --scale 1 --warm 5 --out <output directory>
```

The output directory gets `environment.json`, `raw_results.jsonl`,
`summary.json`, `report.md` and the gateway's audit log. The gateway's
configuration holds the stack's credentials; it is written to a private
temporary directory and removed after the run.

The run passes only when every table loads in full and both tracks run all 22
queries with one cold and `--warm` warm attempts (six by default), each
matching DuckDB. A load error, a query error (also on a warm attempt after a
good cold one), a mismatch, a missing track, query or attempt, or a run that
aborts part way exits 1. The report and the raw results are still written; the
report lists every failure first and marks the totals of an incomplete track
as partial. A green CI job therefore means a complete run, but read the
artifact for the numbers.
