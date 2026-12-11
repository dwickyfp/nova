# Architecture 01: SQL Dialect Engine

> Where LakeSpace SQL is parsed, how stages are resolved, and how storage secrets stay out of SQL.

## Architecture

The LakeSpace SQL dialect ([ADR-002](architecture/native-engine/ADR-002-lakespace-sql-dialect.md))
is parsed, bound and planned by the Rust `lakespace-sql` crate and executed by the
gateway (Flight SQL). The app has no SQL grammar (W5 R11): the central ANTLR
parser, the stage translator and the credential injector described in earlier
versions of this page were removed with StarRocks. [Architecture 13](arch-13-sql-frontend.md)
keeps the record of that frontend.

```text
SQL Workspace (run_worksheet) / MySQL proxy (QueryService)
  → caller's gateway session (identity assertion, one active role)
  → AnalyzeStatements: kind, effects, objects, worksheet admission
  → admission and confirmation → app-owned statements or gateway execution
  → redacted result + audit (lakespace_meta.audit_log)
```

The app keeps the boundary in `backend/app/sql_frontend/`: the Engine Port
(`engine/`, `current_engine()` returns `LakeSpaceEngine` over the gateway),
statement analysis through the caller's session, syntax-only analysis as the
service principal `svc_syntax` (`engine/syntax.py`), and statement effects and the
confirmation policy (`analysis/effects.py`). See
[STATEMENT_ANALYSIS.md](architecture/native-engine/STATEMENT_ANALYSIS.md) and
[01 — The SQL Pipeline](sql_docs/01-dialect-pipeline.md).

## Stages

A stage is a governed schema object of the engine (`CREATE STAGE`, `SHOW STAGES`,
`DESCRIBE STAGE`). The parser reads `@name[/path]`, where the name is an ordinary
one- to three-part object name, directly after `FROM` or `JOIN` and as the stage
of `COPY INTO`, `LIST`, `REMOVE`, `GET` and `PUT`. Strings and comments never
hold a stage reference, and in a statement that reads a stage `$1`, `$2`, ... are
columns by position.

```sql
SELECT $1, $2 FROM @landing/orders.csv (FORMAT => (TYPE = CSV HEADER = TRUE));
LIST @landing/2026/;
COPY INTO sales.public.orders FROM @landing/2026/ FORMAT = (TYPE = CSV HEADER = TRUE);
COPY INTO @exports/orders/ FROM (SELECT * FROM sales.public.orders) FORMAT = (TYPE = PARQUET);
```

The engine checks the caller's privilege on the stage (`READ` or `WRITE`) while
planning. Only after that check does the gateway issue a short-lived storage key
for that one stage and access, through STS `AssumeRole` as the database's
`stage_vendor` storage user (`lakespace-gateway/src/stage_vending.rs`). The key
stays in the gateway process; plans, responses and audit rows carry none.
External stages over an S3 connection are read-only. `FILES(...)` and storage URLs
are not LakeSpace SQL. The full stage reference is
[02 — Stage Queries](sql_docs/02-stage-queries.md).

## Integration Points

- The SQL Workspace (`POST /api/v1/query/execute`, `/explain`) runs scripts through
  `modules/query/worksheet.py`; the MySQL proxy and other app callers run
  `QueryService.execute`, which applies the app's regex guard first
  (`common/sql_guard.py`).
- ML training (`CREATE MODEL`) reads the gateway's `model` detail and runs the
  training query as the caller; `TABLE(PREDICT(...))`, `TABLE(FORECAST(...))` and
  the `AI_*` functions run on the gateway, which calls the app's internal ML and
  AI services.
- The Stage Manager runs stage statements in the caller's own gateway session
  (`modules/stages/gateway.py`).
- Assistant syntax checks use the syntax-only analysis and have no catalog or
  secret access.

## Configuration

The app reaches the gateway at `LAKESPACE_GATEWAY_LOCATION` (`grpc+tls`; plain
`grpc` only on loopback) and signs identity assertions with
`LAKESPACE_ASSERTION_SIGNING_KEY` / `LAKESPACE_ASSERTION_KEY_ID`. Stage
credentials are configured on the gateway per database (`stage_vendor`); account
connections hold secret references, never values. No SQL grammar is generated
or committed in the app.

For the analysis contract see [STATEMENT_ANALYSIS.md](architecture/native-engine/STATEMENT_ANALYSIS.md),
for the grammar see [the grammar reference](architecture/native-engine/grammar/README.md),
and for the migration record see [the migration report](benchmarks/sql-frontend-migration.md).
