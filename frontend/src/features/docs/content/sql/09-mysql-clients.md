---
title: Connect with a MySQL client
description: Run LakeSpace SQL from the mysql command line, a BI tool, or a programming language through LakeSpace's MySQL-compatible endpoint.
---

## What it is

LakeSpace speaks the **MySQL protocol**, the "language" MySQL tools use to talk to
a database. That means you can connect with tools you already have: the
`mysql` command line, database tools such as DBeaver, BI tools, or a MySQL
library in Python and other languages.

Queries sent this way go through the same LakeSpace SQL path as the worksheet:
your account, your active role, your data access rules, `@stage` files, and
LakeSpace's own statements all work the same.

## Before you start

- A LakeSpace username and password.
- The host and port. Press ⌘K (Ctrl K on Windows and Linux), choose
  **Connection details**, and open the **Connection** tab. It shows **Host**,
  **Port**, and **Username**, and whether **SQL connection** is **Enabled**.
  The **SQL commands** tab has a ready-made command to copy.

## Steps

1. Open **Connection details** > **SQL commands** and copy the
   **Connect from your terminal** command. It looks like this:

   ```text
   mysql -h '<host>' -P 4406 -u <your_username> -p
   ```

2. Replace `<your_username>` with your login name and run the command.
3. Type your password when asked. It is never shown on screen.
4. Run SQL as you would in the worksheet.

In other tools, create a **MySQL** connection with the same host, port,
username, and password. Leave the database empty or set one you can read.

## Examples

Run the examples on [Create schemas and tables](/docs/sql/databases-and-tables)
first; these read and change `lake.sql_demo.orders`. Statements are the same
LakeSpace SQL as in the worksheet:

```sql
SELECT CURRENT_USER(), CURRENT_ROLE();
SHOW SCHEMAS IN DATABASE lake;
SELECT order_id, amount FROM lake.sql_demo.orders ORDER BY order_id LIMIT 3;
```

```text
order_id  amount
101       120.00
102       85.00
104       310.25
```

Switch the active role for the rest of the connection:

```sql no-run
USE ROLE analyst;
```

Group changes in a transaction and undo them:

```sql
BEGIN;
INSERT INTO lake.sql_demo.orders (order_id, customer_id, order_date, amount)
VALUES (301, 1, DATE '2026-07-01', 1.00);
ROLLBACK;
SELECT COUNT(*) AS kept FROM lake.sql_demo.orders WHERE order_id = 301;
```

The count is `0`: `ROLLBACK` dropped the insert.

## Differences from the worksheet

| Topic | In a MySQL client |
| --- | --- |
| Confirmation | There is no **Run destructive query?** dialog. `UPDATE`, `DELETE`, `DROP`, and similar statements run as soon as you send them. |
| Row limit | The worksheet's 500-row limit does not apply. |
| Transactions | `BEGIN`, `COMMIT`, and `ROLLBACK` work, and a transaction can stay open across the statements you send. In the worksheet a transaction must end in the same run. Run `USE ROLE` outside a transaction. Inside `START TRANSACTION READ ONLY`, a statement that changes data fails with `Cannot execute statement in a READ ONLY transaction.` |
| Database | Many tools send `USE <database>` when they connect; it selects that database for the connection. In your own SQL, write `USE DATABASE` or `USE SCHEMA` as in the worksheet, or use full names such as `lake.sql_demo.orders`. |
| Refused statements | The same statements are refused, with the same messages as in the worksheet. See [LakeSpace SQL reference](/docs/sql/lakespace-sql-reference). |
| Unloading to a stage | Refused with `Writing to a stage is not allowed here.` `COPY INTO @stage` needs the worksheet's confirmation: run it there; see [Unload data to a stage](/docs/sql/unload-data-to-stages). |
| Tasks | Create, change, run and list tasks in the SQL worksheet or on the **Tasks** page. A MySQL client gets `Tasks are managed in LakeSpace, from the SQL worksheet or the Tasks page`. |

> **Warning:** Because there is no confirmation step, double-check `UPDATE`
> and `DELETE` statements, and always include a `WHERE` clause.

## Limits and errors

- After `USE ROLE`, a statement on a database the new role cannot use fails
  as for that role in the worksheet. Select a database the role can read, or
  switch back with `USE ROLE <your previous role>`.
- The client must use the `mysql_native_password` sign-in method, which is the
  default for the `mysql` command line and most libraries.
- If the **Connection** tab says **SQL connection: Disabled**, your
  administrator has turned MySQL client access off for this LakeSpace instance.
