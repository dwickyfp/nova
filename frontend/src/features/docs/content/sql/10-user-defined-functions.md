---
title: Create your own functions
description: Write a reusable SQL function once, call it in any query, list your functions, and remove one you no longer need.
---

## What it is

A **user-defined function** gives a formula a name. You write the formula
once, then call the function in any query like a built-in function such as
`ROUND`. Change the function, and every query that calls it uses the new
formula from its next run.

A function lives in a schema, next to its tables and views, and belongs to
the role that created it. LakeSpace's AI functions, such as `AI_COMPLETE`,
are built in; see [AI SQL functions](/docs/ai-ml/ai-sql-functions).

## Before you start

- Run the examples on [Create schemas and tables](/docs/sql/databases-and-tables)
  first. The examples below use the `orders` table in `lake.sql_demo`.
- Your active role needs `CREATE FUNCTION` on the schema. Calling a function
  needs `USAGE` on it, or its ownership.
- Open a SQL file in **Workspaces**. See
  [Use the SQL worksheet](/docs/sql/sql-workspace).

## Create a function

Write `CREATE FUNCTION`, the name, the arguments with their types, the type
it returns, and the formula as text after `AS`:

```sql
USE SCHEMA lake.sql_demo;

CREATE FUNCTION with_tax(amount DECIMAL(10,2), rate DECIMAL(4,2))
  RETURNS DECIMAL(12,2)
  COMMENT = 'Amount with tax added'
  AS 'amount * (1 + rate)';

CREATE FUNCTION order_label(order_id BIGINT, status VARCHAR)
  RETURNS VARCHAR
  AS 'CONCAT(''#'', CAST(order_id AS VARCHAR), '' ('', COALESCE(status, ''none''), '')'')';
```

- The formula is one expression of the arguments. It can use built-in
  functions and other functions you created.
- Inside the quoted formula, write each single quote twice, as in
  `''none''` above.
- The result is converted to the `RETURNS` type.
- A call's values are converted to the declared argument types when they
  fit without loss: `0.11` is a `DECIMAL(4,2)`, and a whole number or an
  `INT` column fits a `DECIMAL`. A value that would lose digits, such as
  `0.115` for `DECIMAL(4,2)` or a `DOUBLE`, is refused; cast it yourself,
  for example `CAST(rate AS DECIMAL(4,2))`.

On the **Functions** page, **New function** opens a form for the name,
database, schema, arguments, return type, formula and the roles that may call
it. **Test with sample values** runs the formula once without creating
anything. **Create function** opens a SQL file with the `CREATE FUNCTION` and
`GRANT USAGE` statements for you to run.

## Use a function

Call it like any other function:

```sql
SELECT order_id, amount, with_tax(amount, 0.11) AS total,
       order_label(order_id, status) AS label
FROM orders
ORDER BY order_id;
```

```text
order_id  amount  total   label
101       120.00  133.20  #101 (shipped)
...
```

From another schema, name the function in full, such as
`lake.sql_demo.with_tax(amount, 0.11)`. A built-in function of the same name
always wins over a short name: to call your own, write its schema in front.

## List your functions

```sql
SHOW USER FUNCTIONS IN SCHEMA lake.sql_demo;
```

Each row shows the function's `name`, `arguments`, `return_type`,
`language`, `body`, `owner_role`, `created_at` and `comment`. You see only
the functions your active role may call. `SHOW FUNCTIONS` lists the
built-in functions instead.

The **Functions** page (go to `/functions` in the address bar) lists the
same functions, with their database and schema, and the built-in functions
on its **Built-in** tab.

## Change a function

`CREATE OR REPLACE FUNCTION` replaces the formula. The queries that call it
use the new formula from their next run:

```sql
CREATE OR REPLACE FUNCTION with_tax(amount DECIMAL(10,2), rate DECIMAL(4,2))
  RETURNS DECIMAL(12,2)
  COMMENT = 'Amount with tax added, rounded to cents'
  AS 'ROUND(amount * (1 + rate), 2)';
```

## Let another role call a function

A security administrator can let another role call a function:

```sql no-run
GRANT USAGE ON FUNCTION lake.sql_demo.with_tax TO ROLE analyst;
```

A role without `USAGE` is told the function does not exist. A function
never carries its creator's rights: it runs with the caller's active role,
so it cannot be used to read data the caller may not see.

## Remove a function

Name the function without its argument types. `DROP FUNCTION` asks you to
confirm:

```sql
DROP FUNCTION order_label;
```

On the **Functions** page, the function's **...** menu has
**Delete function...**, which opens a SQL file with the same statement for
you to run.

## Limits and errors

| Message | What it means |
| --- | --- |
| `function ... does not exist` | Check the name, and that your active role holds `USAGE` on the function. |
| `role ... does not hold CREATE FUNCTION on schema ...` | Ask an administrator for it, or create the function in a schema you may change. |
| `the arguments of a function call do not fit the types it declares` | A value would lose digits or has another kind of type than the argument, such as text for a number. Cast it, for example `CAST(x AS DECIMAL(10,2))`. |
| `LAKESPACE_FEATURE_UNSUPPORTED` at `CREATE` | The formula reads a table, holds a subquery, or uses an aggregate, a window function or an AI function. Use a view for formulas that read tables. |

- Functions are written in SQL. Python, Java and JavaScript functions,
  functions that return a table, and two functions with one name and
  different arguments are not available.
- `ALTER FUNCTION` and `DESCRIBE FUNCTION` are not available: replace the
  function, or use `SHOW USER FUNCTIONS`.
- A function can call other functions at most 8 levels deep, and never
  itself.
- A query that calls a function you created is never answered from the
  result cache.
