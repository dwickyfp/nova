# Spark Connect M7-S0: protocol spike and go/no-go

Status: spike complete, recommendation **go** for M7a after W5, on the
conditions below. Spark Connect is outside the product path: no product
surface calls it until M8a.

Owner decisions this follows (2026-12-04, roadmap delta spec v2.1): K1
(internal notebooks only; `spark.sql()` is the LakeSpace dialect, no Spark SQL
parser), K4 (the spike takes no W5 capacity), K5 (a Spark JVM only in a
scheduled or manual CI job). No feature flag: what is not served is
`LAKESPACE_FEATURE_UNSUPPORTED`.

## What S0 built

Spark Connect is another client protocol of `lakespace-gateway`, served on the
Flight SQL address with the same TLS, drain and shutdown. There is no second
engine, sign-in, catalog or policy path.

| Part | Where | What |
|---|---|---|
| Protocol pin | `engine/crates/lakespace-spark-connect/proto/` | The ten `spark/connect/*.proto` files of tag `v4.3.0` (commit `98bc0212c947`), byte for byte, with SHA-256 digests in `PINNED.tsv`. Generated at build time with `protox` and `tonic-prost-build`, so no `protoc` is needed. A test fails on any drift. |
| Client line | `check_client` | A client that says it is another Spark line (`spark/3.5`, `spark/4.2`) is refused with a hint to install `pyspark-client==4.3.0` (SP-025, first half). |
| Plan translation | `translate` | A Spark plan becomes a typed LakeSpace statement (the sqlparser AST the LakeSpace parser produces), never SQL text. Each operator wraps its input in a derived table, so operators apply in Spark's order. Literals are bound values under an explicit `CAST` of their Spark type, so `int_col > 1.5` keeps `1.5`. Bounds: 32 nested relations, 4096 nodes, 1024 literals. |
| Names | `identifier` | Spark `catalog.database.table` is LakeSpace `database.schema.table`. Unquoted parts fold to lowercase; backticked parts are NFC-normalized quoted identifiers. At most three parts; a column is one part. |
| Execution | `lakespace-gateway/src/spark.rs` | The statement runs through `LakeSpaceSession::execute_statement_stream`: the admission validator, the active role's row filters and masks, the workload pool, the query record, cancellation and audit, as a Flight SQL statement. |
| Session binding | `spark.rs` | The first call of a Spark session verifies the identity assertion once (its `jti` is spent) and opens a gateway session with the asserted principal and fixed role. Later calls of that Spark session are bound by the token's SHA-256 under one lock, so two first calls cannot both spend it. The gateway session ID is the server-side session ID. |
| Results | `types`, `results` | Schema first, then Arrow IPC batches of at most 4 MiB with `start_offset`, then `ResultComplete`. Types map only where Spark has the same type; anything else is refused before a row is sent, naming the column. |
| Errors | `error` | Each status keeps the `lakespace-*` metadata and adds the `google.rpc.ErrorInfo` the client raises: `errorClass` is the LakeSpace code, `classes` the Spark exception (`AnalysisException`, `UnsupportedOperationException`, `InvalidPlanInput`, `ArithmeticException`). No stack trace, plan or value is added. |
| Audit | `audit.rs` | A `spark_operation` record per operation with `protocol`, `operation_id`, `plan_digest` (SHA-256 of the plan) and `query_id`; a refused plan is a `statement` record with outcome `refused`. No token, plan text or value. |

`LakeSpaceSession::execute_statement_stream` is the one change to `lakespace-sql`: the
same path as `execute_stream_with`, after parsing.

## Capability matrix (SP-024, part)

The pinned protocol has about 60 relation kinds, 22 expression kinds, 18
commands and the Catalog API. S0 serves:

| RPC | Served | Refused (`LAKESPACE_FEATURE_UNSUPPORTED` unless noted) |
|---|---|---|
| `ExecutePlan` | Relations `Read` (named table), `Project`, `Filter`, `Limit` | Every other relation (`Aggregate`, `Sort`, `Join`, `SetOp`, `ShowString`, `ToDF`, `WithColumns`, `LocalRelation`, `Range`, `SQL`, `SubqueryAlias`, ...), every command (`SqlCommand` for `spark.sql()`, writes, streaming, ML), compressed plans, table options, streaming reads |
| Expressions | Column (one part, own DataFrame), typed literals (boolean, short, int, long, float, double, exact decimal, string, binary, date, timestamp, timestamp_ntz, null), `==`, `!=`, `<`, `<=`, `>`, `>=`, `<=>`, `and`, `or`, `not`, `isNull`, `isNotNull`, `isin`, `alias`, `*` in a select | Arithmetic and every other function, `expr()`/`selectExpr` text, casts, UDFs, `DISTINCT` aggregates, struct fields, metadata columns, a column of another DataFrame (refused, never bound by name) |
| `AnalyzePlan` | `schema`, `treeString`, `explain` (simple: LakeSpace's logical plan, without policy expressions), `sparkVersion`, `isLocal`, `isStreaming` | Other explain modes, `inputFiles`, `sameSemantics`, `semanticHash`, `persist`, `getStorageLevel`, `jsonToDDL`, `ddlParse` |
| `Config` | Reads of the keys the client uses (time zone, compression, Arrow and display settings), `getAll` by prefix | `set`, `unset`; a `get` of an unknown key |
| `Interrupt` | All, by tag, by operation ID, for the session's own operations | Nothing else |
| `ReleaseExecute`, `ReleaseSession` | Served (responses are not kept; releasing a session closes it) | |
| `ReattachExecute`, `AddArtifacts`, `ArtifactStatus`, `FetchErrorDetails`, `CloneSession`, `GetStatus` | | All |

Result types: Spark `byte`/`short`/`integer`/`long`, `float`/`double`,
`decimal(p≤38, s≥0)`, `string`, `binary`, `date`, `timestamp`,
`timestamp_ntz`, `void`. Refused: unsigned integers, half floats,
nanosecond timestamps (Iceberg v3 `timestamp_ns`), times, intervals,
`decimal256`, nested and extension types.

## Evidence

All on commit of this change, macOS arm64, toolchain from
`rust-toolchain.toml`, Spark Connect client `pyspark-client 4.3.0` (Python
3.12, no JVM).

| Check | Result | Covers |
|---|---|---|
| `cargo test -p lakespace-spark-connect` | 27 passed (31 in `lakespace-gateway` lib, 38 in its `it` binary with 42 stack-only tests ignored, 276 in `lakespace-sql`: all pass) | pin drift, client line, names, types, wire batches, config, errors, translation through a `LakeSpaceSession` (order, literals, decimals, null safety, cross-DataFrame refusal, limits) |
| `cargo test -p lakespace-sql typed_statements_pass_the_same_validator` | passed | a typed statement with a clause LakeSpace refuses in text is refused before planning |
| `cargo test -p lakespace-gateway --test it -- spark_connect` (binary, generated Rust client) | passed | SP-001 (schema, rows under row filter and mask, `ResultComplete`, empty result), SP-002 (no plan, 40-deep plan, 64-deep plan stopped by the decoder, unserved relation and command), SP-019 (no token, another token on the session, another `user_id`, another Spark line, spent assertion on a new session, stale server-side session ID, released session), duplicate operation ID refused and a failed operation's ID reusable, Config, AnalyzePlan, Interrupt, audit fields, no JWS in audit |
| `... --ignored spark_connect_reads_iceberg_v3_under_the_policy` (catalog stack: Polaris, MinIO, PostgreSQL) | passed | SP-001 over an Iceberg v3 table read with vended credentials as the planner principal, filter and mask applied |
| `engine/scripts/spark-connect-client-check.py` (official PySpark, Parquet) | 20/20 checks | `spark.version`, `df.columns`, `collect`, 3-part names, `toPandas`, `printSchema`, `explain` without policy, `or`/`isin`, `limit`, empty result, `AnalysisException` for a denied table, `UnsupportedOperationException` with `LAKESPACE_FEATURE_UNSUPPORTED` for `spark.sql`, `groupBy`, `selectExpr`, `range`, `conf.set`; wrong `user_id`; audit |
| Official PySpark over Iceberg v3 (same table as above) | passed | `struct<id:bigint,region:string,qty:int>`, rows `[(4, 'north', None)]`, `toPandas` 2 rows all `north`, `qty` all null, 3 audit records |

Defects found and fixed during the spike, each with a regression test:

1. PySpark sends `isNull`/`isNotNull` in camel case; Spark resolves function
   names without case. Names are now matched without case.
2. Literals were typed by their context (`int_col > 1.5` became `> 1`). Each
   literal is now bound under a `CAST` to its own Spark type.
3. A plan deeper than the protobuf decoder's recursion limit (100 nested
   messages: between 40 and 64 nested filters) is refused by the decoder with `Internal` and no Spark detail,
   before LakeSpace reads it. The gateway keeps serving; the client sees a
   generic error. Recorded as a known limit (below).
4. Planning recursion overflows a 2 MiB test thread in debug builds; tests
   now run on the gateway's 16 MiB runtime stack, as the process does.
5. An operation that failed before its rows kept its ID, so the client's
   retry of a retryable refusal (a full pool) with the same operation ID got
   `LAKESPACE_OBJECT_EXISTS`. A failed operation now releases its ID.
6. Another token presented on a bound Spark session was refused without an
   audit record. It is now audited (`sign_in`, `refused`,
   `spark_session_bound`) without being verified or spent.

## Risks

| Risk | Evidence | Mitigation in M7 |
|---|---|---|
| Protocol drift | Spark changes `relations.proto`/`expressions.proto` in minor releases (`SqlCommand.sql` is deprecated in 4.x in favour of a `SQL` relation). | One pinned client line per LakeSpace release; upgrades as their own PR with the digest table and SP-025. Refuse other lines by `client_type`. |
| Two semantics for one expression | The DataFrame API promises Spark semantics, the LakeSpace session runs LakeSpace (ADR-002) semantics. Known gaps already: float `-0.0` vs `0.0` and NaN ordering (Arrow total order), integer overflow and `/` (Spark returns null or double, ANSI mode raises), string comparison collation, case of quoted names. | S0 serves only comparisons and null tests whose results agree. M7a advertises a function only after a differential run against the Spark golden oracle (K5); the rest stays refused. |
| Name binding | Spark binds a column to its DataFrame by `plan_id`; binding by name can pick a column of another DataFrame after a join. | S0 refuses any column of another DataFrame. M7a needs plan-id binding in the typed IR before `Join`. |
| Session binding | The PySpark token is static for the client's life; the assertion lives 60 s and is spent once. | The binding outlives the assertion only as long as the gateway session (`session_ttl_secs`). M8a must re-assert with a new Spark session on expiry; the client sees `FAILED_PRECONDITION` "start a new Spark session". |
| Decoder limit | Item 3 above. | M7a: a tonic layer that maps decode failures to `InvalidPlanInput` with a LakeSpace code. |
| Results not resumable | `ReattachExecute` is refused; a dropped stream loses the operation. | M7a/b: the operation map in `gateway_queries` with a response cursor, or SP-021 declared unsupported. |
| `show()` and `count()` | Both are relations S0 refuses (`ShowString`, `Aggregate`), and they are the most common notebook calls. | First items of M7a. |

## Estimates (calibrated)

S0 took the protocol, session binding, result encoding, error mapping and
audit from zero to tested in under the 3-week timebox, with one integration
test binary and no new service. It removes about 2 engineer-weeks from M7a.

| Milestone | Roadmap | Calibrated | Main work left |
|---|---|---|---|
| M7a read | 10-16 eng-weeks | **10-14** | typed IR with plan-id binding; `ShowString`, `Aggregate`, `Sort`, `Join`, `SetOp`, `Offset`, `ToDF`, `WithColumns`, `Drop`, `Deduplicate`, `SubqueryAlias`, `LocalRelation` (bounded); `SqlCommand` and the `SQL` relation in the LakeSpace dialect; Catalog API; temp views; operation map in `gateway_queries` (a metadata migration); decoder-error mapping; differential function profile (`datafusion-spark` pinned to DataFusion 56) with the scheduled Spark oracle job; SNB-01..04 overhead budget |
| M7b write | 4-6 eng-weeks | **4-6** | `writeTo().append()` through the write planner and intents; operation ID to intent (attach on a lost response); explicit refusal of other writer options |

## Proposed ADR

See [ADR-004: Spark Connect on the LakeSpace gateway](ADR-004-spark-connect.md)
(proposed).

## Go/no-go

**Go**, after W5, on these conditions:

1. M7a keeps one protocol pin per release and refuses other client lines.
2. A Spark function is advertised only after it matches the Spark oracle;
   S0's "refuse what is not proven" rule stays.
3. Column binding by plan ID lands before `Join`.
4. The overhead budget against native SQL is set from the first SNB run, as
   the roadmap requires.

No-go triggers to watch: the oracle job showing that common notebook
expressions (arithmetic, casts, string functions) cannot be made to agree
without a second expression engine, or protocol drift across two Spark
minor releases that changes the plan messages S0 relies on.
