---
title: Views and dynamic tables
description: Save a query as a view, or keep its results stored and refreshed as a dynamic table.
---

## What it is

- A **view** is a saved query with a name. It stores no data; each time you
  query the view, LakeSpace runs the saved query.
- A **dynamic table** stores a query's results like a table and **refreshes**
  them, so they are never older than the lag you choose. Queries against it
  are fast because the work is already done. It takes the place of a
  materialized view.

## Before you start

- Run the examples on [Create schemas and tables](/docs/sql/databases-and-tables)
  and [Add, change, and delete rows](/docs/sql/changing-data) first. They
  create `customers` and `orders` in `lake.sql_demo`.
- Your active role needs `CREATE` on the schema for a view, `CREATE DYNAMIC
  TABLE` for a dynamic table, and `SELECT` on the tables the query reads.

## Create and use a view

```sql
USE SCHEMA lake.sql_demo;

CREATE VIEW customer_spend AS
SELECT c.customer_id, c.name, c.city, SUM(o.amount) AS total_spent
FROM customers c
JOIN orders o ON o.customer_id = c.customer_id
GROUP BY c.customer_id, c.name, c.city;

SELECT * FROM customer_spend ORDER BY total_spent DESC, name;
```

```text
customer_id  name   city     total_spent
3            Citra  Jakarta  310.25
1            Ana    Jakarta  205.00
2            Budi   Bandung  64.00
5            Eko    Medan    64.00
```

A view runs as the reader: whoever queries it needs `SELECT` on the view and
on the tables it reads, and their row filters and masks apply. A view never
shows more than the reader could read from the tables.

## Change or replace a view

`CREATE OR REPLACE VIEW` changes the saved query. The view keeps its grants
and the views that read it:

```sql
CREATE OR REPLACE VIEW customer_spend AS
SELECT c.customer_id, c.name, SUM(o.amount) AS total_spent, COUNT(*) AS orders
FROM customers c
JOIN orders o ON o.customer_id = c.customer_id
GROUP BY c.customer_id, c.name;

CREATE VIEW jakarta_customers AS
SELECT * FROM customers WHERE city = 'Jakarta';
```

See your views and a view's columns:

```sql
SHOW VIEWS IN SCHEMA lake.sql_demo;
DESCRIBE VIEW jakarta_customers;
```

A view's column types are fixed when you create it. If a table it reads
changes so that the view no longer returns those types, the view is marked
invalid and reading it fails until you replace it.

## Create a dynamic table

A dynamic table needs a **target lag**: how old its rows may be. LakeSpace
refreshes it on its own to stay within that lag:

```sql
CREATE DYNAMIC TABLE city_revenue
  TARGET_LAG = 1 HOUR
AS
SELECT c.city, SUM(o.amount) AS revenue, COUNT(*) AS orders
FROM orders o
JOIN customers c ON c.customer_id = o.customer_id
GROUP BY c.city;
```

The first refresh starts when you create the table. Until it has finished,
reading the table is refused; try again a moment later:

```sql waits
SELECT * FROM city_revenue ORDER BY city;
```

```text
city     revenue  orders
Bandung  64.00    1
Jakarta  515.25   3
Medan    64.00    1
```

A dynamic table is read-only: only its refreshes change it.

## Refresh, pause and check a dynamic table

Refresh it now, pause its refreshes, and start them again:

```sql
ALTER DYNAMIC TABLE city_revenue REFRESH;
ALTER DYNAMIC TABLE city_revenue SUSPEND;
ALTER DYNAMIC TABLE city_revenue RESUME;
```

A paused dynamic table keeps its last rows, and `REFRESH` still works.

```sql
SHOW DYNAMIC TABLES IN SCHEMA lake.sql_demo;
DESCRIBE DYNAMIC TABLE city_revenue;
```

`DESCRIBE DYNAMIC TABLE` shows the target lag, the refresh mode LakeSpace
chose and used, and the state and time of the last refresh.

- `REFRESH_MODE = AUTO` (the default) updates only the new rows when the
  query allows it, for example a filter over one table, and otherwise runs
  the whole query again. `FULL` always runs the whole query.
  `INCREMENTAL` is refused when the query cannot be updated row by row.
- `TARGET_LAG = DOWNSTREAM` refreshes only when a dynamic table that reads
  this one needs it.
- `INITIALIZE = ON_SCHEDULE` waits for the first scheduled refresh instead of
  refreshing at once.

## Who may read a dynamic table

Your active role needs `SELECT` on the dynamic table and, at the time you
read it, access to every table its query reads, with the same row filters
and masks that produced the stored rows. If a table's policy changes, reading
can be refused until the next refresh. A refresh runs as the role that
created the dynamic table.

Time travel with `AT` or `BEFORE` is not available on a dynamic table.

## Remove views and dynamic tables

```sql
DROP VIEW jakarta_customers;
DROP DYNAMIC TABLE city_revenue;
```

Both ask you to confirm before they run. A table that a view reads cannot be
dropped until you drop the view, unless you add `CASCADE` to drop them
together.

If a refresh of the dynamic table is running, `DROP DYNAMIC TABLE` waits for it
to finish before it drops the table.

## Limits and errors

| Message | What it means |
| --- | --- |
| `there is no materialized view` | Materialized views are not LakeSpace SQL. Create a dynamic table. |
| `LAKESPACE_DEPENDENT_OBJECTS` | A view reads the table or view you are dropping or replacing. Drop or change the view first, or add `CASCADE`. |
| `LAKESPACE_TYPE_MISMATCH` on a view | The view is invalid: a table it reads changed. Replace the view. |

- `ALTER VIEW ... AS` and `SHOW CREATE VIEW` are not LakeSpace SQL. Use
  `CREATE OR REPLACE VIEW` and `DESCRIBE VIEW`.
- A view or dynamic table cannot read a stage. Load the files into a table
  first.
