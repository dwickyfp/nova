# Engine workload corpus and benchmark

Tools for Phase C1 of [ADR-001](../../../../docs/architecture/native-engine/ADR-001-engine-strategy.md).
This page covers the query-history extractor (S2). The inventory it feeds is
[WORKLOAD_INVENTORY](../../../../docs/architecture/native-engine/WORKLOAD_INVENTORY.md).

## Run the query-history extractor

The extractor reads LakeSpace query history from PostgreSQL, read-only, and writes a
redacted corpus. Run it on the host that runs the LakeSpace backend, from a checkout
that contains this folder (the main checkout once this change is merged):

```sh
cd backend
uv run python -m tests.benchmark.engine.extract_corpus \
    --principal <an administrator user name> \
    --out <output directory>
```

- `--principal` is the actor recorded on the read transaction. Use an existing
  LakeSpace user with the `ACCOUNTADMIN` role (change it with `--role`). No password is
  needed or used: the actor context is what lets row-level security return
  every user's query events.
- `--since 2026-06-01` limits the history to events on or after a date.
- `--max-rows` caps the number of history rows read (default 500,000).

It prints one line: rows read, rows kept, distinct shapes and dropped rows by
reason.

### What it reads

Settings, by name only. The process reads them from the environment or from
`backend/.env`, the same values the web process uses:

| Setting | Purpose |
|---|---|
| `LAKESPACE_METADATA_HOST`, `LAKESPACE_METADATA_HOSTADDR`, `LAKESPACE_METADATA_PORT` | Where PostgreSQL is |
| `LAKESPACE_METADATA_SSLROOTCERT` | Path of the TLS root certificate file |
| `LAKESPACE_METADATA_PASSWORDS_FILE` or `LAKESPACE_METADATA_PASSWORDS` | Workload login passwords; only the `nova_meta_web` entry is used |
| `LAKESPACE_METADATA_SCHEMA_VERSION`, `LAKESPACE_METADATA_EPOCH` | The schema and epoch the process must match before it reads anything |
| Other `LAKESPACE_METADATA_*` pool and timeout settings | Optional; defaults apply |

Files: the TLS root certificate and the password file named by those settings.

Database access: one `READ ONLY` transaction per page of 5,000 rows, as the
`nova_meta_web` workload login, on `nova_meta.audit_log` rows with
`event_type = 'query'`. Five columns only: `sql_text`, `status`,
`duration_ms`, `file_id` and `event_time`. It never reads user names, roles,
session ids, client addresses, error messages or rewritten SQL, and it writes
nothing to the database.

### What it writes

Two files in `--out`; the directory is created if needed:

- `corpus.jsonl`: one redacted query shape per line, with its workload class,
  statement kind, execution, error and refusal counts, worksheet count,
  p50/p95/max history duration, first and last month, table names and the
  redacted `sql`.
- `summary.json`: rows read, kept and dropped by reason, the time window
  (months), and per-class shares and history p50/p95.

Every string, number, binary and date literal becomes `?s`, `?n` or `?b`, and
IN-lists become `?list`. Comments and optimizer hints are removed. Only the
counts after `LIMIT` and `OFFSET` remain. A statement that may contain a
credential, or that the lexer cannot read, is dropped and only counted. Times
are reduced to the month, and `file_id` only to whether the query came from a
worksheet.

### Verify the output before sharing it

```sh
cd backend
uv run python -m tests.benchmark.engine.verify_corpus <output directory> \
    --forbid <file with one user name per line>
```

The check fails (exit status 1) when:

- a corpus record has a field other than the expected ones, such as a user
  name or session id column;
- a redacted `sql` still contains a literal value;
- any text looks like an IPv4 or IPv6 address, an e-mail address, a UUID, a long
  hexadecimal token (such as a session id) or a JWT;
- any text contains a word from the `--forbid` file. Put the deployment's user
  names there, for example from the Users page; matching ignores case.

Findings are printed as a line number, shape id and kind, never the matched
text. Also skim `corpus.jsonl`: table and column names are kept because the
benchmark needs them. If a name is itself sensitive, delete that line.

After a clean check, share the two files. They go under
`docs/architecture/native-engine/corpus/`.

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
gateway on the disposable catalog stack (`engine/catalog-stack`, Polaris and
MinIO) and loads the tables into Iceberg with `CREATE TABLE ... AS SELECT`
from the generated Parquet. It then runs the 22 TPC-H queries through Flight
SQL, one session and one statement at a time: one cold pass, then warm passes.
The engine runs dbgen's query text with two spellings in LakeSpace's own form
(`DATE_PART(year, t)` for `EXTRACT(YEAR FROM t)`, `SUBSTRING(s, a, n)` for
`SUBSTRING(s FROM a FOR n)`), as TPC-H allows for minor syntax variants.
The same queries also run over the Parquet files as the gateway's static
tables. DuckDB answers every query over the same files, and each result is
recorded as a match, a match with rows tied on the sort keys in another order,
a mismatch or an error.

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
temporary directory and removed after the run. The script exits 1 when a load
fails or a result differs from DuckDB. A query the engine refuses is reported
as an error with its message.
