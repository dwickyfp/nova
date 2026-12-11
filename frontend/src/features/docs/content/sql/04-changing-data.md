---
title: Add, change, and delete rows
description: Use INSERT, INSERT OVERWRITE, UPDATE, DELETE and MERGE INTO, group changes in a transaction, and understand when LakeSpace asks you to confirm.
---

## What it is

These statements change the data in a table:

| Statement | What it does | Asks to confirm? |
| --- | --- | --- |
| `INSERT INTO ... VALUES` | Adds rows you type in. | No |
| `INSERT INTO ... SELECT` | Adds rows from a query. | No |
| `INSERT OVERWRITE INTO ... SELECT` | Replaces all rows with the rows from a query. | Yes |
| `UPDATE` | Changes existing rows. | Yes |
| `DELETE` | Removes rows. | Yes |
| `MERGE INTO` | Updates, inserts, or deletes rows by matching them to another table. | Yes, when it updates or deletes |

"Asks to confirm" means the worksheet shows **Run destructive query?** and
runs nothing until you click **Run query**. See
[Use the SQL worksheet](/docs/sql/sql-workspace#confirm-statements-that-change-or-delete-data).

Each statement saves all its rows at once, or none of them if it fails.

## Before you start

- Run the examples on [Create schemas and tables](/docs/sql/databases-and-tables)
  first. They create `customers` and `orders` in `lake.sql_demo`.
- Your active role needs `INSERT`, `UPDATE` or `DELETE` on the table, or its
  ownership. `UPDATE`, `DELETE`, `MERGE` and `INSERT OVERWRITE` also need to
  read the whole table: a role that reads it through a row filter or masked
  columns is refused, so it never changes rows it cannot see.

## Insert rows

```sql
USE SCHEMA lake.sql_demo;

INSERT INTO customers VALUES (5, 'Eko', 'Medan', DATE '2026-04-20');
```

Name the columns when you leave some out. The missing columns are empty
(`NULL`); a column declared `NOT NULL` must be given:

```sql
INSERT INTO orders (order_id, customer_id, order_date, amount) VALUES
  (106, 5, DATE '2026-05-07', 64.00);
```

The result shows the number of rows inserted.

## Insert from a query

```sql
CREATE TABLE orders_archive (
  order_id BIGINT NOT NULL,
  customer_id INT NOT NULL,
  order_date DATE NOT NULL,
  amount DECIMAL(10,2),
  status VARCHAR(20)
);

INSERT INTO orders_archive
SELECT * FROM orders WHERE order_date < DATE '2026-05-04';
```

`INSERT INTO ... BY NAME SELECT ...` matches the query's columns to the
table's by name instead of by position.

Replace everything in a table with a query's rows. Readers see the old rows
or the new ones, never a mix:

```sql
INSERT OVERWRITE INTO orders_archive
SELECT * FROM orders WHERE order_id = 104;
```

To load rows from a file, see
[Load data from files](/docs/sql/load-data-from-files).

## Update rows

```sql
UPDATE orders SET status = 'shipped' WHERE order_id = 101;
```

LakeSpace asks you to confirm, then reports the rows updated.

> **Warning:** Always include a `WHERE` clause. Without one, every row in the
> table changes.

To use values from another table, name it with `FROM` and join it in the
`WHERE` condition:

```sql
UPDATE orders
SET status = 'priority'
FROM customers c
WHERE c.customer_id = orders.customer_id AND c.city = 'Surabaya';
```

An `UPDATE` fails when a row it changes matches more than one row of the
other table, because the new value would be ambiguous. Without `FROM`, the
condition and the new values can use only the table's own columns;
subqueries are not available yet.

## Delete rows

```sql
DELETE FROM orders WHERE order_id = 105;
```

`DELETE ... USING other_table WHERE ...` deletes the rows that match another
table. To remove every row and keep the table, write `DELETE FROM` without
`WHERE`. `TRUNCATE TABLE` is not LakeSpace SQL.

## Merge changes from another table

`MERGE INTO` compares a **target** table with a **source** table or query,
row by row, using the `ON` condition. For each source row:

- `WHEN MATCHED ... THEN UPDATE SET ...` changes the matching target row;
- `WHEN MATCHED ... THEN DELETE` removes the matching target row;
- `WHEN NOT MATCHED ... THEN INSERT ...` adds a new row.

A statement can have several `WHEN MATCHED` clauses, each with an optional
condition (`WHEN MATCHED AND s.qty = 0 THEN DELETE`), and one
`WHEN NOT MATCHED` clause, which may also have a condition. A matched row
takes the first clause whose condition holds; a row no clause takes is left
as it is. Inside `BEGIN ... COMMIT`, write the clauses without conditions
and filter the source query instead, as below.

Suppose `order_updates` holds changes to apply:

```sql
CREATE TABLE order_updates (
  order_id BIGINT NOT NULL,
  customer_id INT,
  order_date DATE,
  amount DECIMAL(10,2),
  status VARCHAR(20)
);

INSERT INTO order_updates VALUES
  (102, 1, DATE '2026-05-03', 85.00, 'shipped'),
  (103, 2, DATE '2026-05-03', 0, 'cancelled'),
  (107, 2, DATE '2026-05-08', 64.00, 'new');
```

Update matching orders and add new ones, leaving out the cancelled changes:

```sql
MERGE INTO orders AS t
USING (SELECT * FROM order_updates WHERE status <> 'cancelled') AS s
ON t.order_id = s.order_id
WHEN MATCHED THEN
  UPDATE SET amount = s.amount, status = s.status
WHEN NOT MATCHED THEN
  INSERT (order_id, customer_id, order_date, amount, status)
  VALUES (s.order_id, s.customer_id, s.order_date, s.amount, s.status);
```

Then remove the cancelled ones, using a query as the source:

```sql
MERGE INTO orders AS t
USING (SELECT order_id FROM order_updates WHERE status = 'cancelled') AS s
ON t.order_id = s.order_id
WHEN MATCHED THEN DELETE;

SELECT * FROM orders ORDER BY order_id;
```

```text
order_id  customer_id  order_date  amount  status
101       1            2026-05-01  120.00  shipped
102       1            2026-05-03  85.00   shipped
104       3            2026-05-04  310.25  new
106       5            2026-05-07  64.00   NULL
107       2            2026-05-08  64.00   new
```

- An update value can be any expression over the target row and its source
  row, such as `SET amount = t.amount + s.amount`. Every value reads the
  target row as it was before the update.
- Each target row may match at most one source row; otherwise the statement
  fails and changes nothing. Remove duplicates from the source first.

### Match columns by name

When the source uses the target's column names, you do not have to list the
columns. `UPDATE ALL BY NAME` and `INSERT ALL BY NAME` copy each source
column into the target column with the same name, whatever order the columns
are in.

```sql
CREATE TABLE stock (item_id BIGINT NOT NULL, qty INT, shelf VARCHAR(10));
INSERT INTO stock VALUES (1, 5, 'A2'), (2, 0, 'B1');

CREATE TABLE stock_counts (qty INT, item_id BIGINT NOT NULL);
INSERT INTO stock_counts VALUES (12, 1), (3, 3);

MERGE INTO stock AS t
USING stock_counts AS s
ON t.item_id = s.item_id
WHEN MATCHED THEN UPDATE ALL BY NAME
WHEN NOT MATCHED THEN INSERT ALL BY NAME;

SELECT * FROM stock ORDER BY item_id;
```

```text
item_id  qty  shelf
1        12   A2
2        0    B1
3        3    NULL
```

- `UPDATE ALL BY NAME` changes the columns the source has and keeps the rest:
  item 1 keeps its shelf.
- `INSERT ALL BY NAME` fills the columns the source has. Every other column
  gets its default value, or `NULL` if it has none.
- Every source column needs a target column with the same name and type.
  Otherwise the statement fails and changes nothing. Leave extra columns out
  of the source query.

## Group changes in a transaction

`BEGIN` starts a transaction: the changes after it are saved together at
`COMMIT`, or not at all after `ROLLBACK`. Other sessions see them only after
`COMMIT`. In the worksheet a transaction lives within one run, so put
`BEGIN` and `COMMIT` in the same script:

```sql
BEGIN;
INSERT INTO orders_archive SELECT * FROM orders WHERE status = 'shipped';
DELETE FROM orders_archive WHERE amount < 50;
COMMIT;
```

- A transaction changes one table. Changing a second table, or running
  `CREATE`, `DROP`, `ALTER`, `GRANT` or `USE` inside it, is refused.
- After a statement in a transaction fails, the transaction is rolled back
  and nothing in it is saved.
- A run that ends with an open transaction rolls it back, and the result says
  so.
- `START TRANSACTION` and `BEGIN TRANSACTION` are not LakeSpace SQL; write
  `BEGIN`.

## Limits and errors

| Message | What it means |
| --- | --- |
| `TRUNCATE is not a LakeSpace statement` | Use `DELETE FROM <table>` or `INSERT OVERWRITE INTO`. |
| `INSERT names its target with INTO` | Write `INSERT OVERWRITE INTO <table>`. |
| `LAKESPACE_DML_NONDETERMINISTIC` | A row matched more than one source row in an `UPDATE ... FROM` or `MERGE`. Nothing was changed. |
| `LAKESPACE_SERIALIZATION_CONFLICT` | Another writer changed the table first. Run the statement or transaction again. |
| `LAKESPACE_CONSTRAINT_VIOLATION` | A `NOT NULL` column got no value. Nothing was saved. |
| `source column ... has no target column of that name` | A `MERGE` with `ALL BY NAME` read a column the target does not have. Leave it out of the source query. Nothing was changed. |
| `LAKESPACE_VALUE_TOO_LONG` | A value is longer than its `VARCHAR(n)` column. Nothing was saved. |
| `role ... does not hold UPDATE on table ...` | Your active role may not change this table. |

- A script that contains a statement needing confirmation does not run at all
  until you confirm.
- Outside a transaction, each statement is saved when it runs. If a script
  stops halfway, the statements before the failure have already been saved.
- When LakeSpace cannot tell whether a change was saved, the error says the
  outcome is unknown. Check the table, or run `DESCRIBE QUERY '<query ID>'`
  with the query ID from the result, before you run the change again.
