# Module 17: Query Profile

> Inspect query plans and what a query did.

> **Implementation status.** On LakeSpace, a query's plan comes from
> `EXPLAIN` and its execution figures from the gateway's query inspector
> (`SHOW QUERIES`, `DESCRIBE QUERY`)
> ([DDL grammar](architecture/native-engine/grammar/ddl.md), sections 7 and 9).
> StarRocks query profiles (`ANALYZE PROFILE`, the FE `/api/profile` endpoint,
> `EXPLAIN VERBOSE`, `information_schema.be_metrics`, fragment, exchange and
> tablet statistics) were removed with StarRocks at the W5 cutover. There is
> no operator-level profile graph.

---

## Features

### EXPLAIN

```sql
-- Logical plan of a query
EXPLAIN SELECT * FROM orders WHERE order_date > '2026-01-01';
EXPLAIN LOGICAL SELECT ...;
```

- `EXPLAIN` returns `plan_type` and `plan` rows: the optimized logical plan
  (`logical_plan`), then a `lakespace_policy` row for each table whose row
  access or masking policy applies to the active role. Policy expressions and
  secrets are left out.
- `EXPLAIN` authorizes the query as running it would, and needs the same
  privileges.
- Served for queries only. `EXPLAIN PHYSICAL` and `EXPLAIN DISTRIBUTED`
  (*explain shows logical plans only*), `EXPLAIN ANALYZE` (*explain analyze is
  not served yet*) and `EXPLAIN` of `INSERT`, DDL or other statements are
  `LAKESPACE_FEATURE_UNSUPPORTED`, so an `EXPLAIN` never writes.

### Query inspector

```sql
SHOW QUERIES;                    -- your own statements, newest first
SHOW QUERIES IN USER analyst;    -- another user (ACCOUNTADMIN)
SHOW QUERIES IN ACCOUNT;         -- everyone (ACCOUNTADMIN)
DESCRIBE QUERY '<query_id>';
CANCEL QUERY '<query_id>';
```

`SHOW QUERIES` columns: `query_id`, `user_name`, `role_name`, `pool`, `kind`
(`read` or `write`), `state` (`running`, `succeeded`, `failed`, `cancelled`,
`interrupted`), `error_code`, `reason`, `started_at`, `finished_at`,
`rows_scanned`, `bytes_read`, `estimated_rows`, `peak_memory_bytes`,
`cpu_time_ms` and `rows_produced`. It never returns a statement's text.

- The counts are final once a query ended, and show progress while it runs on
  the gateway instance asked (for example "2 of about 5 rows scanned").
- `DESCRIBE QUERY` returns the same columns for one statement plus
  `function_calls`: the rows each user SQL function or AI function was
  evaluated for, such as `{"sales.public.net_price":120}`.
- `CANCEL QUERY` stops your own statement from any of your sessions, or any
  statement under `ACCOUNTADMIN` (audited). An unknown or finished ID is
  `LAKESPACE_OBJECT_NOT_FOUND`.
- These statements run beside the workload pool, so they work while the pool
  is full.

---

## Query History

**Monitor → Queries** collects SQL activity in four tabs:

| Tab | What it shows |
|-----|---------------|
| **Running now** | Statements running now, refreshed every 5 seconds; open one to see its SQL or stop it |
| **History** | Statements that ran through LakeSpace, newest first, with user, database, status, duration and rows; filter, export to CSV, copy the query ID |
| **Cost** | Query counts, errors, slow queries, and per-query duration, **CPU time** and rows |
| **Autopilot** | Queries that became slower than usual, with suggested and tested improvements |

**CPU time** is the time the engine spent computing, summed over its
parallel work, so it can be longer than the duration. Use the query ID from
**History** with `DESCRIBE QUERY` for the full figures.
