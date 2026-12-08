---
title: Query data with SELECT
description: Filter, sort, join, group, and summarize data with SELECT, including CTEs, window functions, JSON values and common functions.
---

## What it is

`SELECT` reads data. It never changes anything, so you can experiment freely.
The examples on this page use the tables `customers`, `orders` and `events`
created in [Create schemas and tables](/docs/sql/databases-and-tables).

## Before you start

- Run the examples on [Create schemas and tables](/docs/sql/databases-and-tables)
  first. The results below assume that you have not yet run the examples on
  [Add, change, and delete rows](/docs/sql/changing-data).
- Your active role needs `SELECT` on the tables you query. Row filters and
  column masks on a table apply to what you read.

## Filter and sort

```sql
USE SCHEMA lake.sql_demo;

SELECT name, city
FROM customers
WHERE city = 'Jakarta'
ORDER BY name;
```

```text
name   city
Ana    Jakarta
Citra  Jakarta
```

Skip rows and limit how many come back:

```sql
SELECT order_id FROM orders ORDER BY amount DESC LIMIT 2 OFFSET 1;
```

```text
order_id
101
102
```

Write "not equal" as `<>`, and text in single quotes. Dates and times are
compared with typed values such as `DATE '2026-05-03'`; text is not turned
into a date by itself:

```sql
SELECT order_id, amount
FROM orders
WHERE order_date >= DATE '2026-05-03' AND customer_id <> 4
ORDER BY order_id;
```

## Join tables

An inner join keeps rows that match in both tables. `GROUP BY` and `HAVING`
summarize the result:

```sql
SELECT c.name, COUNT(*) AS order_count, SUM(o.amount) AS total_spent
FROM customers c
JOIN orders o ON o.customer_id = c.customer_id
GROUP BY c.name
HAVING SUM(o.amount) > 50
ORDER BY total_spent DESC;
```

```text
name   order_count  total_spent
Citra  1            310.25
Ana    2            200.50
```

A left join keeps every customer, with empty values where nothing matches:

```sql
SELECT c.name, o.order_id
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.customer_id AND o.amount > 100
ORDER BY c.name;
```

```text
name   order_id
Ana    101
Budi   NULL
Citra  104
Dewi   NULL
```

You can also join to a table of another database by its full name,
`database.schema.table`, for example a database linked to a connected
source. See [Connections and external catalogs](/docs/data/connections-and-catalogs).

## Subqueries, CTEs, and UNION

A **CTE** (`WITH ...`) names a query so you can use it like a table:

```sql
WITH spend AS (
  SELECT customer_id, SUM(amount) AS total
  FROM orders
  GROUP BY customer_id
)
SELECT c.city, AVG(s.total) AS avg_spend
FROM spend s
JOIN customers c ON c.customer_id = s.customer_id
GROUP BY c.city
ORDER BY c.city;
```

```sql
SELECT name FROM customers
WHERE customer_id IN (SELECT customer_id FROM orders WHERE amount > 100)
ORDER BY name;

SELECT city FROM customers
UNION
SELECT 'Medan'
ORDER BY city;
```

`UNION` removes repeated rows; `UNION ALL` keeps them. `UNION BY NAME`
matches the columns of the two queries by name instead of by position.

## Window functions

A **window function** computes a value for each row from related rows,
without collapsing them into groups:

```sql
SELECT order_id, customer_id, amount,
  RANK() OVER (ORDER BY amount DESC) AS amount_rank,
  SUM(amount) OVER (PARTITION BY customer_id ORDER BY order_date) AS running_total
FROM orders
ORDER BY order_id;
```

```text
order_id  customer_id  amount  amount_rank  running_total
101       1            120.00  2            120.00
102       1            80.50   3            200.50
103       2            42.00   4            42.00
104       3            310.25  1            310.25
105       4            15.00   5            15.00
```

`LAG` reads the previous row:

```sql
SELECT order_id, amount,
  LAG(amount) OVER (ORDER BY order_date, order_id) AS previous_amount
FROM orders
ORDER BY order_date, order_id;
```

## Conditions

```sql
SELECT order_id,
  CASE WHEN amount >= 100 THEN 'large'
       WHEN amount >= 40 THEN 'medium'
       ELSE 'small' END AS size,
  IFF(amount > 100, 'review', 'ok') AS check_result
FROM orders
ORDER BY order_id;
```

## Join text from many rows

`LISTAGG` joins the values of a group into one text:

```sql
SELECT city, LISTAGG(name, ', ') WITHIN GROUP (ORDER BY name) AS names
FROM customers
GROUP BY city
ORDER BY city;
```

```text
city      names
Bandung   Budi
Jakarta   Ana, Citra
Surabaya  Dewi
```

## Read JSON values

A `VARIANT` column holds JSON values. Read a field with `:` and its name, and
cast it with `::` to use it as text or a number:

```sql
SELECT event_type,
  payload:user::VARCHAR AS user_name,
  payload:amount::DECIMAL(10,2) AS amount
FROM events
ORDER BY event_time;
```

```text
event_type  user_name  amount
login       ana        NULL
purchase    budi       120.00
```

A missing field reads as `NULL`. Field names are case-sensitive.
`GET_PATH(payload, 'user')` is the same as `payload:user`, and
`PARSE_JSON('{"a": 1}')` makes a `VARIANT` from text.

## Dates and times

Units such as `MONTH` and `DAY` are written as words, not in quotes, and
always come first:

```sql
SELECT order_id,
  DATE_TRUNC(MONTH, order_date) AS month_start,
  DATE_PART(DAY, order_date) AS day_of_month,
  DATE_ADD(DAY, 30, order_date) AS due_date,
  DATE_DIFF(DAY, order_date, DATE '2026-06-01') AS days_to_june
FROM orders
ORDER BY order_id;
```

Use `CURRENT_DATE` and `CURRENT_TIMESTAMP` for today and now:

```sql
SELECT CURRENT_DATE AS today, CURRENT_TIMESTAMP AS right_now,
  TIMESTAMP '2026-05-01 10:00:00' AS fixed_time;
```

## Common functions

| Kind | Functions |
| --- | --- |
| Text | `UPPER`, `LOWER`, `INITCAP`, `CONCAT(a, b)` and `a \|\| b`, `LENGTH`, `SUBSTRING(s, start, length)`, `REPLACE`, `TRIM`, `SPLIT_PART`, `REGEXP_LIKE` |
| Missing values | `COALESCE(a, b)`, `NULLIF(a, b)`, `IFF(condition, a, b)` |
| Numbers | `ROUND(310.256, 2)` gives `310.26`, `ABS`, `FLOOR`, `CEIL`, `MOD`, `CAST('42' AS INT)`, `TRY_CAST` |
| Dates | `DATE_TRUNC(unit, d)`, `DATE_PART(unit, d)`, `DATE_ADD(unit, n, d)`, `DATE_DIFF(unit, a, b)`, `LAST_DAY(d)`, `TO_VARCHAR(d)`, `TO_DATE(text)` |
| Aggregates | `COUNT(*)`, `COUNT(DISTINCT city)`, `SUM`, `AVG`, `MIN`, `MAX`, `COUNT_IF`, `MEDIAN`, `LISTAGG`, `ARRAY_AGG` |
| JSON | `v:field`, `GET_PATH(v, 'a.b')`, `PARSE_JSON(text)`, `TO_JSON(v)`, `OBJECT_CONSTRUCT(...)`, `FLATTEN` |

Each function has one name. A name LakeSpace does not use is refused, and
the message names the one to use: `NOW()` is `CURRENT_TIMESTAMP`, `NVL` and
`IFNULL` are `COALESCE`, `GROUP_CONCAT` is `LISTAGG`, `DATEDIFF` is
`DATE_DIFF`, `DATE_FORMAT` is `TO_VARCHAR`, `YEAR(d)` is
`DATE_PART(YEAR, d)` and `SUBSTR` is `SUBSTRING`.

## See how a query runs

`EXPLAIN` shows the plan of a query without running it:

```sql
EXPLAIN SELECT city, COUNT(*) FROM customers GROUP BY city;
```

**Explain plan** (**Cmd+E**) in the worksheet does the same for the query
you run. See [Use the SQL worksheet](/docs/sql/sql-workspace).

## Query files and other sources

- Read files from a stage as if they were tables:
  [Query files in a stage](/docs/sql/query-files-in-stages).
- Read tables from connected databases:
  [Connections and external catalogs](/docs/data/connections-and-catalogs).

## Limits and errors

| Message | What it means |
| --- | --- |
| `now is not LakeSpace SQL` | The function has another name in LakeSpace. The hint under the message names it. |
| `the -> operator is not LakeSpace SQL` | Read JSON fields with `v:field` or `GET_PATH`. |
| `table ... does not exist` | Check the name and the current schema, or write the full `database.schema.table` name. A table your role may not read is answered the same way. |
| `LAKESPACE_AMBIGUOUS_NAME` | Two columns of a result, or of a new table, have one name. Give each its own name with `AS`. |

- The worksheet shows at most 500 rows per query. See
  [Use the SQL worksheet](/docs/sql/sql-workspace#read-the-results).
- Dividing a whole number by a whole number gives a `DECIMAL`, never a
  rounded-down whole number. Dividing by zero is an error; write
  `a / NULLIF(b, 0)` to get `NULL` instead.
