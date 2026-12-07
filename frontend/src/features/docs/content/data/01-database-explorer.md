---
title: Browse data in Database Explorer
description: Find catalogs, databases, tables, views, and stages, read their columns and definitions, preview rows, and add business metadata.
---

## What it is

**Database Explorer** shows everything your active role can see, as a tree:

- a **catalog** is a top-level source of data. **default_catalog** (marked
  **LakeSpace**) holds the tables stored in LakeSpace; other catalogs read from
  connected databases such as PostgreSQL or Snowflake, and show their source
  next to the name;
- each catalog holds **databases** (also called schemas);
- each database holds **Tables**, **Views**, **Materialized views**,
  **Streams**, **Pipes**, **Routine loads**, **Stages**, **Tasks**,
  **Functions**, and LakeSpace objects such as
  **Semantic views**, **Entities** and **Feature views**, each with a count.
  Databases in other catalogs show only **Tables**, **Views**, and
  **Materialized views**. A table shows its row count next to its name.

Nothing on this page changes your data, except creating a stage, adding a
catalog, editing business metadata, and renaming, truncating or dropping a
table from its right-click menu.

## Before you start

You only see objects your active role may access. To see more, switch role
from your account menu (**Switch role**).

## Find an object

1. In the sidebar, under **Develop**, click **Database Explorer**.
2. Expand a catalog, then a database, then a group such as **Tables**.
3. Click an object to see its details on the right.

To find something quickly:

- type in **Filter objects** at the top of the tree to narrow what is shown;
- or click the filter button at the end of **Filter objects** to search the
  whole catalog by description, tag or owner, then pick a result. Type
  `tag:pii` (or `tag:domain=sales`) to find objects with a tag.

Above the tree, **+** has **Add catalog** and **Manage connections**, and the
refresh button loads the tree again. The line at the bottom of the tree says
which role you are browsing as.

Each object's **...** button, next to its name, has **Copy name** (for example
`default_catalog.DOCS_QA_SQL.orders`).

Right-click a table, view or materialized view in the tree for a menu:

| Action | What it does |
| --- | --- |
| **New query** | Opens `SELECT * ... LIMIT 100` for it in a SQL editor. |
| **Preview data** | Opens the object on its **Data preview** tab. |
| **Ask Astro about** *name* | Opens the object and asks Astro what it holds and how to query it. |
| **Copy name** | Copies its full name. |
| **Copy CREATE statement** | (Tables) Copies the statement that creates the table. |
| **Rename…** | (LakeSpace tables) Asks for a new name and renames the table. |
| **Truncate…** | (LakeSpace tables) Deletes every row and keeps the table. Type the table's name to confirm. |
| **Drop table…** | (LakeSpace tables) Lists what reads from the table and stops working (each with its kind, such as a Semantic view or a Dashboard), then deletes the table. Type the table's name to confirm. An administrator can restore a dropped table for 24 hours by default. |

Rename, truncate and drop run as your active role. If your role may not change
the table, or the table is protected, LakeSpace shows the reason and changes
nothing.

### On a phone or tablet

On a narrow screen the tree becomes a list you open one level at a time:
**Catalogs**, a catalog's databases, then a database's **Tables** and
**Other objects** (Views, Materialized views, Streams and pipes, Tasks, Stages
and Functions). Type in the search box to narrow the list, and tap a chip above
the list to go back to that level.

- **Phone:** tapping a table opens it as its own page, with **Query**,
  **Ask Astro** and the tabs **Insights**, **Columns**, **Data preview**,
  **Lineage**, **Access** and **DDL**. **Data preview** shows the first 20
  rows: swipe the grid sideways for more columns, or switch to **Cards** (or
  tap a row) to read one row at a time. The **...** button has the same
  actions as the right-click menu. The back arrow returns to the list.
- **Tablet:** the list sits on the left and the object you pick opens beside it.
  A table shows its name with one line of facts, then **Query** and
  **Ask Astro**, then the tabs. Its **Insights** tab shows **Classification**,
  **Storage and writes**, **Top queries** and **Lineage**.

## Table details

Click a table to see its model, row count, size, number of columns and when it
was last written under its name. **Ask Astro** asks Astro what the table holds;
**Query** opens `SELECT * ... LIMIT 100` for it in a SQL editor, and its **...**
menu also has **Details and properties** and **Copy CREATE statement**. The
table has these tabs:

- **Insights** (LakeSpace tables): over the last 30 days, **Top queries**,
  **Top roles reading this table** and **Top people and agents**, with
  **Classification** (sensitive columns, when a column was last classified,
  tags and masks), **Lineage**, **Storage and writes** (rows, with the change
  over 30 days for tables that keep load history, and rows written per day)
  and **Changes** (tags, descriptions and owners edited). Security and user
  administrators see everyone's queries; other roles see their own. **View all**
  under **Top queries** opens **Query history** filtered to this table. Bars
  for service users, such as an ETL role, are teal; people are blue.
- **Columns**: every column with its type, whether it may be empty, its
  default, its description and its key (for example **Primary key** or
  **Partition**). Type in **Search columns** to narrow the list.
- **Data preview**: the first 10 rows. **Open in editor** opens the preview
  query in a SQL editor; **Refresh** loads the rows again.
- **Lineage**: the objects this table was filled from and the objects filled
  from it, one step each way.
- **Access** (LakeSpace tables): **Who can use this table** (each role, its
  privileges, and whether it has them directly, through another role or from a
  database or catalog rule) and **Rules on this table** (masks and row
  filters). Security administrators see every role; other roles see what
  applies to their active role. **Open in Data Access** opens the rules.
- **DDL**: the `CREATE TABLE` statement, with **Copy** and **Open in editor**.
- **Load history** (LakeSpace tables): every write the table keeps in its
  snapshot history, newest first, with the rows it added and removed and the
  total after it. Tables that do not record snapshots show **No load
  history**.
- **Details** (from the **...** menu; a tab for tables in other sources):
  **Business metadata** and the table's **Properties** (distribution,
  buckets, sort key, partition key, storage properties).

Click a group such as **Tables** or **Functions** to see its objects as a
table you can search. **Tables** in a LakeSpace database adds each table's
model, rows, size, queries and readers over 30 days, last write, owner and
whether a mask or row filter applies. Filter it with **Owner** or **Has
policy**, choose how many rows a page shows under **Rows per page**, and click
**Create table** to open a `CREATE TABLE` statement to finish in a SQL editor.

**Functions** lists each function's signature, language (SQL, Python, Java,
or AI for a SQL function that calls an AI function such as `AI_CLASSIFY`),
return type, owner and how often it ran over the last 30 days. When the engine
reports how many times each function was evaluated, the column is
**Calls · 30 d**; otherwise it is **Queries · 30 d**, the statements that
called it. Tabs filter by language. **New function** opens a
`CREATE FUNCTION` statement in a SQL editor, and **List in a query** in the
⋯ menu opens `SHOW FUNCTIONS` for the schema.

A **function** opens on **Insights**: its definition, **Calls** (the queries
that called it and how many failed, with one bar per day) and **Used in** (the
metrics, views and tasks you can see that call it). The header shows its
language and return type, its owner, which roles can call it, when it was
last edited and how popular it is. **Edit** opens a `CREATE OR REPLACE
FUNCTION` statement and **Use in query** a `SELECT` that calls it. The
evaluation count in **Calls** appears only when the engine reports it for
every statement in the period; otherwise it shows a dash.

A **semantic view** opens on **Insights**: **Most used metrics** counts the
metrics in your own questions over the last 30 days, and **Asked through**
shows where those questions came from: Astro, an agent you chat with, or a
dashboard you asked from. An agent or dashboard you cannot open is
shown as "Another agent" or "Another dashboard". Questions asked before this
was recorded are not counted there. The header shows its
metrics, dimensions, tables, owner, version and popularity. The **Metrics**,
**Dimensions** and **YAML** tabs show its definition. **Query** asks Astro what
you can ask with it, and **Open in Semantic Views** opens it for editing.

A **stream** opens on **Insights**: **Changes waiting** (rows inserted,
updated and deleted since the last consume), **Consumed by** (the task that
reads it, its runs today, the rows it applied today and its last run),
**Changes per hour** over the last 24 hours and its **Bookmark** (offset,
source version, when it goes stale if nobody reads it, and whether the source
table has row filters or masks). **Read changes** opens a query on it; the
**Changes waiting**, **Consumers** and **DDL** tabs show the waiting totals,
every recent consume and its statement.

A **pipe** opens on **Insights** for the last 7 days: **Files** (loaded,
waiting and failed, and files loaded per day), **Last error** with **Retry
file**, **Rows loaded** (this week, per file and the median load time) and
**Settings** (format, what happens on an error, how often it checks for
files). A file that fails is skipped; the other files keep loading. **Pause**
and **Resume** stop and restart it, **Show DDL** opens its statement, and the
**Files** and **Errors** tabs list its files.

A **routine load** shows **Throughput** (rows per second now, **Rows today**
and error rows) and **Lag by partition**; a partition 1,000 or more messages
behind is drawn in amber and the load is marked **Behind**. Routine loads are
being replaced by pipes, so the line under **Throughput**, **Rows today** and
the time in "behind since" come from the pipes that load the same table: rows
per second over the last 24 hours, rows loaded since midnight, and since when
files have been waiting. When no pipe you can see loads that table, the card
says there is no load history yet. **Pause**, **Resume** and **Show DDL** are in
the header.

A **task** opens on **Insights** for the last 30 days: **Runs** (how many
succeeded, the median time, the last run and one bar per run, red when it
failed) and **Reads and writes** (the tables its steps read and write, and
who is told when a run fails, such as "#revenue · Notifies on failure"). The
**Runs** tab counts the failures recorded for those targets in the last 30
days. LakeSpace keeps these failure notifications and shows them in the app;
it does not send them to Slack or email. The
header shows its schedule, the role it runs as, its steps and its next run.
**Run now** starts it if your role owns it; **Open in Tasks** opens its run
graph.

A **view** opens on **Insights**: its definition, the tables it **Reads from**,
what it is **Used by**, the **Top roles** that query it and its **Query time**
(queries, median and slowest over 30 days). **Definition**, **Lineage** and
**Access** are tabs; **Business metadata** is under **Details and properties**
in the **...** menu.

A **materialized view** opens on **Insights**: **Freshness** (base tables, last
refresh and its duration, refresh state, query rewrite), **Who reads it**, and
the **Last failure** when a refresh failed. **Refresh now** starts a refresh as
your active role. **Definition**, **Lineage** and **Access** are tabs.

Clicking a database opens its **Overview**: one card per object type with its
count (click a card to open that group in the tree), then **Insights** over
the last 30 days: **Largest tables**, **Most queried**, **Health** (refresh,
pipe, load and stream states, problems first) and **Recent changes** (objects
created, changed or dropped). The header shows the owner, the number of
objects, total size and the last write; **Create** opens a `CREATE TABLE`,
`CREATE VIEW` or `CREATE MATERIALIZED VIEW` statement in a SQL editor. The
**Objects** tab lists its tables and other objects. **Access** lists the
roles that Data Access rules let use the database, with their privileges and
whether the rule covers the whole catalog, the database or some of its tables;
unless you are a security administrator you see only your active role.
**Changes** lists every object created, changed or dropped in the last 30
days. Usage counts only the
queries your role may see in the audit history. Clicking a catalog lists its
databases. A managed catalog's **...** menu has
**Drop catalog**.

## Business metadata

Under **Details** (in the table's **...** menu), the **Business metadata** section lets you describe a
table for other people. It does not change who can read the data; access
rules still decide that.

| Field | How to change it |
| --- | --- |
| **Description** | Click **Edit**, type, then **Save**. |
| **Owner** | Click **Edit**, type a role name, then **Save**. |
| **Tags** | Type `key` or `key=value` (for example `domain=sales`) in the tag box and press Enter. Click a tag's remove button to delete it. |
| Column details | Click the edit button next to a column to set its **Classification** (**PUBLIC**, **INTERNAL**, **CONFIDENTIAL**, or **RESTRICTED**), **Description**, and **Tags**. |

**Lineage** lists the tables this table was filled from and the tables filled
from it. Successful `INSERT ... SELECT` and `CREATE TABLE ... AS SELECT` queries
in LakeSpace appear after the next catalog refresh. You see a relationship only
when your active role can access both tables. For example, after

```sql
INSERT INTO orders_archive SELECT * FROM orders WHERE order_date < '2026-05-04';
```

the lineage of `orders_archive` shows `default_catalog.DOCS_QA_SQL.orders`
upstream. **Used by** lists Semantic Views and Entities built on the table.

Open **Lineage** on a table to see the relations that supplied its data and
the relations written from it under your active role. An **External Iceberg**
source is identified by its catalog and table UUID. Recreating a table with
the same name starts a new lineage history. Historical edges appear after
both endpoints have a verified mapping to their original objects.

For a copy between a stage and a table, lineage shows the stage name while your active role can read the stage and see the table.

An approved external source shows **Mapped to** beside its native table name. Earlier writes keep their original external source.

## Stages in the tree

Each database can have **Stages**: named folders of files. Click a stage to
see its files, upload new ones, and delete old ones. Search the files or show
only **CSV**, **Parquet** or **JSON** files; click a folder to open it and the
path on the right to go back. **All** and the row count under the list count
the files in every folder of the stage, not only the open one. Click a file to see its path, size and a query
that reads it, written as `@stage/path` as in any LakeSpace SQL: **Open in editor** opens that query, and **Load into table**
opens a `COPY INTO` statement to finish. **Query files** queries every file in
the current folder. Right-click the
**Stages** group and choose **Create Stage** to add one. See
[Stages](/docs/data/stages).

Above the tabs, the stage shows how many files it holds in all its folders,
their total size, how many roles can read it and when a file was last
uploaded. A security administrator sees every role; anyone else sees only
whether their own role can read it.

When you click a CSV file, the panel also shows **Rows (est.)**, whether the
first line is a **Header**, the **Delimiter** (Comma, Tab, Semicolon or Pipe)
and the pipe it is **Loaded by**. LakeSpace reads only the first part of the
file to work these out, so the row count is an estimate. A Parquet file shows
its exact row count. An Iceberg `metadata.json` file shows the table's data
files, size and latest snapshot.

- **Insights** shows the last 30 days: **Files** (count, size, last upload and
  size per format), **Most queried files**, **Top roles reading this stage**
  and the pipes that load from it under **Loaded by**. Query counts come from
  your own queries, or from everyone's if you are an administrator.
- **Access** lists the roles that can read or write the stage, from Data
  Access rules. It is read only; change rules in Data Access.

## Catalogs

Click a catalog to see its source, its schemas, and when its metadata was
last synced. A catalog added from a connection also names how that connection
signs in, such as `Snowflake · access token`; the credential itself is never
shown. Another source's catalog opens on **Overview**: each schema with
its tables, views, materialized views and size as of the last sync, and a
**Sync** card with the last sync, how long it took and how many tables it
added. Under it, the card lists the tables recent syncs added or changed, such
as `ANALYTICS.FCT_REFUNDS added` or `ANALYTICS.DIM_ACCOUNT · 1 column added`,
with the date; it names only tables your role can see. **Most queried tables**
ranks the catalog's tables by how many of your queries in the last 30 days
named them as `catalog.schema.table` (an administrator's count includes
everyone's queries). **View in Queries** opens your query history.
**Access** lists the roles that Data Access rules let use the catalog, with
their privileges and whether the rule covers the whole catalog, some schemas
or some tables. It is read only. A security administrator sees every role;
anyone else sees only their own.
**Sync history** lists recent syncs, what started them and any error.
Queries on the catalog run as your active role; **Query** opens one in a SQL
editor.

- **Add catalog** (top of the page, or in a catalog's **...** menu) adds a
  LakeSpace (internal) catalog by name or connects a new source.
  See [Connections and external catalogs](/docs/data/connections-and-catalogs).
- **Create database** (a LakeSpace (internal) catalog's button, its **...**
  menu, or **Create database...** when you right-click it in the tree) adds a
  database to the catalog. A LakeSpace (internal) catalog lists **Databases**
  where another source's catalog lists **Schemas**; a new, empty database is
  listed to the role that created it.
- **Refresh metadata** re-reads the list of databases, tables, and columns
  from the source. It is shown to security administrators, to the role that
  owns the catalog, and to a role that a Data Access rule on the whole catalog
  grants **Refresh**. A rule on one schema or table does not allow it.
- **Drop catalog** removes a catalog that was added through LakeSpace.

## Limits and errors

- **No objects found** in the tree means your role sees nothing that matches
  the filter.
- `<name> is not listed for your role in <database>` after a search means the
  object exists but your active role cannot see it.
- A catalog whose source cannot be reached shows a sync error and no
  databases. Ask the owner of the connection to check its address and
  credentials.
