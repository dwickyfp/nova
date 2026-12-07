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
   To give one section more room, drag the line between them up or down, or
   click the line and press the Up and Down arrow keys. Double-click the line
   to go back to the default size. Click **–** in the **Database explorer**
   header to minimize it: only its name stays at the bottom of the panel and
   your files use the space. Click **Database explorer** there to bring it
   back. The panel keeps these choices the next time you sign in on this
   browser.
3. Click **Add new** and choose **SQL file**, **Notebook**, or **Folder**. The
   menu shows where the new item goes, for example **In My workspace / reports**.
   The same menu has **Upload files** and **Start from a template**, which
   opens a new SQL file from one of the starter queries.
4. Click any file in the list to open it as a tab. The **+** button at the end
   of the tab strip (**New file**) also creates a new SQL file. Type in
   **Search files** to filter the list.
5. Files and folders are listed by name. To put them in your own order, drag
   one above or below another in the same folder, or select it and press
   **Alt+Up** or **Alt+Down** (**Option** on a Mac). The order is remembered in
   this browser.

The toolbar says when the file was last saved, for example **Saved 2 min ago**.
In a shared workspace, when someone else saved last, it names them instead,
for example **Saved by Sara M. · 14:32**. The path at the top of the page
names the workspace you opened the file from, for example
**Workspaces › Sales analytics › orders_by_region.sql**.
In **Database explorer**, a Snowflake catalog has a cloud icon and other
catalogs a database icon.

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

On a tablet, the editor sits over the results, and **Files** at the top of
the screen, beside **Search** and **Astro**, opens your files in a drawer. Tap a file to open it; the drawer
closes. Swipe left or tap outside it to close it without opening a file.
**Run** and **Run all** are in the toolbar, with your role and database
beside them.

On a phone, a SQL file opens to read and run. The header shows the file's
folder, your role and its database. Long lines wrap, so you never scroll
sideways. **Run** and **Run all** stay at the bottom of the screen, and
**More** (**⋯**) has **Edit SQL**, **Ask Astro about this file** and
**Download results**. Under **Results**, **Cards** shows one row at a time
(use the arrows beside **Row 1 of 6**) and **Table** shows every row. Tap the
pencil to change the SQL in the editor; the back arrow opens your files.

Touch and hold a line to select it, and drag to select more lines. The menu
that opens does what right-click does on a computer: **Ask Astro** attaches
the lines to a chat, **Run selection** runs only those lines, and **Copy**,
**Comment out** and **Format selection** work on them. A file you can only
view can't be commented out or formatted.

### Two files side by side

You can show two files at once, in two editor groups. Each group has its own
tabs, its own run and results, and its own Run all.

- Right-click a file in the workspace panel and choose **Open to the side**.
- Click **Split right** at the end of the tab strip, or open the **Editor
  menu** (the **...** after it) and choose **Split right** or **Split down**.
  **Cmd+\\** splits right and **Cmd+K** then **Cmd+\\** splits down
  (**Ctrl** on Windows and Linux).
- Drag a tab out of the strip and drop it on the right, left, top or bottom
  half of the editor to open it there. Dropping it on the middle of the small
  pad keeps it in its group.
- **Move to other group** (**Ctrl+Cmd+Right**) moves the open file to the
  other group, **Join groups** puts every tab back in one group, and
  **Close group** (**Cmd+K** then **W**) closes the group you are in.
- Drag the line between the groups to resize them; each stays at least
  360 px wide. Double-click the line to make them equal.

The group you are working in has a blue line over its active tab. In the
workspace panel, the files open in the groups are marked **A** and **B**.
Query history names the file each run came from, and **Current file** shows
the runs of the file you are in.

Each group can run as its own role. With two groups open, click the role pill
in a group's toolbar and pick another of your roles: that group's runs use it,
and the toolbar says **Running as FINANCE**, for example. Your session role
does not change for the other group, the other pages or your MySQL clients.
A group's run switches to its role, runs, and switches back, one group at a
time. If you no longer hold the role, the run stops with
`Role is not granted to this user` and nothing runs. When you join the groups,
the remaining group goes back to your session role.

With the groups one over the other (**Split down**), Query history is not
shown, so each group keeps room for its code and results. It comes back when
the groups sit side by side or are joined.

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
- On the LakeSpace engine, the **Schemas** picker and the **Tables** and
  **Views** under each schema show only what your active role may read. A
  table's card lists the columns a query returns under your role, so a masked
  column is shown as your role sees it. Stages and tasks are not listed under
  a schema there; run `SHOW STAGES` or `SHOW TASKS` instead.

> **Note:** `USE <database>` and `DATABASE()` are not LakeSpace SQL. Run
> `USE SCHEMA <database>.<schema>`, as in
> [Create schemas and tables](/docs/sql/databases-and-tables#create-a-schema),
> or name a table in full as `database.schema.table`. The example below is
> from the earlier engine.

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
3. The arrow next to **Run** (**More ways to run**) also has **Run selection**
   (**Alt+Enter**, for the text you selected), **Explain plan** (**Cmd+E**,
   the plan of the statement under your cursor), **Estimate cost** (its
   estimated cost), and **Row limit**: **100 rows**, **1,000 rows** (the
   default), **10,000 rows** or **No limit**, which still stops at 10,000
   rows. The row limit is remembered in this browser.
4. To run every statement in the file from top to bottom, click the arrow next
   to **Run** (**More ways to run**) and choose **Run all**
   (**Shift+Cmd+Enter**). The gutter marks each statement as done, running,
   waiting or failed, and the results panel shows **Running 3 of 5 queries**
   with a **Cancel** button that counts the running statement's seconds.
   **If a query fails** at the bottom of the panel chooses whether Run all
   stops or continues. A strip above the results has one chip per statement;
   click a chip to see that statement's result. **History** lists the runs
   and **Chart** draws the selected result. When Run all finishes, the header
   shows how many queries ran, their rows and time, and **Export** saves the
   selected result as a workbook.

   On a phone, **Run all** opens its results full screen: how many queries
   succeeded and failed, one chip per query, and the selected result as a
   list. Tap a chip, or the arrows beside **Results 2 of 5**, to move between
   results; a failed query shows its error and **Fix with Astro**. **Run all
   again** at the bottom runs the file again, and **On failure** chooses
   **Stop at the failed query** or **Continue with the rest**. The back arrow
   returns to the editor.
5. While a query runs, the button changes to **Stop**, and the status bar
   shows how long it has been running. Click **Stop** to cancel it, or click
   **Keep running in the background** to fold the results panel away while it
   finishes.

When you run several statements, the results panel shows a small tab for each
one (**Result 1**, **Result 2**, ...). A failed statement has a warning icon.

While a query runs, the results panel shows **Running statement 1 of 1** with
**Cancel query** and **Keep running in the background**. When the engine
reports its progress, a bar and a line such as
**2.1M of about 4.9M rows scanned · 134 MB read** show how far it is.

The **Keyboard shortcuts** button at the right of the status bar lists the
editor's shortcuts.

## Read the results

Below the editor are the results panel and the **Query history** panel.

| Where | What it shows |
| --- | --- |
| **Results** | The rows returned, with the row count and time. A small bar after the time shows how the time split between preparing the query (**Compile**) and running it (**Execute**); point at it to see the numbers. **Table** and **Chart** switch between the rows and a chart. The chart's settings sit on its left: **Chart type** (column, bar, line, area, scatter or pie), **X axis** (dates show their step, such as **Week**), **Y axis** with how to combine values (**Sum**, **Average**, **Count**, **Min**, **Max**, **Median** or **None**) and **Add series** (the next number column, or the same column combined another way, such as **Average** next to **Sum**; with **Group by**, each group gets one series per measure), **Group by** (it says how many values are shown, such as **2 of 6 values**), **Sort**, **Stack bars** and **Value labels**. The chart uses the rows the filters keep, and the row count follows them. In Chart view the toolbar adds **Download chart as image** and **Maximize results**. Each column header shows the column's type and, under it, the range of its values; decimal columns keep their decimal places. Click a header to sort, or open its **...** menu for **Sort ascending**, **Sort descending**, **Filter values...**, **Chart this column**, **Format** (number columns: **Number**, **Percent**, or money in a currency such as **US dollar ($)**), **Copy column**, **Copy name**, and **Hide column**. A format shows in the table and on the chart's axis, labels and tooltip, for example **$400k**. Formats are kept per SQL file in this browser. The search icon finds rows that contain some text, and the columns icon shows or hides columns. Filters appear as chips above the table; a date filter that keeps one whole quarter reads like **ORDER_WEEK Q3 2026**. Click **x** on a chip to remove it. Search, filters and hidden columns only narrow the rows already returned; they do not run the query again. Right-click a cell to copy it. **Download results** saves the rows as an Excel file. |
| **Query details** | The last run: its query ID, status, the role it ran as, the database, when it started and the rows returned. **Where the time went** splits the time into **Compile**, **Execute** and **Read rows**, and shows **Queue** (the wait for a place in the workload pool) when the engine reports it. When the engine reports them, the run's **Rows scanned**, **Data read** and **Peak memory** appear under it; otherwise you see the rows, columns, total time and statement type. **Open query profile** lists what the engine recorded for the run: its state, pool, start and end, rows scanned, estimated rows, data read and peak memory. Runs the engine kept no record of show **No profile for this run**. **Copy query ID** copies the ID; **Ask Astro why** asks the assistant about the run. |
| **Query history** | Queries you ran, newest first. Click **Close query history** (the **x** in its header) to give the results the room; **Show query history** in the **File menu** brings it back. On a narrow window the history stays open. **This file** shows this file's queries; **All files** shows the queries you ran from any of your SQL files. A dot shows whether each one succeeded. Click a query to load it into the editor; **Copy SQL** copies it and **Re-run query** runs it again. |

The worksheet returns as many rows per statement as the **Row limit** under
**More ways to run** allows: 1,000 unless you change it, and never more than
10,000. When a query returns more, a note above the table says so. Add a `WHERE` filter or a `LIMIT`, or
summarize with `GROUP BY`, to see what you need.

Statements that change data, such as `INSERT`, show
`Query completed. Affected rows: N` instead of a table.

When a query fails, the results panel says what failed and where, for example
`Column 'o.ammount' was not found in sales_db.orders` and `Line 4, column 15`,
or `Table 'returns_q3' was not found in sales_db`.
The same place is underlined in the editor; point at it to read the message.
When a column name looks like a typo, LakeSpace suggests the closest column
your role can see, and **Replace with** fixes it in the editor. **Ask Astro to
fix** asks the assistant for a fix, and **Copy error** copies the engine's full
message. Under the message you see the query ID, the role it ran as and the
error code.
**Ask Astro about this query** in the editor toolbar sends the selected SQL, or
the whole file, to the assistant. Right-click in the editor and choose
**Ask Astro** to do the same from the editor. The same menu has
**Run selection** (**Option+Enter**), **Change all occurrences**,
**Format selection**, **Format SQL**, **Toggle comment**, **Cut**, **Copy**,
**Paste** and **Command palette**.

The selection appears as a chip in Astro's message box, for example
**orders_by_region.sql lines 2–8 · sales_db**. Point at the chip to see the SQL
it sends, the role and the schema. **Show in editor** selects those lines in
the file again. Nothing runs until Astro asks, as described below.

### Ask Astro in the panel

A new chat greets you, says which role Astro answers as and shows the file it
is looking at, for example **sales_db · 12 lines · saved 2 min ago**. Under
**Try asking** are questions for the file; once you start typing or attach
something, the welcome keeps only the greeting and the file.

- Type **@** or choose **Add context** to mention a file from your workspace, a
  table from the current schema or a Semantic View your role can read.
- **Attach files** adds text, CSV, Excel, PDF or image files. Each file uploads
  as soon as you pick it, and its chip shows how far it got, for example
  **Uploading 62%**, then the file's size. You can send while a file is still
  uploading; the message goes once the upload finishes. If an upload fails, the
  chip says **Upload failed**; remove the file to send without it.
- While Astro works, **Thinking** shows its reasoning as it comes. When the
  answer starts it folds to **Thought for 12 s**; click it to read the
  reasoning again.
- Each step Astro takes is a card, such as **Check the SQL** or **Run query**,
  with the table it reads, the role it runs as and how long it took. Open a card
  to see the SQL and its result. Several finished queries in a row fold into one
  card, for example **Ran 3 queries**. A running query has a stop button.
- A step that waits for the one running shows **Queued** until its turn. When a
  step fails and Astro tries again, the failed card says so, for example
  **Astro retried with a date filter on returned_at.**
- A new chat takes its name from your first question at once. While Astro
  answers, the name changes to a short summary, for example **Revenue vs
  finance report, Q3**. If the summary can't be made, the question stays as the
  name.
- SQL in an answer has **Copy** and **Run**. A run shows the first two rows;
  a failed run shows the engine's message and **Fix with Astro**. A statement
  that changes data asks in **Confirm SQL execution** first.

### Review Astro's changes

When Astro suggests changes to your file, the editor shows them in place
before anything changes. A bar above the code says how many changes Astro
suggested and how many lines it adds and removes, for example
**Astro suggested 2 changes +2 −1**. Each removed line is red with **−** and
each added line blue with **+**, with the old and new line numbers side by
side. Use the arrows in the bar to go from one change to the next.

- **Accept** or **Reject** beside a change decides that change alone. Once
  every change is decided, the accepted ones go into the file and it is saved.
- **Accept all** takes every change that you have not rejected.
- **Reject all** leaves the file as it was, apart from changes you already
  accepted. **Esc** leaves the file as it was.

Results under the editor stay those of your last run until you run the file
again.

While Astro is open beside a file, its panel says it sees that file and the
role it answers as, for example **Sees this file · as ANALYST**. The suggested
change also shows in the panel as a card with the file name and the lines it
adds and removes. **Accept** and **Reject** there do the same as **Accept all**
and **Reject all** in the editor.

### When Astro asks for approval

Astro asks before it runs anything. A query card shows **Awaiting approval**
with the SQL, the role and the schema it would run in, for example
**Read-only. Runs as ANALYST on default_catalog.sales_db.** **Allow** runs that
one query and **Deny** skips it. Astro reads only what your active role may
read.

The shield beside the model picker sets this for the chat:

- **Need approval** (the default for every new chat): read-only queries ask
  before running.
- **Always allow read-only**: read-only queries run without asking in this
  chat. Writes still ask. You can also tick **Always allow read-only queries in
  this conversation** on an approval card.

On a phone, tap the Astro icon in the chat header to close the panel. **Chat history** and **New chat** are at the other end of the header.

An approval on a phone opens as a sheet from the bottom with **Allow once**,
**Allow for this chat** and **Deny**, for example **Allow Astro to read
finance_db?** **Allow for this chat** lets Astro read that database again in
this chat, as the same role, without asking. A query that reads another
database, or runs after you switch role, asks again. The option shows only for
read-only queries.

The choice belongs to that chat only; a new chat starts at **Need approval**.
Statements that change data, switch your role or change a file always ask,
and a statement Astro cannot classify as read-only is treated as a change. If
your administrator requires approval for a tool, that rule wins over the chat's
setting.

Agents in LakeStudio work differently: they act without asking. See
[Ask a question](/docs/studio/ask-questions#what-the-agent-does-on-its-own).

## See a query plan

Put `EXPLAIN` in front of a query, or choose **Explain plan** under
**More ways to run** (**Cmd+E**), to see how LakeSpace will run it. The plan
appears in the **Results** tab with an **Explain** label. **Estimate cost** in
the same menu runs `EXPLAIN COSTS` for the statement under your cursor.

```sql
EXPLAIN SELECT c.city, SUM(o.amount)
FROM orders o JOIN customers c ON c.customer_id = o.customer_id
GROUP BY c.city;
```

`EXPLAIN COSTS` adds estimated costs, and `EXPLAIN ANALYZE` runs the query and
reports what actually happened.

## Format and version history

- **Format SQL** (the wand icon in the editor toolbar, or **Shift+Alt+F**,
  **Shift+Option+F** on a Mac; **Cmd+Shift+F** also works) tidies the layout
  of the SQL in the editor.
- As you type a table name, for example `JOIN sales_db.re`, the
  **Suggestions** list shows the tables and views your role can read, each
  marked **table** or **view**, and functions marked **function**. Beside the
  list, the highlighted table shows its rows and columns (for example
  **6 rows · 3 columns**) and each column's type; a function shows how to call
  it. Use **Up** and **Down** to move, **Tab** or **Enter** to insert, and
  **Esc** to close the list, or click a suggestion.
- **Version history**, in the **File menu** (the **...** at the right of the
  editor toolbar), lists earlier saved versions of the file. Click a version
  to read it; the version fills the editor, and the results come back with
  **Back to latest**. In the **History** panel each change shows who made it and the
  role they were using, for example **Sara M. edited** with **as SALES_READ**,
  and how many lines it added and removed, for example **+3 −1**. A change you
  accepted from Astro reads **accepted an Astro edit in**. **All files** also
  lists what happened in the workspace: files created, renamed, moved or
  deleted, and sharing changes, for example **changed access for**
  **FINANCE: Can edit → Can view**. Roles shared together appear on one row,
  for example **shared the workspace with SALES_READ, FINANCE**; point at it to
  see each role's access. **Filter history** (the filter icon in the panel
  header) lets you show or hide **Edits**, **Files created, renamed or moved** and
  **Sharing and access**. People are shown by their preferred name;
  only members of the workspace see these names and events.
  Changes saved before this was recorded show only the version number. The same menu has **Format SQL**, **Toggle comment**,
  **Find and replace**, **Copy link**, **Download .sql**, **Move to...** and
  **Delete file**.
- Right-click a file in the workspace panel for **Open**, **Rename**,
  **Duplicate**, **Move to...**, **Copy path**, **Download**, **Show history**
  and **Delete**.
- Right-click a tab for **Rename**, **Duplicate**, **Copy link**,
  **Move to workspace**, the **Close** choices, **Reveal in workspace** and
  **Pin tab**. Pinned tabs stay at the left, are not closed by
  **Close other tabs** or **Close all tabs**, and are kept with your account,
  so they come back in another browser.
- **Move to workspace** moves a saved file to another workspace you can edit.
  You need edit access to both workspaces. Save your changes first. The moved
  file starts a new version history.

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

> **Note:** Session settings, user variables and `SET_VAR` hints are not
> available on the LakeSpace engine: `SET` statements are refused. Put the
> values in the query itself. The rest of this section describes the earlier
> engine.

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
SELECT @@query_mem_limit, 'LakeSpace' || ' SQL' AS joined;
```

```text
@@query_mem_limit  joined
10737418240        LakeSpace SQL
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
- switch role, from the account menu or with `USE ROLE`. Running a group
  under its own role (see **Two files side by side**) switches your session
  role for that run, so it clears them too;
- sign out.

They belong to you and to one SQL file. They never apply to another file, to
another person, to another of your roles, or to a MySQL client connection. A
file keeps at most 64 settings and 64 variables.

> **Note:** Query **History** shows a variable's value as `?`, for example
> `SET @token = ?`, because a variable can hold data. The value is stored
> encrypted.

## Use a transaction

> **Note:** On the LakeSpace engine write `BEGIN`; `START TRANSACTION` is
> refused. A transaction changes one table, and its statements see its
> earlier changes. See
> [Group changes in a transaction](/docs/sql/changing-data#group-changes-in-a-transaction).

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
  last result says `The run ended with a transaction still open, so LakeSpace rolled
  it back and kept none of its changes. End the transaction with COMMIT in the
  same run to keep them.`
- If a statement inside the transaction fails, the run stops there and LakeSpace
  rolls the transaction back. The failed result adds `A statement failed inside
  a transaction, so LakeSpace rolled the transaction back and kept none of its
  changes.`
- Inside one transaction, each table can be written by one statement only, and
  a `SELECT` cannot read a table changed earlier in the same transaction. The
  engine refuses these with `NOT allowed to read or write tables that have been
  subjected to DML operations before` or `SELECT cannot read table ... modified
  earlier in the same transaction`. Put the rows of one table in one `INSERT`,
  and check the result after `COMMIT`.

## Show a result one record per block

> **Note:** `now()` and `SHOW PROCESSLIST` are not LakeSpace SQL. Use
> `CURRENT_TIMESTAMP` and `SHOW QUERIES`.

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
- **Shared** lets you add roles and people. On **Roles**, type in
  **Add a role**, pick a role, and set **Can view** or **Can edit**. Everyone
  with that role gets that access. On **People**, type a person's user name in
  **Add a person by user name** and press **Enter**. That person gets the
  access you set, whichever of their roles is active.

Each role says how many people hold it, for example
**12 people with this role**. While you create a workspace you see this for
roles you hold yourself; in the sharing settings of a shared workspace its
members see it for every role it is shared with. Only the number is shown:
who holds a role stays visible to administrators. People are shown by their
preferred name.

Click **Create workspace**. You can change sharing later: open the **...** menu
of **Workspace files** and choose **Share with roles...**, where you can also
add people by user name, or choose **Manage
workspaces** from the workspace list to share, rename or delete the workspaces
you own.

Under the search field of a shared workspace, a row shows the people it is
shared with and its roles, for example **SALES_READ · FINANCE · 5 people**.
Its header has **History** and the **...** menu; **Collapse workspace files**
is in that menu.

Sharing gives access to the files, not to data. Members only see data their
own active role allows, and a query in a shared workspace runs as the role of
whoever runs it.

## Limits and errors

| Message | What it means |
| --- | --- |
| `Access denied; you need (at least one of) the SELECT privilege(s) ...` | Your active role may not read that table or column. Switch role or ask for access. |
| `Unknown table 'DB.name'` | The table does not exist in the selected database, or the name is misspelled. |
| `an object the statement names does not exist or the active role may not use it` | On the LakeSpace engine: a table or other object in the statement is missing, misspelled, or your active role may not use it. LakeSpace gives the same message for each, so it never reveals an object your role cannot see. Nothing ran. Check the name, or switch role or ask for access. |
| `Invalid SQL: 1:13 Unexpected or missing SQL token ...` | A syntax error. The numbers are the line and column. In a script, nothing runs until every statement is valid. |
| `The run ended with a transaction still open, so LakeSpace rolled it back ...` | Add `COMMIT` (or `ROLLBACK`) at the end of the same run. |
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

On the native engine, a worksheet checks the whole script before running its first statement. Confirm a destructive change or a stage export before submitting it. If the worksheet refuses a command, its message identifies the command. Run a role switch on its own. Changing the active role takes effect on the next worksheet request.

In a native worksheet, connection commands such as `SHOW CONNECTIONS` use the account’s native connection catalog. Manage existing catalog imports through their catalog interface until migration.
