---
name: create-table
title: Create a LakeSpace table
summary: Author CREATE TABLE DDL the LakeSpace engine accepts, with columns, partitioning, CTAS and replacement.
triggers: create table, buat tabel, new table, add table, ddl table, partition table, ctas, create table as select, replace table
source: docs/architecture/native-engine/grammar/ddl.md
---

# Skill: create-table

Author `CREATE TABLE` DDL for the LakeSpace engine. Every table is a managed
Iceberg table. Draft when asked for SQL; use query_mutate with approval only
when the user asks to execute it.

## Rules

- Name the table `database.schema.table`, or `schema.table` when a database is
  selected.
- Columns take LakeSpace types: `BIGINT`, `INT`, `SMALLINT`, `DOUBLE`,
  `DECIMAL(p, s)`, `BOOLEAN`, `VARCHAR`, `VARCHAR(n)`, `DATE`, `TIMESTAMP`,
  `TIMESTAMPTZ`, `ARRAY(t)`, `MAP(k, v)`, `STRUCT(name t, ...)` and `VARIANT`.
- Column options are `NOT NULL` and `COMMENT = '...'`. `DEFAULT` in
  `CREATE TABLE` is refused; add the column afterwards with
  `ALTER TABLE ... ADD COLUMN c t DEFAULT <constant>` when a default is needed.
- Partition with Iceberg transforms: `PARTITION BY (col, YEAR(ts), MONTH(ts),
  DAY(ts), HOUR(ts), BUCKET(16, id), TRUNCATE(4, name))`.
- Table properties are `COMMENT = '...'` and `RETENTION = <days> DAYS`.
- There is no key model, `DISTRIBUTED BY`, `BUCKETS`, `PROPERTIES (...)`,
  `ENGINE` or `USING` clause. `PRIMARY KEY` and `CLUSTER BY` in `CREATE TABLE`
  are refused. Never write them.
- `IF NOT EXISTS` on an existing table creates nothing and returns a notice.

## Minimal template

```sql
CREATE TABLE IF NOT EXISTS <db>.<schema>.<table> (
  <id_col>   BIGINT NOT NULL,
  <time_col> TIMESTAMPTZ,
  <payload>  VARCHAR
);
```

## Variants

Partitioned events:

```sql
CREATE TABLE analytics.public.events (
  event_id   BIGINT NOT NULL,
  event_time TIMESTAMPTZ,
  kind       VARCHAR COMMENT = 'what happened'
) PARTITION BY (DAY(event_time), BUCKET(16, event_id));
```

Create and fill in one step. Without a column list the table takes the query's
names and types; with one, the query's columns are cast by position:

```sql
CREATE TABLE analytics.public.daily_totals AS
SELECT order_date, SUM(amount) AS total
FROM sales.public.orders
GROUP BY order_date;
```

Replace a table with a new, empty one (needs ownership of the old table; the old
one stays restorable with `UNDROP TABLE ... RENAME TO` within its retention):

```sql
CREATE OR REPLACE TABLE analytics.public.staging (id BIGINT, note VARCHAR);
```

Create the database or schema first when needed:

```sql
CREATE DATABASE IF NOT EXISTS analytics;
CREATE SCHEMA IF NOT EXISTS analytics.public;
```

## Notes and caveats

- Changing a column type in place accepts only widening promotions such as
  `INT` to `BIGINT`. Otherwise rebuild with `CREATE TABLE ... AS SELECT`.
- `CREATE OR REPLACE TABLE ... AS SELECT` is refused; drop or rename first.
- `CREATE TABLE` needs `CREATE` on the schema, and the creating role owns the table.
- When unsure of a clause, use `search_knowledge` and `validate_sql` rather than
  guessing, and say which part is uncertain.
- Cap the reply to the DDL plus a one-line rationale for the partitioning
  choice. Do not execute a drafting request.
