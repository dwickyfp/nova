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
  **Pipes**, **Stages**, **Tasks**, **Functions**, and LakeSpace objects such as
  **Semantic views**, **Entities** and **Feature views**, each with a count.
  Databases in other catalogs show only **Tables**, **Views**, and
  **Materialized views**. A table shows its row count next to its name.

Nothing on this page changes your data, except creating a stage, adding a
catalog, and editing business metadata.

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
| **New query on** *name* | Opens `SELECT * ... LIMIT 100` for it in a SQL editor. |
| **Preview data** | Opens the object on its **Data preview** tab. |
| **Ask Astro about** *name* | Opens the object and asks Astro what it holds and how to query it. |
| **Copy name** | Copies its full name. |
| **Copy CREATE statement** | (Tables) Copies the statement that creates the table. |

## Table details

Click a table to see its model, row count, size and number of columns under
its name. **Query** opens `SELECT * ... LIMIT 100` for it in a SQL editor, and
its **...** menu also has **Copy CREATE statement**. The table has four tabs:

- **Columns**: every column with its type, whether it may be empty, its
  default, its description and its key (for example **Primary key** or
  **Partition**). Type in **Search columns** to narrow the list.
- **Data preview**: the first 10 rows. **Open in editor** opens the preview
  query in a SQL editor; **Refresh** loads the rows again.
- **Details**: **Business metadata** and the table's **Properties**
  (distribution, buckets, sort key, partition key, storage properties).
- **DDL**: the `CREATE TABLE` statement, with **Copy** and **Open in editor**.

Views and materialized views show their definition (the query behind them).
Materialized views also show their refresh type, whether they are active,
the last refresh state, and the **Last refresh error** if one failed.

Clicking a database shows one card per object type with its count (click a
card to open that group in the tree), then its tables and other objects;
clicking a catalog lists its databases. A managed catalog's **...** menu has
**Drop catalog**.

## Business metadata

Under **Details**, the **Business metadata** section lets you describe a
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

## Stages in the tree

Each database can have **Stages**: named folders of files. Click a stage to
see its files, upload new ones, and delete old ones. Right-click the
**Stages** group and choose **Create Stage** to add one. See
[Stages](/docs/data/stages).

## Catalogs

Click a catalog to see its source, its databases, and when its metadata was
last synced.

- **Add catalog** (top of the page, or on a catalog) connects a new source.
  See [Connections and external catalogs](/docs/data/connections-and-catalogs).
- **Refresh metadata** re-reads the list of databases, tables, and columns
  from the source. It is shown to security administrators.
- **Drop catalog** removes a catalog that was added through LakeSpace.

## Limits and errors

- **No objects found** in the tree means your role sees nothing that matches
  the filter.
- `<name> is not listed for your role in <database>` after a search means the
  object exists but your active role cannot see it.
- A catalog whose source cannot be reached shows a sync error and no
  databases. Ask the owner of the connection to check its address and
  credentials.
