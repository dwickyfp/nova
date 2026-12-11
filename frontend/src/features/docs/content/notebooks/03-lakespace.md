---
title: Query and change LakeSpace data with lakespace
description: Connect the notebook's DuckDB to LakeSpace with one call, run LakeSpace SQL through it, and work with the results in DuckDB and Python.
---

## What it is

A notebook runs DuckDB 2.0. `lakespace.connect()` returns that DuckDB
connection, already signed in to LakeSpace as you, under your active role.
Through it you run LakeSpace SQL on LakeSpace tables, and work with the results
in ordinary DuckDB SQL and the DuckDB Python API, as described in the
[DuckDB 2.0 documentation](https://duckdb.org/docs/2.0/).

## Connect

Start a notebook runtime, then run this Python cell:

```python
import lakespace
con = lakespace.connect()
con.sql('SELECT 42').fetchall()
```

It returns `[(42,)]`. SQL cells and `duckdb.sql(...)` use the same connection.

LakeSpace is attached under the catalog name `lakespace`. Connected sources
appear under their connection names. DuckDB lists them:

```python
con.sql("SELECT database_name FROM duckdb_databases() WHERE type = 'mysql' ORDER BY 1").fetchall()
```

The result includes `('lakespace',)`. Notebooks written before LakeSpace
was renamed may still read tables as `nova.<database>.<table>`; that earlier
name is read-only, so change those cells to `lakespace` before they write.

## Before you start

Your active role needs permission on the tables you use. Create an example
schema and table in the SQL worksheet first, in a database where your role
may create schemas:

```sql
CREATE SCHEMA lake.notebook_demo;
CREATE TABLE lake.notebook_demo.orders (id INT NOT NULL, amount INT);
```

## Run LakeSpace SQL

`mysql_query('lakespace', '<LakeSpace SQL>')` runs a query in LakeSpace and
returns its rows to DuckDB. Name LakeSpace tables in full, as
`database.schema.table`. Filters, joins and aggregates in the LakeSpace SQL
run in LakeSpace, so only the result comes back:

```python
con.sql("SELECT * FROM mysql_query('lakespace', 'SELECT CURRENT_ROLE()')").fetchall()
```

The result contains your active role.

`mysql_execute('lakespace', '<LakeSpace SQL>')` runs a statement that returns no
rows, such as an `INSERT`, `UPDATE`, `DELETE` or `MERGE INTO`. It runs as
you, under your active role:

```python
con.sql("CALL mysql_execute('lakespace', 'INSERT INTO lake.notebook_demo.orders VALUES (1, 100), (2, 200)')")
con.sql("SELECT * FROM mysql_query('lakespace', 'SELECT id, amount FROM lake.notebook_demo.orders ORDER BY id')").fetchall()
```

This returns `[(1, 100), (2, 200)]`.

## Work with the result in DuckDB

A `mysql_query` result is an ordinary DuckDB relation. Everything DuckDB
offers works on it: joins with local files and DataFrames, `FROM`-first
queries, `GROUP BY ALL`, `PIVOT`, window functions with `QUALIFY`, macros,
`SUMMARIZE`, the relational API and `COPY ... TO` a local file. For example:

```python
orders = con.sql("SELECT * FROM mysql_query('lakespace', 'SELECT id, amount FROM lake.notebook_demo.orders')")
orders.aggregate("sum(amount) AS total").fetchall()
```

returns `[(300,)]`, and `orders.df()` gives a pandas DataFrame.

## Change tables

Write the change in LakeSpace SQL and run it with `mysql_execute`. A
readable table is not necessarily writable: your role decides.

```python
con.sql("CALL mysql_execute('lakespace', 'UPDATE lake.notebook_demo.orders SET amount = 120 WHERE id = 1')")
con.sql("CALL mysql_execute('lakespace', 'DELETE FROM lake.notebook_demo.orders WHERE id = 2')")
con.sql("SELECT * FROM mysql_query('lakespace', 'SELECT id, amount FROM lake.notebook_demo.orders ORDER BY id')").fetchall()
```

This returns `[(1, 120)]`.

To keep a result as a new LakeSpace table, create it from a query:

```python
con.sql("CALL mysql_execute('lakespace', 'CREATE TABLE lake.notebook_demo.big_orders AS SELECT * FROM lake.notebook_demo.orders WHERE amount >= 100')")
```

## Limits and errors

- Each statement takes effect when it runs. To change a table in one step,
  write one statement, such as `MERGE INTO` or `INSERT OVERWRITE INTO`.
- `UPDATE`, `DELETE`, `MERGE INTO` and `INSERT OVERWRITE` run without the
  worksheet's confirmation dialog. Check the `WHERE` condition before you
  run them.
- Inside the quoted LakeSpace SQL, write each single quote twice, for
  example `'SELECT * FROM t WHERE region = ''north'''`.
- LakeSpace SQL is not DuckDB SQL: use LakeSpace types and functions in the
  quoted statement. See [LakeSpace SQL reference](/docs/sql/lakespace-sql-reference).
- DuckDB 2.0 relations have no `fetchone()`; use `.limit(1).fetchall()`. A
  result you started reading must be read to the end before the connection runs
  another query: `.arrow()` returns a reader, so use `.arrow().read_all()`.
- Connected Postgres and Snowflake sources are read-only through this
  connection.
- If a write times out or the connection ends, its outcome is uncertain. Query
  the table before repeating it; repeating an `INSERT` can duplicate rows.
- Restarting the kernel clears local tables and variables. Run the import and
  `lakespace.connect()` again.
- If the runtime cannot reach LakeSpace, a query that names `lakespace`
  raises `LakeSpaceError` with "LakeSpace tables are not available in this
  runtime". See
  [When LakeSpace data is unavailable](/docs/notebooks/sql-and-python#when-lakespace-data-is-unavailable).
