---
title: Create schemas and tables
description: Create a schema and tables with column types and partitions, copy a table from a query, look at what exists, and change or remove tables.
---

## What it is

LakeSpace keeps data in **tables**. A table stores rows in named columns, and
every column has a **type**: a number, text, a date and so on.

Tables are grouped in **schemas**, and schemas in **databases**. A table's
full name has three parts, `database.schema.table`, for example
`lake.sql_demo.orders`. Once you choose a schema with `USE SCHEMA`, a short
name such as `orders` is enough.

## Before you start

- The examples use the schema `sql_demo` in the database `lake`. Creating a
  schema needs `CREATE` on the database; creating a table needs `CREATE` on
  the schema. If you are refused, ask an administrator for them, or for a
  schema you may use.
- To make a database of your own, see
  [Create a database](/docs/data/iceberg-catalogs#create-a-database).
- Run the examples in a SQL file in **Workspaces**, in page order. See
  [Use the SQL worksheet](/docs/sql/sql-workspace). The next SQL guides use
  the same tables.

## Create a schema

```sql
CREATE SCHEMA lake.sql_demo COMMENT = 'Examples for the SQL guides';
USE SCHEMA lake.sql_demo;
```

`USE SCHEMA` makes the schema current for the SQL file, so the statements
after it can use short table names.

## Create a table

Give each column a name and a type. `NOT NULL` refuses rows without a value
in that column, and `COMMENT` describes a column or the table:

```sql
CREATE TABLE customers (
  customer_id INT NOT NULL,
  name VARCHAR(100),
  city VARCHAR(50),
  signup_date DATE
) COMMENT = 'People who bought from us';

CREATE TABLE orders (
  order_id BIGINT NOT NULL,
  customer_id INT NOT NULL,
  order_date DATE NOT NULL,
  amount DECIMAL(10,2) COMMENT = 'Order total',
  status VARCHAR(20)
);

INSERT INTO customers VALUES
  (1, 'Ana', 'Jakarta', DATE '2026-01-15'),
  (2, 'Budi', 'Bandung', DATE '2026-02-03'),
  (3, 'Citra', 'Jakarta', DATE '2026-03-20'),
  (4, 'Dewi', 'Surabaya', DATE '2026-04-11');

INSERT INTO orders VALUES
  (101, 1, DATE '2026-05-01', 120.00, 'new'),
  (102, 1, DATE '2026-05-03', 80.50, 'new'),
  (103, 2, DATE '2026-05-03', 42.00, 'new'),
  (104, 3, DATE '2026-05-04', 310.25, 'new'),
  (105, 4, DATE '2026-05-06', 15.00, 'new');
```

Every table is an Iceberg table. There is no key type or distribution to
choose: write the columns and, for a large table, its partitions.

## Column types

| Type | Holds |
| --- | --- |
| `SMALLINT`, `INT`, `BIGINT` | Whole numbers. |
| `DECIMAL(p,s)` | Exact numbers with `p` digits, `s` of them after the point, such as money. |
| `REAL`, `DOUBLE` | Approximate numbers. |
| `VARCHAR(n)`, `VARCHAR` | Text, at most `n` characters when you give `n`. |
| `BOOLEAN` | `TRUE` or `FALSE`. |
| `DATE` | A day, written `DATE '2026-05-01'`. |
| `TIMESTAMP` | A date and time without a time zone, written `TIMESTAMP '2026-05-01 09:00:00'`. |
| `TIMESTAMPTZ` | A moment in time, with a time zone. |
| `VARIANT` | JSON-like values: objects, arrays, text and numbers. |
| `ARRAY(T)`, `MAP(K, V)`, `STRUCT(...)` | Lists, maps and records of other types. |
| `BINARY` | Bytes. |

Each type has one name. Other spellings are refused with the name to use:
`INTEGER` is `INT`, `TEXT` and `STRING` are `VARCHAR`, `DATETIME` is
`TIMESTAMP`, and `JSON` is `VARIANT`.

## Partitions

A **partition** splits a large table by a column's value, so a query that
filters on that column reads only the matching parts. Name the column, or a
day, month, year or hour of a date or time column:

```sql
CREATE TABLE events (
  event_time TIMESTAMP NOT NULL,
  event_type VARCHAR(30),
  payload VARIANT
) PARTITION BY (DAY(event_time));

INSERT INTO events VALUES
  (TIMESTAMP '2026-05-01 09:00:00', 'login', PARSE_JSON('{"user": "ana"}')),
  (TIMESTAMP '2026-05-01 09:15:00', 'purchase', PARSE_JSON('{"user": "budi", "amount": 120}'));
```

Each row is stored in the partition for its day. LakeSpace makes partitions
as rows arrive; you never create them yourself. The JSON example in
[Query data with SELECT](/docs/sql/querying-data#read-json-values) reads these
rows.

Partition by more than one column, and keep a dropped table restorable for
seven days instead of one:

```sql
CREATE TABLE monthly_targets (
  month_start DATE NOT NULL,
  city VARCHAR(50) NOT NULL,
  target DECIMAL(12,2)
) PARTITION BY (MONTH(month_start), city) RETENTION = 7 DAYS;
```

## Create a table from a query

`CREATE TABLE ... AS` makes the table and fills it with the query's rows in
one step. Other sessions see the whole table or none of it:

```sql
CREATE TABLE big_orders AS
SELECT order_id, customer_id, amount FROM orders WHERE amount > 100;
```

Without a column list the table takes the query's column names and types.
With a list, the query's columns are matched to it by position:

```sql
CREATE TABLE order_totals (order_id BIGINT NOT NULL, amount DECIMAL(12,2))
AS SELECT order_id, amount FROM orders;
```

- The query reads only the rows and values your role can see, and your role
  owns the new table.
- `CREATE TABLE IF NOT EXISTS ... AS` does nothing when the table exists.
- `CREATE OR REPLACE TABLE ... AS` and a query that reads a stream are not
  available yet. Drop the table first, or create it and then insert the
  rows.

## Look at what exists

```sql
SHOW SCHEMAS IN DATABASE lake;
SHOW TABLES;
SHOW TABLES IN lake.sql_demo;
SHOW TABLES LIKE 'order%';
SHOW COLUMNS IN TABLE orders;
```

`SHOW` returns the same rows as the matching `information_schema` view,
which you can filter like any table:

```sql
SELECT name, owner_role, created_at, comment
FROM lake.information_schema.tables
WHERE schema_name = 'sql_demo'
ORDER BY name;
```

You can also browse all of this without SQL in
[Database Explorer](/docs/data/database-explorer).

## Change a table

```sql
ALTER TABLE customers ADD COLUMN email VARCHAR(200) COMMENT = 'Contact email';
ALTER TABLE customers RENAME COLUMN email TO contact_email;
ALTER TABLE customers SET COMMENT = 'People who bought from us, with contacts';
```

A new column must allow empty values; existing rows have none in it.
Removing a column asks you to confirm first:

```sql
ALTER TABLE customers DROP COLUMN contact_email;
```

Renaming a table with `ALTER TABLE ... RENAME TO` is not available yet.
A column can be widened in place, for example from `INT` to `BIGINT`, with
`ALTER TABLE ... ALTER COLUMN ... SET DATA TYPE`. Other type changes need a
new table made with `CREATE TABLE ... AS`.

## Remove and restore tables

`DROP TABLE` asks you to confirm. A dropped table can be restored with
`UNDROP TABLE` while it is within its retention (one day unless the table
sets `RETENTION`):

```sql
DROP TABLE big_orders;
UNDROP TABLE big_orders;
```

With `IF EXISTS`, dropping something that is not there does nothing and
reports that nothing was dropped, if your role may use the schema. This holds
for every kind of object: `DROP TABLE`, `VIEW`, `STREAM`, `TASK`, `PIPE`,
`DYNAMIC TABLE`, `STAGE`, `FUNCTION` and `SCHEMA`. To drop something that does
exist, your role still needs `DROP` on it or must own it:

```sql
DROP TABLE IF EXISTS old_orders;
```

To remove every row and keep the table, use `DELETE FROM orders` or
`INSERT OVERWRITE INTO`; see
[Add, change, and delete rows](/docs/sql/changing-data). Only run the next
statement when you have finished the SQL guides; it removes the schema and
every table in it:

```sql no-run
DROP SCHEMA lake.sql_demo CASCADE;
```

To remove a whole database you created, with every schema in it, use
`DROP DATABASE`; see
[Drop a database](/docs/data/iceberg-catalogs#drop-a-database).

## Limits and errors

| Message | What it means |
| --- | --- |
| `duplicate is not a LakeSpace table clause` | `DUPLICATE KEY`, `UNIQUE KEY`, `AGGREGATE KEY`, `DISTRIBUTED BY`, `BUCKETS` and `PROPERTIES (...)` are not LakeSpace SQL. Write the columns and `PARTITION BY (...)`. |
| `PRIMARY KEY is not served yet` | Leave the key out; `UPDATE`, `DELETE` and `MERGE` work on every table. |
| `a column DEFAULT is not served yet` | Leave the default out and give the value in each `INSERT`. |
| `datetime is not a LakeSpace type` | Use `TIMESTAMP`. The message names each type spelling LakeSpace does not use. |
| `CREATE TABLE ... LIKE is not a LakeSpace form` | Write the columns, or use `CREATE TABLE ... AS` with a query. |
| `table ... already exists` | Pick another name, add `IF NOT EXISTS`, or use `CREATE OR REPLACE TABLE`. |
| `role ... does not hold CREATE on schema ...` | Your active role may not create tables in that schema. |
