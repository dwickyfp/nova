---
title: Use the SQL worksheet
description: Open a SQL file in Workspaces, choose a database, run one or many statements, and read, chart, and export the results.
---

## What it is

**Workspaces** is where you write and run SQL. Each SQL file you open becomes a
**tab** with an editor on top and a results panel below. LakeSpace saves your files
for you, so you can close the browser and come back later.

A few words used on this page:

| Word | Meaning |
| --- | --- |
| SQL file (worksheet) | A saved text file of SQL statements, shown as a tab. |
| Statement | One SQL command, such as one `SELECT`. Statements are separated by `;`. |
| Database | A container for tables. In LakeSpace a schema is the same thing as a database. |
| Active role | The role your queries run under. It decides which data you can see. |

## Before you start

- You need to be signed in. Every query runs with **your** account and your
  **active role**, so you only see data that role may read.
- To read a table, your role needs permission on it. If a query fails with
  `Access denied`, ask an administrator for access or switch to another role.

## Open or create a SQL file

1. In the sidebar, under **Develop**, click **Workspaces**.
2. The panel on the left has two sections: **Workspace files** on top and
   **Database explorer** below. Your own files are in **My workspace**. To see
   a workspace someone shared with you, click the workspace name at the top of
   the panel and pick it from the list.
3. Click **Add new** and choose **SQL file**, **Notebook**, or **Folder**. The
   menu shows where the new item goes, for example **In My workspace / reports**.
4. Click any file in the list to open it as a tab. The **+** button at the end
   of the tab strip (**New file**) also creates a new SQL file. Type in
   **Search files** to filter the list.

To rename, move, or delete a file or folder, right-click it in the file panel
(or click its **...** button) and choose **Rename**, **Move**, or **Delete**.
A file's menu also has **Download**, which saves the file to your computer
under its own name. Use it for files that do not open as a tab, such as Excel
workbooks from a scheduled dashboard export.

Each tab has its own menus:

- The three dots on a tab open **Rename file**. Type the new name and press
  **Enter**; the extension stays as it was, and links to the file still work.
  **F2** on a selected tab does the same.
- Right-click a tab for **Rename**, **Copy link**, **Download SQL**, **Close**,
  **Close other tabs**, **Close tabs to the right**, **Close saved tabs**, and
  **Close all tabs**.

> **Tip:** On a narrow screen the panel folds away. Click **Expand file panel**
> at the start of the tab strip, or the panel button at the bottom left of the
> editor, to open it again.

## Choose your role and database

- The **active role** is the pill at the right of the editor toolbar. Click
  it to switch to another of your roles, or run `USE ROLE` in the worksheet
  (see below). The role applies to your whole session, in every tab.
- The database picker next to the role shows `catalog.database`. Click it,
  pick a catalog on the left and a database on the right to choose where
  unqualified table names are looked up. **Search catalogs and databases**
  filters both lists, and only databases your role can read are listed. Each
  tab remembers its own database.
- Running `USE <database>` in a tab changes that tab's database too.

```sql
USE DOCS_QA_SQL;
SELECT DATABASE();
```

```text
DATABASE()
DOCS_QA_SQL
```

You can always name a table in full instead, as `database.table`, or
`catalog.database.table` for a table in a connected source.

## Run SQL

1. Type or paste SQL in the editor.
2. Click **Run** (or press **Ctrl+Enter**, **Cmd+Enter** on a Mac). LakeSpace runs
   the statement under your cursor, or the text you have selected.
3. To run every statement in the file from top to bottom, click the arrow next
   to **Run** (**More ways to run**) and choose **Run all**
   (**Shift+Cmd+Enter**). Run all stops at the first statement that fails.
4. While a query runs, the button changes to **Stop**, and the status bar
   shows how long it has been running. Click **Stop** to cancel it, or click
   **Keep running in the background** to fold the results panel away while it
   finishes.

When you run several statements, the results panel shows a small tab for each
one (**Result 1**, **Result 2**, ...). A failed statement has a warning icon.

## Read the results

Below the editor are the results panel and the **Query history** panel.

| Where | What it shows |
| --- | --- |
| **Results** | The rows returned, with the row count and time. A small bar after the time shows how the time split between preparing the query (**Compile**) and running it (**Execute**); point at it to see the numbers. **Table** and **Chart** switch between the rows and a quick chart. Each column header shows the column's type and, under it, the range of its values; decimal columns keep their decimal places. Click a header to sort, or open its **...** menu for **Sort ascending**, **Sort descending**, **Filter values...**, **Chart this column**, **Copy column**, **Copy name**, and **Hide column**. The search icon finds rows that contain some text, and the columns icon shows or hides columns. Filters appear as chips above the table; click **x** on a chip to remove it. Search, filters and hidden columns only narrow the rows already returned; they do not run the query again. Right-click a cell to copy it. **Download results** saves the rows as an Excel file. |
| **Query details** | The last run: its query ID, status, the role it ran as, the database, when it started and the rows returned. **Where the time went** splits the time into **Compile**, **Execute** and **Read rows**. **Copy query ID** copies the ID; **Ask Astro why** asks the assistant about the run. |
| **Query history** | Queries you ran, newest first. **This file** shows this file's queries; **All files** shows the queries you ran from any of your SQL files. A dot shows whether each one succeeded. Click a query to load it into the editor; **Copy SQL** copies it and **Re-run query** runs it again. |

The worksheet returns at most **500 rows** per statement. When a query returns
more, a note above the table says so. Add a `WHERE` filter or a `LIMIT`, or
summarize with `GROUP BY`, to see what you need.

Statements that change data, such as `INSERT`, show
`Query completed. Affected rows: N` instead of a table.

When a query fails, the results panel says what failed and where, for example
`Column 'o.ammount' was not found in sales_db.orders` and `Line 4, column 15`.
The same place is underlined in the editor; point at it to read the message.
When a column name looks like a typo, LakeSpace suggests the closest column
your role can see, and **Replace with** fixes it in the editor. **Ask Astro to
fix** asks the assistant for a fix, and **Copy error** copies the engine's full
message. Under the message you see the query ID, the role it ran as and the
error code.
**Ask Astro about this query** in the editor toolbar sends the selected SQL, or
the whole file, to the assistant. Right-click in the editor and choose
**Ask Astro** to do the same from the editor.

### When Astro asks for approval

Astro runs read-only queries without asking. It reads only what your active
role may read. Statements that would change data are never run from a Astro
question.

An action that changes something, such as switching your role or changing a
file, shows an approval card first. **Allow** takes that one action and
**Deny** skips it. Each approval covers one action: the next action asks
again, and an approval does not carry over to a new login.

Agents in LakeStudio work differently: they act without asking. See
[Ask a question](/docs/studio/ask-questions#what-the-agent-does-on-its-own).

## See a query plan

Put `EXPLAIN` in front of a query to see how LakeSpace will run it. The plan
appears in the **Results** tab with an **Explain** label.

```sql
EXPLAIN SELECT c.city, SUM(o.amount)
FROM orders o JOIN customers c ON c.customer_id = o.customer_id
GROUP BY c.city;
```

`EXPLAIN COSTS` adds estimated costs, and `EXPLAIN ANALYZE` runs the query and
reports what actually happened.

## Format and version history

- **Format SQL** (the wand icon in the editor toolbar, or **Ctrl+Shift+F**,
  **Cmd+Shift+F** on a Mac) tidies the layout of the SQL in the editor.
- **Version history**, in the **File menu** (the **...** at the right of the
  editor toolbar), lists earlier saved versions of the file. Click a version
  to read it. The same menu has **Format SQL**, **Toggle comment**,
  **Find and replace**, **Copy link**, **Download .sql**, **Move to...** and
  **Delete file**.
- Right-click a file in the workspace panel for **Open**, **Rename**,
  **Duplicate**, **Move to...**, **Copy path**, **Download**, **Show history**
  and **Delete**.
- Right-click a tab for **Rename**, **Duplicate**, **Copy link**, the **Close**
  choices, **Reveal in workspace** and **Pin tab**. Pinned tabs stay at the
  left, are not closed by **Close other tabs** or **Close all tabs**, and are
  remembered in this browser.

Files are saved automatically a moment after you stop typing, and again each
time you run a query.

## Confirm statements that change or delete data

Before a statement that can change or remove existing data runs, LakeSpace asks
you to confirm. A dialog titled **Run destructive query?** appears. Click
**Run query** to go ahead or **Cancel** to run nothing.

Statements that need confirmation include `UPDATE`, `DELETE`, `MERGE INTO`,
`TRUNCATE TABLE`, `DROP ...`, `ALTER TABLE ... DROP COLUMN`, and the partition
changes `ALTER TABLE ... TRUNCATE PARTITION`, `ALTER TABLE ... REPLACE PARTITION`
and `ALTER TABLE ... SWAP WITH`. Adding data with `INSERT` or creating objects
does not ask.

When you run a script, LakeSpace checks the whole script first. If any statement
needs confirmation, nothing runs until you confirm.

> **Note:** **Run all** sends statements one at a time. When it reaches a
> statement that needs confirmation it stops and asks; after you confirm, only
> that statement runs. Run the remaining statements again.

## Switch role from SQL

```sql
USE ROLE stream_lab_role;
```

```text
CURRENT_ROLE()   SECURITY_CONTEXT_VERSION
stream_lab_role  2
```

- Run `USE ROLE` (or `SET ROLE`) on its own. Mixing it with other statements
  in one run returns `Run USE ROLE or SET ROLE on its own, then run the other
  statements`.
- `USE ROLE DEFAULT` goes back to your default role.
- You can only switch to roles you have. `SHOW AVAILABLE ROLES` lists them,
  and `SHOW CURRENT ACCESS` shows the role you are using now.

## Session settings and variables

A worksheet keeps a **session**, like a MySQL client connection does: session
settings and user variables you set in a SQL file stay in effect for later runs
of that same file, until you clear them, switch role, or sign out.

When a run contains `SET`, `SET @variable`, `BEGIN`, `COMMIT` or `ROLLBACK`, or
the file already has settings kept from an earlier run, LakeSpace runs every
statement of that run on one connection, as you and with your active role.
Other runs work as before.

### Change a session setting

`SET <setting> = <value>` changes an engine setting for this SQL file. The
setting applies to the statements after it in the same run and to every later
run of the file.

```sql
SET time_zone = 'Asia/Shanghai';
SELECT now(), @@time_zone;
```

```text
now()                @@time_zone
2026-11-16 22:25:17  Asia/Shanghai
```

Run `SELECT @@time_zone;` again later in the same file and it still returns
`Asia/Shanghai`. The same query in another SQL file returns the default time
zone, because each file has its own session.

Expressions are allowed, and several settings can go in one run:

```sql
SET query_mem_limit = 10 * 1024 * 1024 * 1024;
SET sql_mode = 'PIPES_AS_CONCAT';
SELECT @@query_mem_limit, 'Nova' || ' SQL' AS joined;
```

```text
@@query_mem_limit  joined
10737418240        Nova SQL
```

Other settings from the StarRocks documentation work the same way, for example
`SET enable_profile = true` or `SET dynamic_overwrite = true`. `SET SESSION
<setting> = <value>` and `SET @@session.<setting> = <value>` mean the same.

To change a setting for one query only, without keeping it, use a hint:

```sql
SELECT /*+ SET_VAR(query_timeout = 600) */ COUNT(*) FROM information_schema.tables;
```

### Clear a setting

Set it back to `DEFAULT`. LakeSpace stops applying it to later runs.

```sql
SET time_zone = DEFAULT;
SELECT @@time_zone;
```

You can clear several at once:
`SET query_mem_limit = DEFAULT, sql_mode = DEFAULT, enable_profile = DEFAULT;`.

### Use variables

A user variable holds a value you name with `@`. Set it with `SET`, then use it
in later statements, in this run or a later run of the same file.

```sql
SET @v1 = 1, @v2 = 2;
SELECT @v1 + @v2 AS total;
```

```text
total
3
```

A variable can hold text, such as a JSON document you want to inspect:

```sql
SET @file = '{"Person": {"Name": "Ann", "Age": 30, "Pets": ["dog", "cat"]}}';
SELECT json_length(@file) AS top_level, json_length(@file, '$.Person') AS person_fields;
```

```text
top_level  person_fields
1          3
```

The value can also come from a query or an expression. LakeSpace keeps the value
the variable had at the end of the run, not the query, so a later run does not
run the query again:

```sql
SET @total = (SELECT COUNT(*) FROM information_schema.tables);
SET @start = DATE '2026-01-01';
SELECT @start, DATE_ADD(@start, INTERVAL 1 MONTH) AS next_month;
```

To clear a variable, set it to `NULL`: `SET @v1 = NULL;`. A variable that was
never set, or was cleared, reads as `NULL`.

### What is kept between runs

| Kept for later runs of the same file | Applies to the current run only |
| --- | --- |
| Engine settings set with `SET <setting> = <value>` | `SET NAMES ...` and `SET TRANSACTION ...` |
| Variables holding numbers, text, dates, times, `true`/`false` and JSON | Variables holding an `ARRAY`, `MAP` or `STRUCT` value. The run shows the note `@tags holds an ARRAY, MAP or STRUCT value, which is kept for this run only.` |
| | An open transaction (see below) |

Kept settings and variables are cleared when you:

- set them to `DEFAULT` (a setting) or `NULL` (a variable);
- switch role, from the account menu or with `USE ROLE`;
- sign out.

They belong to you and to one SQL file. They never apply to another file, to
another person, to another of your roles, or to a MySQL client connection. A
file keeps at most 64 settings and 64 variables.

> **Note:** Query **History** shows a variable's value as `?`, for example
> `SET @token = ?`, because a variable can hold data. The value is stored
> encrypted.

## Use a transaction

A transaction groups changes so that they are all kept or none are. In the
worksheet, a transaction lives inside **one run**: start it with `BEGIN` (or
`START TRANSACTION`) and end it with `COMMIT` or `ROLLBACK` in the same run.
Select all of its statements and click **Run**, or use **Run all**: a file
that contains `BEGIN`, `COMMIT` or `ROLLBACK` is sent as one run instead of
one statement at a time.

```sql
BEGIN;
INSERT INTO notes VALUES (1, 'draft');
ROLLBACK;
SELECT COUNT(*) FROM notes;
```

```text
COUNT(*)
0
```

Commit changes to several tables together:

```sql
BEGIN;
INSERT INTO notes VALUES (1, 'first'), (2, 'second');
INSERT INTO note_log VALUES (1, 'added two');
COMMIT;
```

- If a run ends with the transaction still open, LakeSpace rolls it back and the
  last result says `The run ended with a transaction still open, so Nova rolled
  it back and kept none of its changes. End the transaction with COMMIT in the
  same run to keep them.`
- If a statement inside the transaction fails, the run stops there and LakeSpace
  rolls the transaction back. The failed result adds `A statement failed inside
  a transaction, so Nova rolled the transaction back and kept none of its
  changes.`
- Inside one transaction, each table can be written by one statement only, and
  a `SELECT` cannot read a table changed earlier in the same transaction. The
  engine refuses these with `NOT allowed to read or write tables that have been
  subjected to DML operations before` or `SELECT cannot read table ... modified
  earlier in the same transaction`. Put the rows of one table in one `INSERT`,
  and check the result after `COMMIT`.

## Show a result one record per block

End a statement with `\G` instead of `;` to see its result vertically, as the
MySQL command line does: one block per row, with each column name beside its
value. This helps with wide results.

```sql
SELECT now(), now(1)\G
```

```text
Row 1
 now()  2026-11-16T21:25:38
now(1)  2026-11-16T21:25:38.500000
```

`SHOW PROCESSLIST\G` and `SHOW CREATE TABLE <table>\G` work the same way.
LakeSpace removes `\G` before it runs the statement; a `\G` inside quotes, such as
`SELECT 'a\Gb'`, is left alone. Paging and right-click copy work as in the
normal table; sorting by column is only in the normal table.

## Share files with your team

Click the workspace name at the top of the panel and choose **Create
workspace**. Give it a name and choose who can open it:

- **Only me** keeps the workspace private.
- **Shared** lets you add roles. Type in **Add a role**, pick a role, and set
  **Can view** or **Can edit**. Everyone with that role gets that access.

Click **Create workspace**. You can change sharing later: open the **...** menu
of **Workspace files** and choose **Share with roles...**, or choose **Manage
workspaces** from the workspace list to share, rename or delete the workspaces
you own.

Sharing gives access to the files, not to data. Members only see data their
own active role allows, and a query in a shared workspace runs as the role of
whoever runs it.

## Limits and errors

| Message | What it means |
| --- | --- |
| `Access denied; you need (at least one of) the SELECT privilege(s) ...` | Your active role may not read that table or column. Switch role or ask for access. |
| `Unknown table 'DB.name'` | The table does not exist in the selected database, or the name is misspelled. |
| `Invalid SQL: 1:13 Unexpected or missing SQL token ...` | A syntax error. The numbers are the line and column. In a script, nothing runs until every statement is valid. |
| `The run ended with a transaction still open, so Nova rolled it back ...` | Add `COMMIT` (or `ROLLBACK`) at the end of the same run. |
| `The remembered setting <name> could not be applied again and was cleared.` | A setting kept from an earlier run is no longer accepted by the engine. Set it again if you still need it. |
| `This file's stored contents do not match what was saved, so it was not opened. ...` | LakeSpace checks every file and saved version against what was saved. The stored copy was changed or damaged outside LakeSpace, so it is not shown. Ask an administrator to restore it. Other versions of the file may still open. |

- Some statements are always refused, for example dropping the `root` user or
  changing the protected `ACCOUNTADMIN` role. Writing query results to files
  works only into a stage you may write to, after you confirm; see
  [Unload data to a stage](/docs/sql/unload-data-to-stages).
- `SET sql_dialect` to anything other than StarRocks is refused.
- One `SET` cannot change a server-wide (`GLOBAL`) setting and a session
  setting together: `Run SET GLOBAL on its own: one SET cannot change a
  server-wide setting and this worksheet's session together`.
- `USE ROLE` and `SET ROLE` must run on their own, as described above. A role
  switch clears the settings and variables kept by your SQL files.
