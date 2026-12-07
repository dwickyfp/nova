---
title: Create your own functions
description: Write a reusable SQL function once, call it in any query, and remove it when you no longer need it.
---

## What it is

A **user-defined function** is a small formula you name and store in a
database. After you create it, you call it in a query like a built-in function.
LakeSpace's own AI functions, such as `ai_complete`, are global functions that LakeSpace
manages for you.

## Before you start

> **Note:** The examples before
> [On the LakeSpace engine](#on-the-lakespace-engine) are from the earlier
> engine: `CREATE DATABASE` and a formula without `AS` are refused. Write
> functions as that section shows.

- Open the SQL worksheet: in the sidebar, choose **Workspaces**, then open or
  create a SQL file.
- Your active role needs permission to create functions in the target database.
  The examples use a separate database, `docs_udf_examples`. Create it first, or
  use a database you are allowed to change:

```sql
CREATE DATABASE docs_udf_examples
```

## Create a function

1. Write `CREATE FUNCTION`, the database and function name, the arguments with
   their types, then `RETURNS` and the formula.
2. Click **Run**.

```sql
CREATE FUNCTION docs_udf_examples.add_one(x INT) RETURNS x + 1
```

Text arguments need a length:

```sql
CREATE FUNCTION docs_udf_examples.greet(name VARCHAR(100)) RETURNS concat('Hello, ', name)
```

## Use a function

Call it with the database name in front:

```sql
SELECT docs_udf_examples.add_one(41) AS answer
```

The result is `42`.

```sql
SELECT docs_udf_examples.greet('LakeSpace') AS greeting
```

The result is `Hello, LakeSpace`.

To see the functions in a database, open **Database Explorer** and expand the
database; its **Functions** appear with its other objects.

The **Functions** page (go to `/functions` in the address bar) lists every
function your role can see. The tabs split them by language (**SQL**,
**Python**, **Java**) and show the **Built-in** functions with their
**Category** and **Description**. Search by name, or click **+ Database** (or
**+ Category** on **Built-in**) to filter. Each function's **...** menu has
**Copy signature** and **Delete function...**. LakeSpace's global and AI
functions cannot be deleted there.

**New function** (on the **Functions** page, or on a database's **Functions**
in **Database Explorer**) opens a form:

1. Fill in **Name**, **Database** and **Language** (**SQL** or **Python**).
2. Add the arguments with **Add argument**, giving each a name and a type, and
   choose what it **Returns**.
3. **Owner role** is your active role: a function belongs to the role that
   creates it.
4. In **Who can call it**, choose the roles that may use the function. Only a
   security administrator role can grant, so other roles see **Only the owner
   role**.
5. Write the **Body**. For a SQL function, edit the sample values under the
   body and click **Test with sample values** to see what it returns; nothing
   is created by the test.
6. Click **Create function**. A new SQL file opens with the `CREATE FUNCTION`
   statement and one `GRANT USAGE ON FUNCTION` statement per role. Read it, then
   click **Run**.

## Let a role call a function

A security administrator role can let another role call a function. Name the
function with its database and argument types:

```sql
GRANT USAGE ON FUNCTION docs_udf_examples.add_one(INT) TO ROLE ANALYST
```

`REVOKE USAGE ON FUNCTION docs_udf_examples.add_one(INT) FROM ROLE ANALYST`
takes it back. The grant becomes a Data Access rule; the function's **Access**
tab in **Database Explorer** lists it.

## Remove a function

On the **Functions** page, open the function's **...** menu and choose
**Delete function...**. A new SQL file opens with the `DROP FUNCTION`
statement for that function. Read it, then click **Run**. If your role may not
drop the function, the SQL file shows why and nothing is removed.

To write it yourself, name the argument types exactly as you created them:

```sql
DROP FUNCTION docs_udf_examples.add_one(INT)
```

```sql
DROP FUNCTION docs_udf_examples.greet(VARCHAR(100))
```

## Limits and errors

- **Varchar size must be > 0**: a `VARCHAR` argument was created without a
  length. Write `VARCHAR(100)` or another length.
- **Unexpected or missing SQL token at end of input** after `DROP FUNCTION`:
  the argument types are missing. Add them in brackets, for example `(INT)`.
- **No matching function with signature**: the function does not exist with
  those argument types. Check the database name and the value types you pass.
- LakeSpace's global AI functions, such as `ai_complete`, are described in
  [AI SQL functions](/docs/ai-ml/ai-sql-functions).

## On the LakeSpace engine

When your workspace runs SQL on the LakeSpace engine, a function lives in a
schema, its formula is written as text after `AS`, and it is removed by name:

```sql
CREATE FUNCTION sales.public.net_price(price DECIMAL(12,2), tax DECIMAL(4,2))
  RETURNS DECIMAL(12,2)
  AS 'price * (1 + tax)'
```

```sql
DROP FUNCTION sales.public.net_price
```

- Your active role needs permission to create functions in the schema.
  Calling or listing a function needs permission to use it, so you see only
  the functions your role may call.
- Functions are written in SQL. Java and Python functions are not available,
  and there are no global functions.
- The **Functions** page lists your role's functions with their database and
  schema, creates a SQL function in the `public` schema of the database you
  choose, and removes one by name.
- `SHOW USER FUNCTIONS IN ACCOUNT` lists them in a worksheet.
