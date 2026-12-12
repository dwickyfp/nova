# LakeSpace SQL conformance test IDs

Each ID names one conformance case for the dialect in
[ADR-002](../ADR-002-lakespace-sql-dialect.md). IDs are stable: a case can be
retired but its ID is never reused. The cases do not exist yet; the Rust SQL
frontend adds them with the feature they cover, and a feature is listed in
the feature registry as supported only when its cases pass.

Each case states the SQL, the expected AST or plan, and the expected rows or
the expected error code, SQLSTATE and position. A rejection case passes only
when the error is raised **before** planning and nothing is executed.

Format: `NSQL-<FAMILY>-<NNN>`. "Spec gate" refers to the LANG gates in the
SQL language spec (NOVA-SQL-002 §6) that the family contributes to.

## LEX and NAME: lexical rules and names (spec gate LANG-001)

| ID | Phase | Case |
|---|---|---|
| NSQL-LEX-001 | v1 | `Orders`, `ORDERS` and `orders` resolve to the same object |
| NSQL-LEX-002 | v1 | `"Orders"` and `orders` are different names; both can exist |
| NSQL-LEX-003 | v1 | `''` inside a string is one quote; a backslash is a literal character |
| NSQL-LEX-004 | v1 | Two names equal after NFC normalization are rejected as duplicates |
| NSQL-LEX-005 | v1 | Unterminated string, quoted identifier and block comment report the start position |
| NSQL-LEX-006 | v1 | A user column named `lakespace$x` is rejected |
| NSQL-LEX-007 | v1 | Non-reserved keywords (`stream`, `task`, `snapshot`) work as column names |
| NSQL-LEX-008 | v1 | Parameters `?` and `$1` bind values; values never appear in the SQL text or plan |
| NSQL-LEX-009 | v1 | Fuzzed input never panics and always returns a position |
| NSQL-NAME-001 | v1 | One-, two- and three-part names complete from `USE DATABASE` and `USE SCHEMA` |
| NSQL-NAME-002 | v1 | An unresolved name fails; no other schema is searched |
| NSQL-NAME-003 | v1 | A new database contains schema `public` |
| NSQL-NAME-004 | v1 | A view keeps working after its source table is renamed (bound by ID) |
| NSQL-NAME-005 | v1 | `IDENTIFIER(:p)` binds a name from a parameter; `IDENTIFIER('t')` is rejected |
| NSQL-NAME-006 | v1 | A string literal in a name position (`AFTER 't1'`) is a syntax error with a hint |

## DDL: common object forms (LANG-001, LANG-004)

| ID | Phase | Case |
|---|---|---|
| NSQL-DDL-001 | v1 | `CREATE TABLE` creates an Iceberg v3 table with the declared types and field IDs |
| NSQL-DDL-002 | v1 | `CREATE OR REPLACE` swaps atomically; a concurrent reader sees old or new |
| NSQL-DDL-003 | v1 | `CREATE ... IF NOT EXISTS` on an existing object is a no-op with a notice |
| NSQL-DDL-004 | v1 | `OR REPLACE` with `IF NOT EXISTS` is `LAKESPACE_PROPERTY_CONFLICT` |
| NSQL-DDL-005 | v1 | `ALTER ... SET` then `UNSET` returns every property to its default |
| NSQL-DDL-006 | v1 | An unknown property is `LAKESPACE_INVALID_PROPERTY`; a repeated one is `LAKESPACE_PROPERTY_CONFLICT` |
| NSQL-DDL-007 | v1 | `DROP` defaults to `RESTRICT` and fails while a view depends on the table |
| NSQL-DDL-008 | v1 | `DROP ... CASCADE` drops dependents in one metadata commit |
| NSQL-DDL-009 | v1 | `UNDROP TABLE` restores data and grants within retention; fails after it |
| NSQL-DDL-010 | v1 | `UNDROP ... RENAME TO` restores under a new name when the old one is taken |
| NSQL-DDL-011 | v1 | `PARTITION BY` with each Iceberg transform writes the matching partition spec |
| NSQL-DDL-012 | v1 | Allowed type promotions succeed; others fail with a hint |
| NSQL-DDL-013 | v1 | `ADD COLUMN ... DEFAULT` sets `initial-default`; old rows read the default |
| NSQL-DDL-014 | v1 | `RENAME COLUMN` keeps the field ID and existing data |
| NSQL-DDL-015 | v1 | `CREATE TABLE ... AS SELECT` commits table and data together |
| NSQL-DDL-016 | v1 | `CLONE` is parsed and rejected with `LAKESPACE_FEATURE_UNSUPPORTED` and the CTAS hint |
| NSQL-DDL-017 | v1 | `CREATE OR ALTER` is rejected, never run as a plain `CREATE` |
| NSQL-DDL-018 | v1 | `COMMENT ON` is a syntax error with the hint `use SET COMMENT =` |
| NSQL-DDL-019 | v1 | A view whose source changes type is marked invalid, not silently retyped |
| NSQL-DDL-020 | v1.x | `CREATE DATABASE ... FROM CONNECTION` is read-only; writes fail |
| NSQL-DDL-021 | v1.x | `CREATE CONNECTION` stores a secret reference; `DESCRIBE` never shows a credential |
| NSQL-DDL-022 | v1 | `CREATE FUNCTION` records a SQL function; a query calls it by a one-, two- or three-part name and gets the body's value cast to the return type; a built-in keeps its unqualified name |
| NSQL-DDL-023 | v1 | A function body that reads a table, holds a subquery, aggregates, adds a clause or calls itself is `LAKESPACE_FEATURE_UNSUPPORTED` at `CREATE`; nothing is recorded |
| NSQL-DDL-024 | v1 | `CREATE FUNCTION` needs `CREATE FUNCTION` on the schema; calling and `SHOW USER FUNCTIONS` need `USAGE` or ownership, and a role without it is told the function does not exist; `DROP` and `OR REPLACE` need ownership |
| NSQL-DDL-025 | v1 | `CREATE OR REPLACE FUNCTION` is used from the next statement; a dropped function fails the call; `IF NOT EXISTS` and `IF EXISTS` leave a notice |

## SHOW, DESCRIBE, USE and session (LANG-006)

| ID | Phase | Case |
|---|---|---|
| NSQL-SHOW-001 | v1 | Each `SHOW <kinds>` returns the same rows and columns as its `information_schema` view |
| NSQL-SHOW-002 | v1 | `LIKE` is case-insensitive |
| NSQL-SHOW-003 | v1 | A result cut by the server limit carries a truncation warning |
| NSQL-SHOW-004 | v1 | `SHOW` lists only objects the active role may see |
| NSQL-SHOW-005 | v1 | `DESCRIBE TABLE` returns one row per column; `DESCRIBE <kind>` one row per property |
| NSQL-SHOW-006 | v1 | `DESC TABLE t` is `LAKESPACE_SYNONYM_NOT_ALLOWED` with hint `DESCRIBE` |
| NSQL-SHOW-007 | v1 | `DESCRIBE SESSION` shows exactly one active role and the policy revision |
| NSQL-SHOW-008 | v1 | `DESCRIBE QUERY` `function_calls` maps each user function (SQL function `database.schema.function`, AI function `database.function`) to the rows it evaluated; built-ins are not counted; `{}` when none ran |
| NSQL-SHOW-009 | v1 | `SHOW QUERIES` and `DESCRIBE QUERY` carry `cpu_time_ms`, the milliseconds a statement's operators spent computing |
| NSQL-SHOW-010 | v1 | `SHOW QUERIES` and `DESCRIBE QUERY` carry `rows_produced`, the rows a statement returned, beside `rows_scanned` |
| NSQL-SESS-001 | v1 | `USE ROLE` switches the active role; a role not granted fails closed |
| NSQL-SESS-002 | v1 | `USE SECONDARY ROLES` is rejected |
| NSQL-SESS-003 | v1 | `ALTER SESSION SET TIMEZONE` changes display and `CURRENT_DATE`, not stored instants |
| NSQL-SESS-004 | v1 | An unknown session parameter is `LAKESPACE_INVALID_PROPERTY` |
| NSQL-SESS-005 | v1 | Account, user and session parameter levels resolve in that order |
| NSQL-SESS-006 | v1 | `EXPLAIN` redacts policy expressions; `EXPLAIN ANALYZE` on DML is rejected |

## QRY: queries (LANG-001, LANG-005)

| ID | Phase | Case |
|---|---|---|
| NSQL-QRY-001 | v1 | `QUALIFY` on `ROW_NUMBER()` keeps one row per partition |
| NSQL-QRY-002 | v1 | `GROUP BY ALL` groups by every non-aggregate select item |
| NSQL-QRY-003 | v1 | `* EXCLUDE`, `* REPLACE`, `* RENAME` and `* ILIKE` produce the expected columns in order |
| NSQL-QRY-004 | v1 | `* ILIKE ... EXCLUDE` is a syntax error |
| NSQL-QRY-005 | v1 | `UNION BY NAME` aligns by name and fills missing columns with NULL |
| NSQL-QRY-006 | v1 | `ROLLUP`, `CUBE` and `GROUPING SETS` match the expanded `UNION ALL` result |
| NSQL-QRY-007 | v1 | Self-referencing CTE without `RECURSIVE` fails with the hint `add RECURSIVE` |
| NSQL-QRY-008 | v1 | Default null order is `ASC NULLS LAST`, `DESC NULLS FIRST` |
| NSQL-QRY-009 | v1 | `TOP`, `MINUS`, `FETCH FIRST`, `CONNECT BY` and `NATURAL JOIN` are rejected with hints |
| NSQL-QRY-010 | v1 | `LATERAL FLATTEN` over arrays, objects, nested paths and `OUTER => TRUE` |
| NSQL-QRY-011 | v1 | `TABLE(FLATTEN(...))` returns the same rows as the lateral form |
| NSQL-QRY-012 | v1 | `SAMPLE (n ROWS)` returns `n` rows; with `SEED` the result repeats on one snapshot |
| NSQL-QRY-013 | v1 | `TABLESAMPLE` is `LAKESPACE_SYNONYM_NOT_ALLOWED` |
| NSQL-QRY-014 | v1 | `IGNORE NULLS` on `LAG`, `LEAD`, `FIRST_VALUE`, `LAST_VALUE` |
| NSQL-QRY-015 | v1 | Positional arguments to a table function are rejected |
| NSQL-QRY-016 | v1 | Single-node `ASOF JOIN` matches a reference result for all four operators under the active role's policies and memory limit |
| NSQL-QRY-017 | v1 | `PIVOT` with a value list, `ANY ORDER BY` and a subquery; `UNPIVOT [INCLUDE NULLS]`; the role's policies apply to the source and to the values `ANY` finds |
| NSQL-QRY-018 | v1 | Distributed execution rejects `ASOF JOIN` with `LAKESPACE_FEATURE_UNSUPPORTED` before submission |
| NSQL-QRY-019 | P2 | `SEMANTIC_VIEW(...)` returns the declared dimensions and metrics |

## TT: time travel and changes (LANG-005)

| ID | Phase | Case |
|---|---|---|
| NSQL-TT-001 | v1 | `AT (SNAPSHOT => n)` returns snapshot `n`, not current data |
| NSQL-TT-002 | v1 | `AT (TIMESTAMP => TIMESTAMPTZ '...')` resolves the snapshot current at that instant |
| NSQL-TT-003 | v1 | A wall-clock `TIMESTAMP` point is `LAKESPACE_TYPE_MISMATCH` with a hint |
| NSQL-TT-004 | v1 | `AT (OFFSET => -1 HOUR)` and `BEFORE (QUERY => id)` |
| NSQL-TT-005 | v1 | A point outside retention is `LAKESPACE_SNAPSHOT_EXPIRED`; no newer snapshot is substituted |
| NSQL-TT-006 | v1 | `CHANGES (MODE => ALL) AT ... END ...` returns insert and delete events with metadata columns |
| NSQL-TT-007 | v1 | `CHANGES (MODE => APPEND_ONLY)` returns inserts only |
| NSQL-TT-008 | v1 | Time travel in `MERGE ... USING t AT (...)` reads the pinned snapshot |

## EXPR and TYPE: expressions and types (LANG-002, LANG-003, LANG-004)

| ID | Phase | Case |
|---|---|---|
| NSQL-EXPR-001 | v1 | `::` binds tighter than unary minus and binary operators |
| NSQL-EXPR-002 | v1 | `TRY_CAST` returns NULL on conversion failure for every castable pair |
| NSQL-EXPR-003 | v1 | `TRY_CAST` still fails on permission and storage errors |
| NSQL-EXPR-004 | v1 | `'1' + 1` is `LAKESPACE_TYPE_MISMATCH`: no implicit string coercion |
| NSQL-EXPR-005 | v1 | Variant colon, dot, bracket and quoted-key paths return the same values |
| NSQL-EXPR-006 | v1 | A missing path is SQL NULL; JSON null is a variant null; `IS_VARIANT_NULL` separates them |
| NSQL-EXPR-007 | v1 | Path keys are case-sensitive |
| NSQL-EXPR-008 | v1 | `!=` is rejected with hint `<>`; chained comparisons are a syntax error |
| NSQL-EXPR-009 | v1 | Integer division returns DECIMAL; division by zero is `LAKESPACE_DIVISION_BY_ZERO` |
| NSQL-EXPR-010 | v1 | `IS [NOT] DISTINCT FROM` and `EQUAL_NULL` agree on NULL inputs |
| NSQL-TYPE-001 | v1 | Each LakeSpace type round-trips through an Iceberg v3 table and Arrow without loss |
| NSQL-TYPE-002 | v1 | `INT`, `BIGINT`, `SMALLINT` overflow is `LAKESPACE_NUMERIC_OUT_OF_RANGE`, never wraps |
| NSQL-TYPE-003 | v1 | `SMALLINT` stored as Iceberg `int` rejects out-of-range writes |
| NSQL-TYPE-004 | v1 | `DECIMAL` without precision and scale is a syntax error with a hint |
| NSQL-TYPE-005 | v1 | Decimal rounding is half away from zero at the target scale |
| NSQL-TYPE-006 | v1 | `TIMESTAMP(9)` and `TIMESTAMPTZ(9)` store `timestamp_ns` and `timestamptz_ns` |
| NSQL-TYPE-007 | v1 | `TIMESTAMPTZ` stores the UTC instant and displays in the session time zone |
| NSQL-TYPE-008 | v1 | A DST gap or overlap in a local time conversion fails unless resolved explicitly |
| NSQL-TYPE-009 | v1 | `VARIANT` writes Iceberg v3 `variant`; SQL NULL and variant null both round-trip |
| NSQL-TYPE-010 | v1 | `MAP` rejects duplicate keys and NULL keys on write |
| NSQL-TYPE-011 | v1 | `VARCHAR(n)` rejects longer values on write |
| NSQL-TYPE-012 | v1 | Every rejected type synonym returns `LAKESPACE_SYNONYM_NOT_ALLOWED` with the canonical name |
| NSQL-TYPE-013 | v1 | `UUID` round-trips as Iceberg `uuid` and Arrow `arrow.uuid` |
| NSQL-TYPE-014 | v1 | Nested struct fields evolve by field ID after rename |

The gateway type suite writes the v1 column types to Iceberg v3 and reads them
through Flight SQL. The scan reconstructs declared types by Iceberg field ID.
The VARIANT writer also has an independent Iceberg Java readback test.


## FN: functions (LANG-002, LANG-005)

| ID | Phase | Case |
|---|---|---|
| NSQL-FN-001 | v1 | Every canonical function in ADR-002 §4 resolves with its documented signature |
| NSQL-FN-002 | v1 | Every rejected synonym in ADR-002 §4 returns `LAKESPACE_SYNONYM_NOT_ALLOWED` with the canonical name |
| NSQL-FN-003 | v1 | Date units are keywords; `DATE_TRUNC('month', ts)` fails with a hint |
| NSQL-FN-004 | v1 | `GREATEST` and `LEAST` return NULL when any argument is NULL |
| NSQL-FN-005 | v1 | `CURRENT_TIMESTAMP` is one value for the whole statement on every worker |
| NSQL-FN-006 | v1 | Volatile functions disable result reuse |
| NSQL-FN-007 | v1 | An ambiguous overload is rejected, not resolved by a hidden cast |

## DML (LANG-002, LANG-005)

| ID | Phase | Case |
|---|---|---|
| NSQL-DML-001 | v1 | `INSERT ... VALUES` and `INSERT ... SELECT` commit one snapshot |
| NSQL-DML-002 | v1 | `INSERT ... BY NAME` matches columns by name; unnamed columns get defaults |
| NSQL-DML-003 | v1 | `INSERT OVERWRITE` replaces all rows in one snapshot |
| NSQL-DML-004 | v1 | `NOT NULL` without a default fails before any data is written |
| NSQL-DML-005 | v1 | `UPDATE ... FROM` with one match per row |
| NSQL-DML-006 | v1 | `UPDATE ... FROM` with two matches for one row is `LAKESPACE_DML_NONDETERMINISTIC` and writes nothing |
| NSQL-DML-007 | v1 | `DELETE ... USING` writes deletion vectors and readers no longer see the rows |
| NSQL-DML-008 | v1 | `MERGE` with matched update, matched delete and not-matched insert |
| NSQL-DML-009 | v1 | `MERGE` with duplicate source matches is `LAKESPACE_DML_NONDETERMINISTIC` |
| NSQL-DML-010 | v1 | `MERGE ... UPDATE ALL BY NAME` and `INSERT ALL BY NAME` |
| NSQL-DML-011 | v1 | `INSERT ALL` and `INSERT FIRST` are rejected before P2 |
| NSQL-DML-012 | v1 | `TRUNCATE TABLE` is rejected with a hint |
| NSQL-DML-013 | v1 | DML on a dynamic table or a linked database is rejected |
| NSQL-DML-014 | v1 | Iceberg v3 row lineage (`_row_id`, `_last_updated_sequence_number`) is correct after update and merge |

NSQL-DML-013 is tested in the session for linked databases
(`tests/it/linked.rs`: every DML form, inside a transaction, and a role
without `USAGE`) and through the gateway for dynamic tables and databases
configured without write credentials.

## TXN: transactions (LANG-005)

| ID | Phase | Case |
|---|---|---|
| NSQL-TXN-001 | v1 | `BEGIN`, two DML on one table, `COMMIT` publishes one snapshot |
| NSQL-TXN-002 | v1 | `ROLLBACK` leaves no snapshot |
| NSQL-TXN-003 | v1 | DDL inside a transaction is `LAKESPACE_DDL_IN_TRANSACTION` and the transaction is aborted |
| NSQL-TXN-004 | v1 | After a failed statement, only `ROLLBACK` is accepted; `COMMIT` rolls back and reports it |
| NSQL-TXN-005 | v1 | DML to a second table is `LAKESPACE_FEATURE_UNSUPPORTED` |
| NSQL-TXN-006 | v1 | A statement sees the transaction's own earlier writes |
| NSQL-TXN-007 | v1 | A concurrent conflicting commit fails with `40001` |
| NSQL-TXN-008 | v1 | An unknown commit outcome returns `LAKESPACE_COMMIT_OUTCOME_UNKNOWN` and is not retried |
| NSQL-TXN-009 | v1 | `START TRANSACTION`, `BEGIN WORK` and `END` are rejected with hints |
| NSQL-TXN-010 | v1 | Disconnect with an open transaction rolls back |
| NSQL-TXN-011 | v1.x | A transaction that reads a stream and writes one table moves the stream offset in the same commit |
| NSQL-TXN-012 | v1 | `INSERT ... SELECT`, `UPDATE` and `DELETE` inside `BEGIN` are seen by later statements and commit as one snapshot; rollback, conflict and unknown outcome behave as for appends |
| NSQL-TXN-013 | v1 | `MERGE` inside `BEGIN` matches the transaction's view, including its own rows, and commits with the transaction as one snapshot |

## STG: stage, COPY and pipe

| ID | Phase | Case |
|---|---|---|
| NSQL-STG-001 | v1 | `SELECT` from `@stage/path` with each format |
| NSQL-STG-002 | v1 | `LIST @stage` shows only paths the role may read |
| NSQL-STG-003 | v1 | `REMOVE` requires confirmation |
| NSQL-STG-004 | v1 | `COPY INTO` table loads each file once; `FORCE = TRUE` reloads |
| NSQL-STG-005 | v1.x | `ON_ERROR = CONTINUE` reports skipped rows |
| NSQL-STG-006 | v1.x | `COPY INTO @stage` unloads a query result |
| NSQL-STG-007 | v1.x | A pipe loads new files as its owner role |
| NSQL-STG-008 | v1 | `FILE_FORMAT =` is `LAKESPACE_SYNONYM_NOT_ALLOWED` with hint `FORMAT =` |
| NSQL-STG-009 | v1.x | A load is recorded with its load log and first rejected row's place, never a value; `SHOW LOADS` lists it only to its loader, `ACCOUNTADMIN` and roles that monitor its pipe |

## STRM: streams

| ID | Phase | Case |
|---|---|---|
| NSQL-STRM-001 | v1 | `SELECT` from a stream does not move its offset |
| NSQL-STRM-002 | v1.x | Committed DML that reads a stream moves its offset; a rolled-back one does not |
| NSQL-STRM-003 | v1 | `MODE = ALL` reports an update as a delete and an insert with `lakespace$is_update` |
| NSQL-STRM-004 | v1 | `MODE = APPEND_ONLY` ignores deletes |
| NSQL-STRM-005 | v1 | `INITIAL_ROWS = TRUE` returns the existing rows first |
| NSQL-STRM-006 | v1 | A stream past source retention is `LAKESPACE_STREAM_STALE` |
| NSQL-STRM-007 | v1 | `ALTER STREAM ... SET MODE` is rejected |

## TASK: tasks

| ID | Phase | Case |
|---|---|---|
| NSQL-TASK-001 | v1.x | A new task is suspended; `RESUME` schedules it |
| NSQL-TASK-002 | v1 | `SCHEDULE = EVERY 5 MINUTES` and `CRON ... TIMEZONE` fire at the expected instants, including DST |
| NSQL-TASK-003 | v1.x | `WHEN STREAM s HAS DATA` skips runs without data |
| NSQL-TASK-004 | v1 | `AFTER` builds a graph; a cycle is rejected |
| NSQL-TASK-005 | v1.x | The task runs as its owner and persisted role; a revoked role stops the run |
| NSQL-TASK-006 | v1.x | `EXECUTE TASK` runs once and is never parsed as a prepared statement |
| NSQL-TASK-007 | v1.x | `OVERLAP = SKIP` skips a run while one is active |
| NSQL-TASK-008 | v1.x | A block body stops at the first error; `BEGIN` inside a block is rejected |
| NSQL-TASK-009 | v1.x | A string duration (`SCHEDULE = '5 MINUTES'`) is a syntax error with a hint |
| NSQL-TASK-010 | v1.x | `SHOW TASK RUNS` and `information_schema.task_runs` list the runs of the tasks and pipes the role may monitor, newest first |

## DT: dynamic tables

| ID | Phase | Case |
|---|---|---|
| NSQL-DT-001 | v1.x | Refresh keeps data within `TARGET_LAG` under a steady write load |
| NSQL-DT-002 | v1.x | `TARGET_LAG = DOWNSTREAM` refreshes only on demand from a dependent |
| NSQL-DT-003 | v1.x | `REFRESH_MODE = INCREMENTAL` on an unsupported query fails at `CREATE` |
| NSQL-DT-004 | v1.x | `REFRESH_MODE = AUTO` records the chosen mode |
| NSQL-DT-005 | v1.x | Incremental and full refresh give identical rows |
| NSQL-DT-006 | v1.x | `ALTER DYNAMIC TABLE ... REFRESH`, `SUSPEND` and `RESUME` |

## ML: model functions (query.md §2.6)

| ID | Phase | Case |
|---|---|---|
| NSQL-ML-001 | v1 | `TABLE(FORECAST(...))` returns the model's forecast rows, asked as the caller in the current database |
| NSQL-ML-002 | v1 | `TABLE(PREDICT(...))` returns the input rows with `prediction`, sending only the rows the input returns, in batches |
| NSQL-ML-003 | v1 | `PREDICT` past the statement's row limit fails with `LAKESPACE_RESOURCE_EXHAUSTED` |
| NSQL-ML-004 | v1 | Without the ML service both forms fail with `LAKESPACE_FEATURE_UNSUPPORTED`; a malformed call is a syntax error and nothing runs |

## GOV and POL: grants and policies

| ID | Phase | Case |
|---|---|---|
| NSQL-GOV-001 | v1 | `GRANT SELECT ON TABLE` records the privilege in the policy store on the table's object ID; that role reads the table and a role without the grant is refused |
| NSQL-GOV-002 | v1 | `GRANT ... ON ALL TABLES IN SCHEMA` and `ON FUTURE TABLES` are recorded in the policy store by name; both cover existing and new tables |
| NSQL-GOV-003 | v1 | `REVOKE` removes the privilege from the policy store; the next statement is refused |
| NSQL-GOV-004 | v1 | `GRANT ROLE` to a role and to a user records the grant in the policy store (the role hierarchy, the user's roles); the grantee holds that role's privileges on the next statement |
| NSQL-GOV-005 | v1 | `GRANT OWNERSHIP` moves the owner in the policy store; `KEEP CURRENT GRANTS` keeps the object's grants and `DROP CURRENT GRANTS` removes them in the same store transaction |
| NSQL-GOV-006 | v1 | Every change to `ACCOUNTADMIN` (drop, alter, rename, revoke) is refused and audited |
| NSQL-GOV-007 | v1 | A privilege that does not apply to the kind is rejected |
| NSQL-GOV-008 | v1 | A password in SQL text is a syntax error; `RESET PASSWORD` returns no secret |
| NSQL-GOV-009 | v1 | Refusals produce redacted audit events: no password, token or statement value |
| NSQL-POL-001 | v1.x | A row access policy is stored in the policy store as its `CREATE` with every branch, and attached to its table with the columns it reads |
| NSQL-POL-002 | v1.x | Rows returned under each role match the policy branches |
| NSQL-POL-003 | v1.x | `ELSE` applies to unnamed roles |
| NSQL-POL-004 | v1.x | A role named in two branches is rejected |
| NSQL-POL-005 | v1.x | A body that is not a `CASE` on `CURRENT_ROLE()` is `LAKESPACE_FEATURE_UNSUPPORTED` |
| NSQL-POL-006 | v1.x | Subqueries, UDFs, `CURRENT_USER()` and `IS_ROLE_IN_SESSION` in a branch are rejected |
| NSQL-POL-007 | v1.x | A masking branch may be the argument itself, `NULL`, a constant, `MASK_SHAPE`, `MASK_HASH`, `MASK_YEAR` or another expression of the argument |
| NSQL-POL-008 | v1.x | Masked values equal the policy's expected output per role |
| NSQL-POL-009 | v1.x | Attaching a mask to a column of another type than its argument is `LAKESPACE_TYPE_MISMATCH`, and nothing is attached |
| NSQL-POL-010 | v1.x | A role a branch names that the policy store does not have is `LAKESPACE_OBJECT_NOT_FOUND` at `CREATE`, and nothing is stored |
| NSQL-POL-011 | v1 | `CREATE TAG` and the `TAGS` property are rejected before P2 |

## MNT: maintenance

| ID | Phase | Case |
|---|---|---|
| NSQL-MNT-001 | v1 | `ALTER TABLE t OPTIMIZE` reduces file count; the rows are unchanged |
| NSQL-MNT-002 | v1 | `OPTIMIZE` applies deletion vectors into rewritten files |
| NSQL-MNT-003 | v1 | `OPTIMIZE WHERE` on a non-partition column is rejected |
| NSQL-MNT-004 | v1 | `EXPIRE SNAPSHOTS ... DRY RUN` lists and changes nothing |
| NSQL-MNT-005 | v1 | `EXPIRE SNAPSHOTS` keeps retention, the current snapshot, stream offsets and pinned snapshots |
| NSQL-MNT-006 | v1 | `REMOVE ORPHAN FILES` respects the storage safety floor |
| NSQL-MNT-007 | v1 | `OPTIMIZE TABLE t` is a syntax error with hint `ALTER TABLE t OPTIMIZE` |
| NSQL-MNT-008 | v1 | Maintenance inside `BEGIN` is `LAKESPACE_DDL_IN_TRANSACTION` |
| NSQL-MNT-009 | v1 | `SHOW TABLE HEALTH` returns the documented columns |

## VAL: admission validator (LANG-005)

These cases protect against the silent drops measured in
[the evidence](../sql-dialect-evidence/README.md).

| ID | Phase | Case |
|---|---|---|
| NSQL-VAL-001 | v1 | Every AST node and field reachable from the pinned sqlparser is listed in the allowlist as handled or rejected |
| NSQL-VAL-002 | v1 | A field added by an sqlparser upgrade and not in the allowlist rejects the statement |
| NSQL-VAL-003 | v1 | `AT`/`BEFORE` never reach `SqlToRel` unless rewritten to a snapshot scan |
| NSQL-VAL-004 | v1 | `CHANGES` never reaches `SqlToRel` unless rewritten to a change scan |
| NSQL-VAL-005 | v1 | `SAMPLE` never reaches `SqlToRel` unless rewritten to a sample operator |
| NSQL-VAL-006 | v1 | `CONNECT BY` is rejected |
| NSQL-VAL-007 | v1 | The plan for each rewritten clause contains the snapshot, change or sample node |
| NSQL-VAL-008 | v1 | Rejection happens before authorization lookups that would reveal object existence |
| NSQL-VAL-009 | v1 | The validator runs on the distributed path with the same result as the local path |

## PARSE: upstream parser regression (LANG-001)

| ID | Phase | Case |
|---|---|---|
| NSQL-PARSE-001 | v1 | The parser corpus parses to the same AST and display on the pinned sqlparser |
| NSQL-PARSE-002 | v1 | Lossy upstream cases (`CREATE OR ALTER`, `EXECUTE TASK`, generic `SHOW`) are intercepted by `LakeSpaceParser` |
| NSQL-PARSE-003 | v1 | Round trip: display of a parsed LakeSpace statement parses back to the same AST |
| NSQL-PARSE-004 | v1 | Upgrading sqlparser re-runs the corpus and the validator inventory as a blocking gate |

## ERR: error format (LANG-006)

| ID | Phase | Case |
|---|---|---|
| NSQL-ERR-001 | v1 | Every error has code, SQLSTATE, line and column, query ID and retry class |
| NSQL-ERR-002 | v1 | Messages quote names as written and never include data values, secrets or policy bodies |
| NSQL-ERR-003 | v1 | A misspelled column gets a `did you mean` hint |
| NSQL-ERR-004 | v1 | Each code in ADR-002 §5 maps to its SQLSTATE on every client protocol |
| NSQL-ERR-005 | v1 | A multi-statement script reports the statement index with the position |
