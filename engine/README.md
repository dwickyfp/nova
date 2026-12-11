# LakeSpace engine

The Rust workspace for LakeSpace's own analytical engine and SQL layer
([ADR-001](../docs/architecture/native-engine/ADR-001-engine-strategy.md) Q1,
Q12, Q13) and the LakeSpace SQL dialect
([ADR-002](../docs/architecture/native-engine/ADR-002-lakespace-sql-dialect.md)).

Nothing here is in the product path. StarRocks stays the only product engine,
and `backend/app/sql_frontend/` stays the owner of today's SQL, until a later
ADR approves a cutover.

## Crates

| Crate | Owns |
|---|---|
| `lakespace-sql` | The LakeSpace SQL frontend: error catalog, `LakeSpaceDialect`, `LakeSpaceParser` and the LakeSpace AST, the admission validator, the feature registry, the canonical function registry and `LakeSpaceSession`, which plans validated queries with DataFusion through the LakeSpace planner hooks |
| `lakespace-iceberg` | Iceberg scan: pins a snapshot, plans row-group-aligned ranges with filter pruning, the distributed scan exec (deletion vectors, position/equality deletes, row lineage), Ballista codecs, per-process storage profiles (plans carry profile names, never credentials) and REST catalog resolution |
| `lakespace-iceberg-write` | LakeSpace-internal Iceberg writes on iceberg-rust core types: snapshot producer, REST commit with outcome classification, durable intents, transaction coordinator (UNKNOWN_COMMIT reconciliation, recovery, orphan cleanup), distributed INSERT through Ballista, INSERT OVERWRITE, copy-on-write and merge-on-read DELETE/UPDATE (v3 deletion vectors, v2 position deletes), row lineage, binpack and sort (clustering) compaction (in process or on Ballista executors), manifest rewrite, delete-file compaction, row TTL, NDV statistics refresh (theta sketches in Puffin), table health (file sizes, deletes, manifests, planning time, snapshots, stream lag, recommended maintenance), the effective maintenance policy (Polaris policies within LakeSpace safety floors), a durable maintenance scheduler (fenced leases, deduplication, compute-pool quotas, bounded lock waits so a stalled process blocks no other), the maintenance service behind the maintenance statements (actions as jobs, dry runs, a policy-bound job runner, health rows, history), change publication for change-tracked tables (event files and appended-file records behind a digest in the snapshot summary, refused commits without a record, a fail-closed change reader with stale and broken-source detection; M5-001/002; snapshot expiry keeps every stream's offset and later history), with a chaos gate that runs all of it at once beside LakeSpace and external writers and pinned long queries, under lost responses, dropped requests, races and hung committers (M4-010). Partitioned tables with any single-column transform (identity, bucket, truncate, year, month, day, hour), written into the default spec |
| `lakespace-gateway` | Client protocols over `LakeSpaceSession` (ADR-003 D2): the Flight SQL endpoint and the `lakespace-gateway` process. Sign-in through an `Authenticator`, opaque expiring bearer tokens, one session per sign-in with one active role, prepared statements, streamed results read once by their own session, catalog listings scoped to the active role, Iceberg catalogs as databases with table DDL behind a privilege check, each table recorded in the engine object catalog (owner, comment, retention, dropped tables' metadata files) that `SHOW` reads, views with invoker rights recorded there and bound to their sources by object ID, `CREATE SCHEMA` and `DROP SCHEMA [RESTRICT | CASCADE]` with the schema's owner, comment and retention recorded, streams on change-tracked tables (bound to the source by object ID and table UUID, read under the source's policy without moving the offset, kept from snapshot expiry, `SHOW STREAMS` with state and lag; migration 0016; an `INSERT` that reads a stream consumes it, moving the offset once after a verified commit through fenced batches that a later statement resolves after a crash or an unknown outcome; migration 0017), `INSERT [OVERWRITE] INTO` with `VALUES` or a query through the transaction coordinator, under the `insert` and `delete` privileges and the inserting role's read policy (one snapshot, a `rows_inserted` count), and LakeSpace errors as gRPC statuses with `lakespace-*` metadata. Spark Connect for internal notebooks (M7-S0, see below) is served on the same address. MySQL wire stays in the 4406 proxy, which reaches the gateway over Flight SQL (ADR-003 addendum). See "Run the gateway" below. Autocommit `UPDATE` and `DELETE` on one table, without subqueries or with `UPDATE ... FROM` / `DELETE ... USING` joins read once and applied by whole-row value, under the `update`/`delete` privilege and unfiltered, unmasked read access, pinned to the bound table version and verified by query ID like `MERGE`. Explicit Flight SQL transactions support `INSERT` with `VALUES` or a query, `UPDATE`, `DELETE` and equality-key `MERGE` on one managed target (each statement sees the earlier ones; `COMMIT` publishes one snapshot of the pinned version), or one direct stream-consuming INSERT. Not yet: `INSERT OVERWRITE` that reads a stream, conditional `MERGE` actions, the PostgreSQL policy and user stores |
| `lakespace-spark-connect` | Spark Connect for LakeSpace (M7-S0): the Spark 4.3.0 protocol, vendored and pinned (`proto/PINNED.tsv`, generated at build time without `protoc`), and what needs no session: a plan as a typed LakeSpace statement with bound values (`spark.table`, `select`, `filter`, `limit`, comparisons, `and`/`or`/`not`, null tests, `isin`, aliases, typed literals), Spark multipart names as LakeSpace names, LakeSpace result types as Spark types and Arrow batches, the settings the client reads, and LakeSpace errors as the client's exceptions. Everything else is `LAKESPACE_FEATURE_UNSUPPORTED`. `lakespace-gateway` serves it. Not yet: `spark.sql()` in the LakeSpace dialect, joins, aggregates, sorts, the Catalog API, writes, reattach (M7a/M7b) |
| `lakespace-policy` | The LakeSpace policy engine (ADR-003 D1) as the planner's `PolicyProvider`: loads roles, role grants, privileges, and row access and masking policies from LakeSpace governance statements or from the PostgreSQL policy store as `lakespace-gateway` reads it (`Governance::from_store`), compiles each policy branch through the LakeSpace planner, and answers table policies, role activation and the store revision. It also answers DDL privileges (`may`) from grants and object ownership, and serves `lakespace-gateway` when its configuration names a `governance` script |
| `lakespace-dr` | Recovery drills on the single-host catalog stack (M6-005): the `lakespace-dr` operator tool takes a quiesced, snapshot-consistent checkpoint (engine and catalog database dumps, table file inventory checked against storage, unfinished writes and stream offsets), restores it into scratch databases only and verifies it, or holds it in `SAFE_HOLD` with reasons. See "Run a recovery drill" below |
| `lakespace-migrate` | Table migration from StarRocks to LakeSpace Iceberg v3 tables (ADR-003 D4), without running StarRocks: the `lakespace-migrate` operator tool reads an export (each table's `SHOW CREATE TABLE` text and its rows as Parquet), maps every column to a LakeSpace type exactly or reports a decision, loads each table into its empty Iceberg v3 target once and repeatably, and verifies each migrated table: Iceberg format 3, the mapped columns, the export's row count and an order-independent content digest equal to the target's, read with LakeSpace's scan. See "Migrate a table" below |
| `lakespace-testkit` | Dev-only test support: Iceberg Java fixture manifests, the canonical row form shared with the Java reference reader, in-process Ballista clusters, distribution and secret-leak checks, Polaris + object store test stack access |

The workspace keeps a few modular crates and adds one only when it owns a
distinct contract.

## Run the gateway

`lakespace-gateway --config <file>` serves Flight SQL with the tables and policy
in one JSON file, kept outside Git with the deployment's other files:

```json
{
  "listen": "127.0.0.1:32010",
  "tls": {"cert": "/run/lakespace/gateway.crt", "key": "/run/lakespace/gateway.key"},
  "session_ttl_secs": 3600,
  "metrics_listen": "127.0.0.1:9464",
  "tables": [{"name": "lakespace.public.emp", "parquet": "/data/emp"}],
  "databases": [{"name": "lake", "iceberg": {
      "uri": "https://polaris:8181/api/catalog", "warehouse": "lake",
      "credential": "<client_id>:<client_secret>", "lake_root": "s3://lake/warehouse",
      "storage": {"s3.region": "us-east-1"},
      "ddl_credential": "<client_id>:<client_secret>",
      "maintenance_credential": "<client_id>:<client_secret>",
      "engine_db": "host=pg dbname=lakespace_engine user=lakespace_engine password=<secret>",
      "stage_vendor": {"sts_endpoint": "https://sts.example", "access_key_id": "lakespace_stage_vendor",
                       "secret_key": {"file": "/run/lakespace/stage-vendor.secret"}}}}],
  "assertion_keys": {"app-2026-12": "<standard base64 Ed25519 public key>"},
  "policy_store": {"db": "host=meta dbname=lakespace_control user=lakespace_meta_engine password=<secret> sslmode=verify-full sslrootcert=/run/lakespace/meta-ca.crt",
                   "epoch": "<metadata epoch>", "reconcile_secs": 60},
  "pools": [{"name": "default", "max_concurrent": 16, "queue_len": 64, "queue_timeout_ms": 30000,
             "memory_bytes": 2147483648, "spill_bytes": 17179869184},
            {"name": "etl", "max_concurrent": 2, "memory_bytes": 8589934592,
             "spill_bytes": 68719476736, "statement_timeout_ms": 3600000}],
  "coordinator": {"db": "host=pg dbname=lakespace_engine user=lakespace_engine_app password=<secret>",
                  "name": "gw-1", "heartbeat_secs": 5, "retain_days": 7},
  "drain_secs": 30,
  "users": [{"name": "alice", "roles": ["analyst"]},
            {"name": "refresher", "kind": "service", "purposes": ["refresh"], "roles": ["analyst"],
             "pool": "etl"}],
  "roles": [{"name": "analyst", "grants": [{"table": "lakespace.public.emp",
             "row_filter": "dept = 'eng'", "masks": {"salary": "NULL"}}]},
            {"name": "builder", "grants": [{"table": "lake.sales.orders"}],
             "privileges": [{"privilege": "create", "on": "lake.sales"},
                            {"privilege": "ownership", "on": "lake.sales.orders"}]},
            {"name": "operator", "grants": [{"table": "lake.sales.orders"}],
             "privileges": [{"privilege": "alter", "on": "lake.sales.orders"}]}]
}
```

- `tls` is required unless `listen` is a loopback address.
- A table is read only through a grant. A role with no grant on a table is
  refused (`LAKESPACE_PERMISSION_DENIED`), and a table name is resolved to
  `database.schema.table` before its policy is looked up. Row filters and
  masks are SQL over the table's columns. One that does not compile stops
  the process before it listens, as does any unknown setting: there is no
  setting that turns policy off.
- `governance` names a LakeSpace governance script instead: roles, role and
  privilege grants, and row access and masking policies.
  It is refused beside `policy_store`, which is then the only source of
  grants: roles keep only names, for service principals, and users have no
  roles in the file (`docs/architecture/native-engine/POLICY_STORE.md`).
  The `lakespace-policy` engine then answers every read, role activation and DDL
  check, `roles` and each user's `roles` stay empty, and a user's
  `default_role` must be granted to it in the script. A script that does not
  load or whose policies do not compile stops the process before it listens.
- Clients sign in with an identity assertion
  (`docs/architecture/native-engine/IDENTITY_ASSERTION.md`) in the
  handshake's `authorization: LakeSpace-Assertion <jws>` header, verified with
  the key its `kid` names in `assertion_keys`. The session's role is the
  asserted one and `USE ROLE` is refused. A refusal is always
  `Unauthenticated` "invalid identity assertion"; the reason goes to the
  audit record.
- Spark Connect (M7-S0, for internal notebooks only) is served on the same
  address, TLS and drain as Flight SQL. The official PySpark client
  (`pyspark-client==4.3.0`) connects with
  `sc://<host>:<port>/;token=<assertion jws>;user_id=<principal>`; on a
  loopback address without TLS the host must be `localhost`. The first call
  of a Spark session verifies the assertion once and opens a gateway session
  with its role; later calls of that Spark session carry the same token and
  are bound to it by its digest. Another token, a missing one, a `user_id`
  other than the principal, or a client of another Spark line is refused.
  Without `assertion_keys` every Spark Connect call is refused. What is
  served and refused: `docs/architecture/native-engine/SPARK_CONNECT_S0.md`.
- Audit: one JSON object per line on stderr after `lakespace-gateway audit: `,
  for each sign-in, statement and session close. Fields: `ts_ms`, `event`
  (`sign_in`, `statement`, `session_closed`, and `spark_operation` for a
  Spark Connect operation), `outcome` (a statement stopped
  before its rows were read is `cancelled`, with its `reason`), and where they
  apply `principal`, `role`, `session` (a random session ID, not the
  token), `lakespace_session`, `scv` and `purpose` (from the assertion),
  `method` (`basic` or `assertion`), `query_id`, `code` and `sqlstate` of a
  failed statement, `duration_ms`, `pool` (the session's workload pool),
  `reason`, `kid` and `jti` of a
  refused assertion, and for Spark Connect `protocol` (`spark_connect`),
  `operation_id` (the client's operation ID) and `plan_digest` (SHA-256 of
  the plan as sent), and `statement_text`, a statement's literal-free text
  (every value `?`; absent when the audit does not show the statement). A
  record never holds a password, a token, an assertion, a statement's text as
  written or a value it reads or writes.
- `metrics_listen` serves Prometheus metrics at `GET /metrics` (text format
  0.0.4): `lakespace_gateway_statements_total{role,outcome}`,
  `lakespace_gateway_statement_errors_total{role,code}`, the latency histogram
  `lakespace_gateway_statement_seconds{role}` (until the result is ready to
  read), `lakespace_gateway_sign_ins_total{method,outcome}` and
  `lakespace_gateway_sessions_active`,
  `lakespace_gateway_statements_cancelled_total{reason}`, and per workload pool
  `lakespace_gateway_pool_running{pool}`, `lakespace_gateway_pool_queued{pool}`,
  `lakespace_gateway_pool_rejected_total{pool,reason}` (`queue_full`,
  `queue_timeout`), `lakespace_gateway_pool_timeouts_total{pool}`,
  `lakespace_gateway_pool_memory_bytes{pool}` and
  `lakespace_gateway_pool_spill_bytes{pool}`. Labels are roles, error codes,
  methods, outcomes and pools only. The endpoint has no authentication, so only a loopback
  address is accepted; scrape it through the host. Without the setting, no
  metrics endpoint listens.
- `users` are the principals: `kind` is `user` (default) or `service`,
  `enabled` defaults to true, and a service names the `purposes` its
  assertions may carry. For tests a user may also have `salt`,
  `password_sha256` (hex `SHA-256(salt || password)`) and `default_role`
  for Basic sign-in. A disabled principal signs in neither way.
- `tables` are Parquet files or directories (`parquet`) under their full
  name. A database in `databases` is one Iceberg catalog: its top-level
  namespaces are its schemas and their tables are its tables, found in the
  catalog when a query names them, so a table created anywhere is readable
  once a role is granted it. A listing shows only granted tables. The
  gateway reads them as one read-only catalog principal with vended,
  table-scoped storage credentials: the file holds the catalog credential
  and no storage key (`storage` takes only `s3.region`, `s3.endpoint` and
  `s3.path-style-access`). Each query binds the table's current snapshot
  and current columns. A row filter or mask is compiled at gateway start
  or when first used, and bound to the columns it reads by name and
  Iceberg field ID. Other column changes do not affect it. A scan where a
  bound column was renamed, dropped or re-added is refused
  (`LAKESPACE_PERMISSION_DENIED`), so a policy never moves onto another column,
  and LakeSpace's `ALTER TABLE` refuses to rename, drop or retype a bound
  column (`LAKESPACE_DEPENDENT_OBJECTS`). `AT` and `BEFORE` read earlier
  snapshots under the same policy; a point the table no longer holds is
  `LAKESPACE_SNAPSHOT_EXPIRED`. With gateway query records, `QUERY => 'id'`
  selects the snapshot of that table in a completed query. A query can
  see its caller's own records, or all records under `accountadmin`.
  [Native query grammar](../docs/architecture/native-engine/grammar/query.md).
- Table DDL (`CREATE`/`ALTER`/`DROP TABLE` in a catalog database) needs
  `ddl_credential`, the catalog principal it is sent as, and `engine_db`,
  the engine database whose commit gate `ALTER TABLE` takes so a schema
  change never races a data commit, and whose object catalog records each
  table's owner (the creating role), `COMMENT`, `RETENTION` and, after
  `DROP`, its last metadata file, which `UNDROP TABLE [RENAME TO]`
  registers again while its `RETENTION` lasts (1 day without one); they come
  together. Each table is created at its own location under `lake_root`. A table created
  outside LakeSpace is recorded on its first DDL statement, with no owner. A role's
  `privileges` grant `create` on a database (`CREATE SCHEMA`) or on
  `database.schema`, `drop` or `ownership` on a schema or a table, and
  `alter`, `insert`, `update` or `delete` on a table; the schema or table may not
  exist yet. `INSERT` needs `insert` on the table (or `ownership`), and
  `INSERT OVERWRITE` also needs `delete`. Everything else is
  refused (`LAKESPACE_PERMISSION_DENIED`) before the catalog is contacted. A
  database without `ddl_credential` takes no DDL.
- `internal_catalog` lets `CREATE DATABASE d` make internal databases
  ([DDL grammar §2](../docs/architecture/native-engine/grammar/ddl.md)):
  `template` names a configured database whose catalog address, storage
  settings and principals each new database uses; `management_uri` and
  `admin_credential` (`id:secret` of a Polaris principal with
  `service_admin`) make its Polaris catalog, `<catalog_prefix>d` (default
  `lakespace_`), at `<lake_root>/d` with `storage_config` (without
  `allowedLocations`); `catalog_roles` gives each principal role its catalog
  role and privileges there. `lake_root` may not overlap a configured
  database's. The databases are recorded in `lakespace_engine.internal_databases`
  (migration `0037_internal_databases.sql`) and served by every gateway.
- Native `MERGE INTO` supports equality keys joined by `AND`, one unconditional
  matched update or delete, and one unconditional unmatched insert. The caller
  needs unfiltered, unmasked read access to the target and the privilege for
  each action. The source table or query uses the caller's filters and masks.
  Qualify source and target key columns. Each updated or inserted value must
  name a source column of the target type. Explicit inserts supply every
  target column. `UPDATE ALL BY NAME` and `INSERT ALL BY NAME` bind source
  columns to target columns by name; the insert gives the columns the source
  does not name their write default or NULL (NSQL-DML-010).
  A target column must map to the same source column across the statement.
  The writer matches against the bound snapshot and commits the actions together.
  The Flight update count includes updated, deleted and inserted rows. A
  duplicate match fails with `LAKESPACE_DML_NONDETERMINISTIC`. A projected source
  larger than 64 MiB fails before the write. A writable Flight MERGE requires
  gateway query records. A stale target returns SQLSTATE `40001`. A deadline
  before dispatch returns `57014`; an uncertain commit returns `08007` with
  the original query ID. Use `DESCRIBE QUERY '<query-id>'` to check that
  intent after a lost reply or a restart.
  A verified commit appears as `succeeded`. An unresolved write remains
  `interrupted`. Query-ID time travel also checks interrupted writes. When a
  commit is verified, its original source snapshots and committed target snapshot
  become visible together under the original query ID.
- The writable gateway runs SQL tasks from migration 0019. A root task can
  run a query or an `INSERT`, including a consuming insert from a stream.
  Each statement in a `BEGIN ... END` body commits separately. The gateway
  checks the owner's principal and recorded role each time it runs the task.
  `EXECUTE TASK` queues one run and returns its ID. Use `DESCRIBE TASK`
  for the last run state and the next scheduled time.
  A static role needs `create task` on the schema. A privilege entry with
  `"kind": "task"` grants `ownership`, `operate`, or `monitor` on a named
  task. A governance script uses `GRANT CREATE TASK ON SCHEMA` and
  `GRANT OPERATE ON TASK`. Migration 0020 adds `AFTER` and `FINALIZER_OF`.
  Start a graph through its root. Child tasks wait for their predecessors,
  and the finalizer runs after successful completion. Predecessors and the
  finalizer root appear in `DESCRIBE TASK`. See the [task grammar](../docs/architecture/native-engine/grammar/pipelines.md#5-task-v1-python-v1x).
- Table maintenance (`ALTER TABLE t OPTIMIZE | EXPIRE SNAPSHOTS | REMOVE
  ORPHAN FILES | REWRITE MANIFESTS [DRY RUN]` and `SHOW TABLE HEALTH`) needs
  `maintenance_credential`, the catalog principal maintenance commits as,
  and `engine_db`, which holds the durable job queue. A role needs `alter`
  on the table for `OPTIMIZE`, `REWRITE MANIFESTS` and any `DRY RUN`, and
  `ownership` for `EXPIRE SNAPSHOTS` and `REMOVE ORPHAN FILES` (destructive
  actions need `OPERATE`, which is not grantable on a table). An action returns one row: a
  queued job's ID (`QUEUED`, or `ALREADY_QUEUED` for an open job of the
  same action), or a `DRY_RUN` report that changes nothing.
  `maintenance_workers` (default 1) runs that many workers per database in
  the gateway process; each applies the table's maintenance policy and the
  safety floors. A database without `maintenance_credential` takes no
  maintenance.
- Stage files (`LIST`, `REMOVE`, `COPY INTO` a table) need `stage_vendor`
  on the database: a storage user whose own policy covers only
  `<lake_root>/_stages/`. After a statement's `READ` or `WRITE` check on a
  stage, the gateway calls STS `AssumeRole` at `sts_endpoint` as that user,
  with a session policy limited to the stage's folder and that access, and
  uses the key at `s3_endpoint` (default: the database's `s3.endpoint`).
  `secret_key` is `{"env": NAME}` or `{"file": "/absolute/path"}`; the
  secret is never written in this file, and an inline value is refused
  without being repeated. `role_arn` is required by AWS STS and unused by
  the bundled object store (RustFS). Keys live `duration_secs` (default 900, 900 to 3600). See the
  [stage grammar](../docs/architecture/native-engine/grammar/pipelines.md#1-stage-and-files).
- `policy_store` (optional) is the LakeSpace policy store's object ownership
  ([POLICY_STORE.md](../docs/architecture/native-engine/POLICY_STORE.md)):
  `db` reaches the metadata database as the ownership service on the
  gateway's own `lakespace_meta_engine` login (metadata 0080), with `sslmode=verify-full` and
  `sslrootcert`, and `epoch` is the deployment's active metadata epoch;
  the store refuses any other epoch, and ownership changes wait while it is
  in maintenance. With it, the gateway runs the ownership reconciler over
  the object catalog at start and every `reconcile_secs` (default 60, 5 to
  86400). Every database's `engine_db` must then be the same object
  catalog. The owner the store records for a table or schema then holds
  `ownership` on it (`alter`, `drop` and maintenance) alongside the
  configured `privileges`; DDL fails with `LAKESPACE_STORAGE_UNAVAILABLE` when
  the store cannot answer.
- A signed-in session can reuse a small, fully read SELECT for 60 seconds.
  Every lookup binds the query and applies its current row filters and masks.
  The cache key covers the session, user, active role, policy revision, bound
  values, database, schema, session settings and each Iceberg input snapshot.
  An append changes the binding for a current read. A role change invalidates
  outstanding cached rows. Each fetch checks the active role and policy revision.
  Reuse covers deterministic projections, filters, sorts and count/min/max
  aggregates on pinned Iceberg scans or constants. Transactions, mutable file
  sources, volatile or statement-stable functions and other plans execute normally.
  A gateway retains at most 32 completed results, with up to eight captures in
  progress. Each capture stops at 1 MiB or 64 batches. Results stay in memory
  and each request still takes a workload-pool place. The metrics endpoint reports
  completed results selected for reuse in `lakespace_gateway_result_cache_hits_total`.
- `pools` (optional) are workload pools; a user's `pool` names one, and a
  user without one, or a principal signed in by assertion and not listed,
  is in `default`. Without `pools`, everyone shares a built-in `default`
  (16 at once, 64 queued for up to 30 s, 2 GiB memory, 16 GiB spill, no
  statement timeout); with them, one must be named `default`. A pool runs
  at most `max_concurrent` statements (1 to 1024). A statement holds its
  place from planning until its rows are read to the end, the client stops
  reading or the session drops them; a session keeps at most 8 unread
  results and drops the oldest first. Beyond that, a statement waits in a
  queue of `queue_len` (default 0) for up to `queue_timeout_ms` (default
  30000, at most an hour); a full queue or a wait that runs out is refused
  with `LAKESPACE_RESOURCE_EXHAUSTED`, which is retryable (gRPC `UNAVAILABLE`).
  The pool's statements share `memory_bytes` (at least 16 MiB) and spill to
  temporary files up to `spill_bytes` in total (0: no spilling); a
  statement past either fails with `LAKESPACE_RESOURCE_EXHAUSTED` and the
  process keeps serving. A sort keeps a quarter of the pool's memory,
  split over its partitions, to merge what it spilled. DataFusion's final
  merge of a sort's partitions does not spill, so a pool needs headroom
  for it: in tests a 16 MiB pool sorted 25 MiB by spilling with two
  partitions, while with eight partitions 64 MiB was not enough. With
  `statement_timeout_ms`, a statement still planning or with rows unread
  that long after admission is stopped with `LAKESPACE_QUERY_CANCELLED`. A
  statement of one session waits for that session's previous one, so a
  session whose unread result holds the pool's only place cannot run
  another until it reads or drops it.
- Cancelling: Flight SQL `CancelFlightInfo` (and the older `CancelQuery`
  action) with a statement's `FlightInfo` cancels it from any session of
  the same principal while its rows are kept or being read. Kept rows are
  dropped at once; rows being read end at the next read with
  `LAKESPACE_QUERY_CANCELLED`; either way the statement's pool place is freed.
  A statement of another principal, or one whose rows are all read, is
  `NOT_FOUND`, so a handle reveals nothing. Closing a session or drain
  cancels its statements wherever they are, including one still waiting
  in the queue or planning, and a client that goes away while its
  statement waits, plans or streams stops it too. Each is audited as `statement` /
  `cancelled` and counted, with the reason `client`, `session_closed`,
  `timeout`, `evicted` (a session keeping more than 8 unread results),
  `disconnected`, `shutdown` (drain) or `accountadmin` (`CANCEL QUERY` by
  `accountadmin` of another user's statement).
- `coordinator` is required for a native catalog with `ddl_credential` or
  `maintenance_credential`. Read-only configurations may omit it. It records each statement in the engine database
  (`lakespace_engine.gateway_queries`, migration 0018) as the application login
  `db`: its query ID (the one clients see), session, principal, role, pool,
  whether it is a `read` or a `write` (anything not parsed as a read), and
  how it ended: `succeeded`, `failed` with its code, `cancelled` with its
  reason, or `interrupted`. A statement is recorded `running` once its pool
  admits it; a statement that cannot be recorded is refused with
  `LAKESPACE_STORAGE_UNAVAILABLE`. `name` is this gateway's instance slot
  (lowercase letters, digits, `_`, `-`). A start fences every live
  instance of that name and gives this one the next epoch; what they left
  open is closed and audited with reason `gateway_restarted`: reads as
  `failed`, writes as `interrupted`, never replayed (a write's outcome
  belongs to its own recovery). A fenced instance records nothing more,
  and its late ends do not overwrite those outcomes. Every
  `heartbeat_secs` (1 to 60) the instance renews itself and checks it still
  holds its name; a fenced one cancels its statements and exits with an
  error. Finished records and stopped instances older than `retain_days`
  (1 to 3650) are removed. A dropped connection to the records is made
  again on the next use. This is one host's instance slot, not
  replication or failover between hosts.
- Query inspector: `SHOW QUERIES`, `DESCRIBE QUERY '<id>'` and `CANCEL
  QUERY '<id>'` (grammar in `docs/architecture/native-engine/grammar/ddl.md`
  section 7). The first two read the query records, so they need
  `coordinator`. Each record also keeps the query's counts (rows scanned,
  bytes read, the scans' row estimate and peak memory; migration
  `0026_query_statistics.sql`), live while the query runs here, and the
  rows each user function evaluated (`DESCRIBE QUERY`'s `function_calls`;
  migration `0028_query_function_calls.sql`), and its CPU time
  (`cpu_time_ms`; migration `0034_query_cpu_time.sql`) and the rows it
  returned (`rows_produced`; migration `0036_query_rows_produced.sql`).
  `CANCEL QUERY` stops a statement wherever it is: still waiting for its pool, planning, running without rows (DML, DDL), or with
  rows kept or being read. It ends with `LAKESPACE_QUERY_CANCELLED` and frees its
  place; rows go through the same path as `CancelFlightInfo`. A user's own
  from any of their sessions (reason `client`), any statement under the
  active role `accountadmin` (reason `accountadmin`). `SHOW QUERIES` lists a
  statement once its pool admits it, so a statement still queued is found
  by its ID only by whoever already has it; closing its session, its client
  going away and drain stop it too. Each pool gives these
  statements 4 places of their own, never queued, so they run while the
  pool is full.
- The Flight action `Metrics` answers the same exposition as `/metrics` to
  a session whose active role is `accountadmin`, and `PermissionDenied` to
  any other; `metrics_listen` stays on loopback. LakeSpace's
  monitoring reads it, `SHOW QUERIES` and `CANCEL QUERY` in the
  caller's own session.
- `GET /ready` on `metrics_listen` answers `200 ready` once the gateway
  listens, or `503 not ready: <why>` while it is draining or fenced, when
  the last heartbeat could not reach the query records, or when the last
  policy store pass failed.
- The Flight action `Ready` gives the same answer to Flight clients without
  a session, since `metrics_listen` stays on loopback: `Unavailable` with
  the reason while not ready. Given a time zone name as its body, it
  answers the canonical name a session takes with
  `ALTER SESSION SET TIMEZONE`, or `InvalidArgument` for an unknown zone.
  LakeSpace's API, proxy, worker and scheduler wait up
  to 60 seconds at start for it and do not start while the gateway is not
  ready or refuses `LAKESPACE_TIMEZONE`; the API's readiness probe asks it too.
  Each LakeSpace session then takes `LAKESPACE_TIMEZONE` when it opens, in place of
  the StarRocks frontend's global `time_zone`.
- This static policy and principal list stand in for the LakeSpace policy store
  and user store (W3).
- `GET @stage/path` returns one stage file to a role with `READ` on the
  stage, up to `stage_get_max_bytes` (default 2 MiB, the app's attachment
  limit; 1 byte to 64 MiB). The `Capabilities` Flight action answers, for the
  caller's session, `{"format": "lakespace-capabilities/1", "stage_get":
  true|false, "stage_get_max_bytes": <bytes>|null, "stage_put": true|false,
  "stage_put_max_bytes": <bytes>|null}`.
- `PUT 'file://<name>' @stage[/folder] [OVERWRITE = TRUE|FALSE]` stores the
  file a client sends with the statement in an internal stage, for a role
  with `WRITE` on it, up to the same `stage_get_max_bytes`. The client sends
  the statement as a Flight SQL update whose `DoPut` stream is the file: Arrow
  batches of one `binary` column `content`, chunks of 1 MiB or less. Any
  other statement sent with a file is refused. See
  [pipelines grammar](../docs/architecture/native-engine/grammar/pipelines.md).
- The process prints `lakespace-gateway listening on <address>` once it accepts
  connections and stops on SIGINT or SIGTERM. Stopping first drains:
  `/ready` turns `503`, new statements are refused with the retryable
  `LAKESPACE_RESOURCE_EXHAUSTED`, and running statements (kept results
  included) get up to `drain_secs` (default 30, at most 3600) to finish.
  The rest are then cancelled with reason `shutdown`; calls still open get
  10 more seconds, and records still open are closed with reason
  `gateway_stopped`. A configuration it cannot
  apply exits with status 2, and the message never echoes values from the
  file.

Before starting, the gateway reads `lakespace_engine.schema_migrations` through
each configured engine database login. A missing or unreadable ledger or a
migration absent from the binary stops startup before it claims an instance
or opens a listener. For an existing installation, the schema owner grants
`SELECT` on that ledger to `lakespace_engine_app` before deploying the binary.
The catalog bootstrap includes this grant.

When the engine database closes the gateway's connections (it restarted,
or it reset every connection after a crashed backend), the gateway does not
need a restart. The next statement that needs a closed connection dials
again: the object catalog, the connection catalog, the write intents and
snapshot pins, the maintenance scheduler and the query records. A dial that
fails waits 100 ms before the next try, doubling to 10 s, and a statement
inside that wait fails at once with `LAKESPACE_STORAGE_UNAVAILABLE`. A
statement that was running when its connection closed still fails; it is
never sent again, because its outcome is unknown. Each close and reopen is
logged on stderr.

## Run a recovery drill

`lakespace-dr` works against a running catalog stack (`catalog-stack/`); it never
starts, stops or recreates a container. It reads the stack's `.env` and
`principals.env` and reaches PostgreSQL through `docker exec` on the
`catalog-db` container (found by its compose labels, or `--container`).

```sh
# Stop the gateways and let scoped maintenance jobs finish first.
lakespace-dr checkpoint --stack-dir catalog-stack --out /backups/cp-1 \
  [--namespace NS]... [--table NS.NAME]...
lakespace-dr restore --stack-dir catalog-stack --checkpoint /backups/cp-1 --name d1
lakespace-dr discard --stack-dir catalog-stack --name d1
```

- `checkpoint` refuses while a gateway instance is `running` or `draining`, or
  a maintenance job in scope is `LEASED`. It dumps both databases whole under
  exported snapshots and walks the scoped tables (every table when no scope
  is given) as of the dumped catalog. It records the SHA-256 of every reachable
  file in `inventory.tsv`. The key inventory lists credential references and
  storage access mode. The local catalog stack uses no KMS key versions. The output directory holds
  `engine.dump`, `polaris.dump`, `inventory.tsv`, `manifest.json` and
  `manifest.sha256`. Status: `VERIFIED`, `UNRESOLVED` (an unfinished write in
  scope) or `BROKEN` (a missing or wrong-size file, or a stream offset that
  is absent from its source’s retained main branch, or a stream range and
  its sink commit disagree).
- `restore` loads into new databases `lakespace_dr_<name>_engine` and
  `lakespace_dr_<name>_polaris` (names are 1 to 32 of `a-z0-9_`). It refuses a
  live database name or an existing target and checks every digest first. It
  reports `VERIFIED` or `SAFE_HOLD` with the failed checks, the tables an
  unfinished write blocks and the elapsed restore time (`rto_ms`), and writes `restore-<name>.json` next
  to the manifest. The scratch databases are kept for inspection.
- For a consuming stream, include its source and sinks in the checkpoint scope.
  The verifier compares the saved cursor revision and offset with completed
  batch ranges, then verifies their batch and transaction markers on the sink's
  retained main branch. A zero-row consumption can end with an undispatched,
  aborted write intent. A missing marker, unclaimed sink effect or interrupted
  claim leaves the scratch restore in `SAFE_HOLD`. Inspect the stream and batch
  IDs in the `stream offsets` check. Preserve both sides and use the gateway's
  existing recovery path on a coherent copy, or select an earlier verified
  checkpoint. The verifier never advances a cursor or replays an INSERT.
  Older checkpoints with live streams lack the receipt inventory and stay held.
- The restore report lists the confirmed current snapshot and commit time for
  each verified table. `rpo_ms` measures the window from the start of the
  checkpoint snapshots to the incident. A drill uses restore start as the
  incident by default. Pass `--incident-at-ms <Unix milliseconds>` for a
  recorded incident. A held restore reports a null RPO.
- A changed file digest, lost storage access, a retired reader credential or a
  newer database migration leaves the restore in `SAFE_HOLD`. Version 1
  checkpoints can be inspected in scratch databases and stay held because
  they lack file content digests. For rollback, select an earlier compatible
  checkpoint, restore it under a fresh drill name, and check for `VERIFIED`
  before admitting writes. Preserve migration history.
- `discard` drops a drill's scratch databases and nothing else.

Exit status: 0 for `VERIFIED`, 2 for any other result, 1 for a refusal or
error. The manifest and report hold no credentials. The operator tool verifies objects in place.

### Keep a copy off the host

A checkpoint beside the stack is lost with the host. `copy` sends a
`VERIFIED` checkpoint and every warehouse object its inventory names to an
S3-compatible store on another host. `fetch` brings a complete copy back.

```sh
export LAKESPACE_DR_COPY_ACCESS_KEY_ID=... LAKESPACE_DR_COPY_SECRET_ACCESS_KEY=...
export LAKESPACE_DR_COPY_ENDPOINT=https://backup-store.example:9000   # omit for AWS S3
lakespace-dr copy --stack-dir catalog-stack --checkpoint /backups/cp-1 \
  --to s3://lakespace-dr-copies/site-a
# After losing the host:
lakespace-dr fetch --from s3://lakespace-dr-copies/site-a --checkpoint-id <ID> \
  --out /recovery/cp-1 --objects /recovery/objects
```

- `copy` refuses a checkpoint that is not `VERIFIED`, or whose files no
  longer match the manifest. It reads each object with the catalog's
  read-only vended credentials and refuses one that changed since the
  checkpoint. It writes the copy under `<ID>/` (objects as
  `<ID>/objects/<sha256>`, so identical content is stored once), then reads
  every piece back from the target and checks its SHA-256. It writes
  `<ID>/manifest.sha256` last, as the mark of a complete copy, and never
  writes over a complete copy. The report (`copy-<ID>.json` beside the
  checkpoint) gives the objects, bytes and `elapsed_ms`.
- `fetch` needs only the copy: it does not read the stack. It refuses a copy
  without the completion mark, then writes the checkpoint files to `--out`
  and the objects to `--objects` as `<bucket>/<key>`, checking every digest
  against the manifest and the inventory. Load the objects into the
  replacement store (for example `mc mirror /recovery/objects/<bucket>/
  <alias>/<bucket>/`), then run `restore --checkpoint /recovery/cp-1`, which
  checks every object again.
- The target's credentials come only from the environment and never reach a
  report or an error. Give them write access to the copy bucket only, and
  set retention and object lock on that bucket in the store itself.

Recovery targets, decided by the owner on 6 December 2026
([W5 R13](../docs/architecture/native-engine/W5_CUTOVER_PLAN.md#recovery-drills-r13)):

- **RPO 24 hours.** Take a checkpoint and its off-host copy every night in
  the maintenance window, with the gateways stopped, and once more before
  every migration or cutover step.
- **RTO 4 hours** after the host is lost (provision the host and the stack,
  `fetch`, reload the objects, `restore`, check for `VERIFIED`, then admit
  writes), and **1 hour** when the host survives and only a database or the
  store is lost.
- **Retention 90 days.** Keep every off-host copy 90 days under object lock
  on the copy bucket.

A timed restore at production size, in the rehearsal window, has yet to
confirm the RTO targets.

The CI step **Recover a checkpoint from an off-host copy (W5 R13)** starts
a separate object store server (RustFS) with its own generated credentials as the copy
store. It copies a verified one-table checkpoint, deletes the local
checkpoint and the table's objects, fetches the copy, reloads the objects,
restores to `VERIFIED` and reads all 80 orders natively. A damaged object in
the copy store must refuse the fetch, and no output may contain the copy
store's credentials. The step writes the measured times to the job summary.

The Linux catalog-stack test `independent_copy::restores_checkpoint_and_warehouse_objects_from_an_independent_copy`
copies both dumps, the manifest and its digest, the inventory, and every
inventoried object for one table. It removes the original checkpoint from
tmpfs and deletes those objects from the object store. A fresh restore process checks
the copy on a separate runner filesystem. A damaged Parquet transfer must
produce `SAFE_HOLD`. After repair from the copy, restore must return
`VERIFIED` and a native SQL scan must return all 80 expected orders.

This exercises loss of the checkpoint directory and the fixture table’s
objects on one runner. PostgreSQL, Polaris, the object store and the reader credentials
remain available.

The CI step **Recover native metadata after PostgreSQL service loss** stops
the source PostgreSQL and Polaris containers after a verified checkpoint.
It initializes a PG17 cluster on tmpfs and checks that the cluster identifier
changed and the application tables are absent. After provisioning the existing
logins, it restores both dumps. PostgreSQL must reject an incorrect app
password over TCP, then authenticate the engine app with SCRAM and return
both committed writes.
Restore stays in `SAFE_HOLD` while Polaris is offline.

A new Polaris process connects to the restored catalog database. With the
source containers still stopped, a second scratch restore must return
`VERIFIED`. A fresh native reader resolves the table by name through the
replacement server, checks its UUID, metadata location and snapshot, and
reads all 80 expected orders. The fixture retains the runner, checkpoint,
object store data, service configuration and credentials.

The CI step **Recover the Iceberg warehouse after object store loss** takes
an unscoped checkpoint of the two-table fixture and copies the entire warehouse
prefix to the runner. It checks the inventoried files against the checkpoint
digests before stopping the source object store. A different object store process starts
on empty tmpfs at the same endpoint. The drill confirms it has no buckets,
provisions its bucket and storage identity, and requires `SAFE_HOLD` before
uploading any objects.

Recovery uploads the read-only backup and compares every downloaded file on
the replacement with the copy. A verified scratch restore must confirm both
table heads. For each table, LakeSpace’s Iceberg provider resolves its name through
Polaris and binds the requested snapshot. The test checks the binding’s table
UUID, metadata location and snapshot ID, then registers it as `recovered_orders`
in DataFusion. A `SELECT * FROM recovered_orders` must return all 40 expected
historical rows or all 80 expected current rows for that table.
The source object store stays stopped through those reads. PostgreSQL,
the checkpoint, runner disk, images, configuration and credentials survive.
Polaris restarts against its existing catalog. A timed host-loss restore at
production size and historical key recovery remain open.

## Migrate a table

`lakespace-migrate` is W5 cutover tooling for ADR-003 D4. It never connects to
StarRocks or deletes a source, and the source stays until its table is
`verified`. Only `load` writes, and only into empty target tables. See
[TABLE_MIGRATION.md](../docs/architecture/native-engine/TABLE_MIGRATION.md)
for the export layout, the type mapping, the reason codes and the runbook.

```sh
cargo run -p lakespace-migrate -- plan   --export /path/to/export
cargo run -p lakespace-migrate -- load   --export /path/to/export --targets targets.json
cargo run -p lakespace-migrate -- verify --export /path/to/export --targets targets.json
```

`plan` maps every table and prints the LakeSpace column list of each exact one.
`load` writes each export table into its empty target as one snapshot
marked with the export's content digest, as the catalog's writer principal
(`ddl_credential`); a rerun finds that snapshot and writes nothing again.
`verify` reads each target through the catalog's read-only principal with
vended credentials (`catalog`, a gateway database setting) or from a local
warehouse (`local_root` and each table's `metadata_location`). Each prints a
JSON report and exits 0 when every table is `exact`, `loaded` or
`verified`, 2 when one is not, and 1 when an input is refused.

## Build and check

The toolchain is pinned in `rust-toolchain.toml`; rustup installs it on the
first `cargo` call.

```sh
cd engine
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo deny check            # licenses, sources, bans and RustSec advisories
```

Tests that need the Iceberg Java fixtures or the Polaris + object store test stack
are `#[ignore]`d, so CI runs the rest. `engine/fixtures/` holds the Iceberg
Java 1.12 programs that write the test tables and act as the reference reader
(test-only, never used at runtime). They need a JDK 17:

```sh
fixtures/generate.sh                     # test tables + reference rows in target/fixtures
cargo test --workspace --locked -- --ignored --skip postgres_service_loss:: --skip warehouse_service_loss::
```

The stack tests (`write_append`, `write_distributed`, `write_gate`,
`write_partitioned`) run
against `engine/test-stack/`: Polaris and the RustFS object store as their own Compose project
(`lakespace-engine-test`, ports 29110 and 28191/28192 on 127.0.0.1). It never
touches the LakeSpace `docker` project:

```sh
cd engine/test-stack
./init-env.sh                    # .env: generated secrets + connection settings (mode 600)
docker compose up -d
./bootstrap.sh                   # waits for Polaris, creates the catalog and namespaces
cd .. && cargo test --workspace --locked -- --ignored --test-threads=1 --skip postgres_service_loss:: --skip warehouse_service_loss::
docker compose -f test-stack/compose.yaml down -v   # by project, never the LakeSpace stack
```

Tests read the env file named by `LAKESPACE_ENGINE_TEST_STACK_ENV` (default
`engine/test-stack/.env`). It holds secrets: keep it out of Git and never
print it. CI runs these gates in the `engine-stack` job. The stack is
test-only: Polaris keeps metadata in memory and runs as its bootstrap
principal.

`engine/catalog-stack/` is the production-shaped catalog (M1): Polaris with
PostgreSQL 17 persistence, one Polaris principal per engine function and
credential vending through the object store's STS (RustFS), with its own acceptance script. See
its [README](catalog-stack/README.md). Engine processes use it through
vended storage profiles and hold no storage key; its gate is
`cargo test -p lakespace-iceberg-write --test it -- --ignored vended::` (directory
`LAKESPACE_ENGINE_CATALOG_STACK_DIR`, default `engine/catalog-stack/`).
`LAKESPACE_ENGINE_FIXTURES` and
`LAKESPACE_ENGINE_POLARIS_FIXTURES` point at fixtures in another directory.

CI runs the same commands in the `engine` job of `.github/workflows/ci.yml`
and uploads a CycloneDX SBOM per crate.

## Keep target/ small

Cargo never removes old build units, so `target/` grows with every branch
and dependency change. [cargo-gc](https://github.com/leostera/cargo-gc)
(MIT) runs a Cargo command and then removes the build units, incremental
caches and superseded object files that recent builds no longer use. It
never removes binaries or `target/doc`, and removal only ever costs a
rebuild. Install the pinned commit (Rust 1.89 or newer):

```sh
cargo install --git https://github.com/leostera/cargo-gc \
  --rev 44c187148a2137320196a33d8504b9b00f2fb7af --locked
```

Then put `gc` in front of Cargo commands, or use `scripts/cargo.sh`, which
runs plain Cargo when cargo-gc is missing:

```sh
cargo gc test --workspace --locked
cargo gc clippy --workspace --all-targets --locked -- -D warnings
scripts/cargo.sh test -p lakespace-sql
```

`engine/.cargo/config.toml` sets `[gc]`: `keep = 4` keeps what the last four
builds used (about one fmt, clippy, test and deny cycle), and
`max-size = "6G"` also drops the oldest generations once `target/debug`
passes 6 GiB, never the newest. To reclaim a `target/` that grew before
cargo-gc, run your usual commands through it once, then:

```sh
cargo gc --unused --dry-run   # list what would go
cargo gc --unused             # remove what no cargo gc command used
```

cargo-gc never removes binaries, and every code change links each test
target and binary again under a new hash in `target/debug/deps`; old
copies were most of a grown `target/`. `scripts/cargo.sh` therefore also
keeps only the newest executable of each name there (with its `.dSYM` and
`.d`) after every command, which costs at most a relink. `[profile.dev]` in
`Cargo.toml` keeps line tables only for workspace crates and no debug info
for dependencies, so backtraces keep line numbers and each executable stays
small. Each crate links one integration-test binary (`tests/it/`), not
one per test file. For local builds also set `CARGO_INCREMENTAL=0`, as CI does: the
incremental cache is the next largest directory and speeds up only repeated
edits of one crate.

Good to know:

- Switching to a branch with a different `Cargo.lock` removes what only the
  other lock can use, so switching back rebuilds it. Give a long-lived
  branch its own worktree.
- Building one `target/` with two toolchains removes what the other built on
  each switch; give the second toolchain its own `--target-dir`.
- rust-analyzer's checks run outside cargo-gc, so what only they use ages
  out and is rebuilt when next needed. Set
  `"rust-analyzer.cargo.targetDir": true` to give it its own directory.
- CI does not use cargo-gc: `Swatinem/rust-cache` already prunes the
  workspace's own artifacts before it saves the cache.

## Conformance

`crates/lakespace-sql/conformance/registry.tsv` lists every ADR-002 conformance ID
with its status (`pass`, `frontend` or `pending`), the test file that
proves it and, for an ID that is not `pass`, the lane and wave that closes it
(`A-W1` is Lane A, wave 1; `A-P2` is a phase-2 item). A test keeps the list identical to
[grammar/conformance.md](../docs/architecture/native-engine/grammar/conformance.md).
Print coverage per family with:

```sh
cargo test -p lakespace-sql --test it conformance_registry::coverage_report -- --nocapture
```

The registry has no reason column, so these IDs record why they stay open
here:

- NSQL-VAL-007 (`frontend`, `A-W4`): the `AT`/`BEFORE` and `SAMPLE` halves
  are checked on the plan; the `CHANGES` half waits for streams.
- NSQL-GOV-004 (`pending`, `C-W5`): `GRANT ROLE` and `REVOKE ROLE` are not
  session statements yet. Roles are granted through the app's policy store
  API (metadata 0068 and the user store); the gateway's
  `lakespace_meta_engine` login has no grant on those functions, so the
  statement needs a metadata migration first.
- NSQL-GOV-005 (`pending`, `C-W5`): `GRANT OWNERSHIP` with `KEEP CURRENT
  GRANTS` (the default) moves the owner in the policy store and keeps the
  grants; `DROP CURRENT GRANTS` is refused
  (`LAKESPACE_FEATURE_UNSUPPORTED`) until the store can remove the grants in
  the transfer's transaction (W5_CUTOVER_PLAN.md).
- The other grant and policy cases (NSQL-GOV-001..003, NSQL-POL-001..003,
  -007..010) pass in lakespace-gateway's `tests/it/policy_store.rs`, which
  needs PostgreSQL 17 (`engine/scripts/policy-store-pg17.py`, CI's "Engine
  policy store (PostgreSQL 17)" job).
