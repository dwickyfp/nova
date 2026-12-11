---
title: Connections and external catalogs
description: Add a LakeSpace (internal) catalog by name, or link a PostgreSQL database through a connection and query its tables next to your LakeSpace data.
---

## What it is

- A **connection** stores how to reach another database: its type, address,
  and the account LakeSpace signs in with. The password is stored encrypted and is
  never shown again.
- An **external catalog** is a database linked to a PostgreSQL connection. Its schemas and tables
  appear in [Database Explorer](/docs/data/database-explorer) and can be
  queried as `catalog.schema.table`.

A **LakeSpace (internal)** catalog needs no connection: LakeSpace stores its
data itself. See [Add a LakeSpace (internal) catalog](#add-a-lakespace-internal-catalog).

LakeSpace builds external catalogs from **PostgreSQL** connections only.
Connections of other types (**StarRocks**, **Snowflake**, **Iceberg**) can be
saved, but no catalog reads them. LakeSpace's own tables are Iceberg tables:
see [Iceberg catalogs](/docs/data/iceberg-catalogs).

## Before you start

- Managing connections needs a security administrator role, such as
  `ACCOUNTADMIN` or `SECURITYADMIN`. With another role, the **Connections**
  page says **Connections need a security admin role**.
- The other database must be reachable from LakeSpace, and you need an account on
  it. For PostgreSQL, grant the source account only the schema access and
  table reads that this connection needs. Keep a separate account for notebook writes.
- New catalogs are private: nobody can read their tables until an access
  policy grants it. See [Data access](/docs/access-control/data-access).

## See your connections

1. Open **Database Explorer**.
2. Click the **...** button (**Explorer actions**) and choose **Manage
   connections**.

The **Connections** page lists each connection as a row with its name and
description (or owner), its **Type**, the **Catalogs** built from it, its
**Credentials** (**Stored in LakeSpace** or **Secret store**; plus **writes
allowed** when notebooks may write to it) and a status: **Ready**, or **Missing credentials**. **All**, **Ready** and
**Needs attention** above the list filter it. Each row's **...** menu has:

| Action | What it does |
| --- | --- |
| **Create catalog** | Builds a new catalog from this connection. |
| **Enter credentials** | Replaces the stored username and password. |
| **Notebook writes** | (PostgreSQL and Snowflake) Sets a separate account that notebooks use to write to this source. |
| **Remove** | Deletes the connection after you confirm. |

Click a connection's name to open its details in a panel on the right.
**Overview** shows its status, how many catalogs are built on it, whether its
credentials are set and whether notebooks may write to it, then its type,
sign-in method, owner and dates. It lists the catalogs built on it. The second
tab, **Catalogs**, lists them one per row. The panel never shows the address or
the credentials. Its buttons are **Enter credentials** and **Create catalog**;
its **...** menu has **Notebook writes** and **Remove connection...**.

## Add a LakeSpace (internal) catalog

A LakeSpace (internal) catalog keeps its tables in LakeSpace's own storage.
You give it a name and nothing else: no address, connection or password.

1. In **Database Explorer**, click **+** above the tree, then **Add catalog**.
2. Keep **LakeSpace (internal)**, the first choice.
3. Type a **Catalog name**, for example `sales`. Use lower-case letters, digits
   and underscores, starting with a letter.
4. Click **Add catalog**.

The catalog appears in the tree. To add a database to it, right-click the
catalog and choose **Create database...**, or open it and click **Create
database**. Type a **Database name**, such as `analytics`, and click
**Create database**. Tables in it are queried as `catalog.database.table`,
for example `sales.analytics.orders`.

Adding a catalog needs a role that holds `CREATE DATABASE` on the account.
`ACCOUNTADMIN` holds it; for another role, ask an administrator to grant it.
The role that adds the catalog receives `USAGE` and `CREATE SCHEMA` on it, so
it sees the catalog and can create databases in it. Other roles need those
privileges granted. If LakeSpace adds the catalog but cannot grant them, a
message says so; ask an administrator to grant them.

In SQL, the same catalog is `CREATE DATABASE sales`, and a database in it
is `CREATE SCHEMA sales.analytics`.

If your deployment has no internal catalog set up, **Add catalog** says so and
creates nothing. Ask an administrator to set it up.

## Add a source and its catalog in one step

An external catalog is a linked database: LakeSpace reads another
PostgreSQL database through a PostgreSQL connection, and the data stays read
only. PostgreSQL is the one source a catalog can read.

1. In **Database Explorer**, click **Add catalog**.
2. Choose **PostgreSQL**.
3. Type a **Catalog name**, for example `sales_pg`.
4. Under **Connection**, pick an existing PostgreSQL connection, or choose
   **New PostgreSQL connection** and fill in:
   - **Connection name**;
   - the address: **Host**, **Port**, and **Database**;
   - the account: **Username** and **Password**.
5. Optionally add a comment, then click **Add catalog**.

In SQL, the same catalog is a connection, then a database linked to it:

```sql
CREATE CONNECTION sales_pg_conn TYPE = POSTGRES
  ENDPOINT = 'db.internal:5432/sales' SECRET = 'lakespace://sales_pg_conn';
CREATE DATABASE sales_pg FROM CONNECTION sales_pg_conn;
```

To add only a connection, click **New connection** on the Connections page,
choose the source, and click **Continue**; or pick a source under **Add another
source** at the bottom of the list to go straight to its details. Fill in
**Name** and the address, then click **Add connection** (**Back** returns to the
source list). Under **Credentials** you can **Enter them now** or **Use a secret store
reference** (the name of a secret your administrator set up, never the
password itself). If the connection cannot be added, the dialog stays open
and shows the reason, and nothing is saved: correct the details and click
**Add connection** again.

## Query an external catalog

```sql
SHOW CATALOGS;
SELECT * FROM pg_shop.public.customers LIMIT 2;
```

```text
id  name
1   Ani
2   Budi
```

Join it with a LakeSpace table:

```sql
SELECT COUNT(*)
FROM pg_shop.public.customers c
JOIN DOCS_QA_SQL.orders o ON o.customer_id = c.id;
```

External catalogs list tables, views, and materialized views. Iceberg tables
and views are labeled **Iceberg table** and **Iceberg view**.

## Read a PostgreSQL connection from the native gateway

Use a read-only PostgreSQL account with access to the source schemas and
tables you want to share. An administrator creates the gateway connection
with the same name and PostgreSQL endpoint as the connection in **Manage
connections**, and uses `lakespace://` followed by that name as its secret
reference. Choose **Enter credentials** to bind the account to that endpoint.

For a connection named `sales_source`, run
`CREATE DATABASE sales FROM CONNECTION sales_source` with a role that can
create databases and use the connection. Query a table by its full name,
such as `sales.public.orders`. Readers need access to the linked database,
the connection and the table. A linked database is read-only: `INSERT`,
`INSERT OVERWRITE`, `UPDATE`, `DELETE` and `MERGE` into one of its tables
fail, also inside a transaction, and nothing is written to the source. To
change the data, write to the PostgreSQL database itself. If the source
endpoint changes, enter the credentials again before querying.

The PostgreSQL reader supports boolean, integer, floating-point, text,
varchar and bytea columns. A relation containing another type cannot be
read yet.

## Keep a catalog up to date

LakeSpace reads the list of schemas, tables, and columns of each catalog added
from a connection, signed in with that connection's credentials, and keeps it
for search and browsing. It reads the list again every few minutes. When tables
are added or changed in the source and you need them sooner:

- open the catalog in Database Explorer and choose **Refresh metadata** in its
  **...** menu; or
- run `REFRESH CATALOG` in a worksheet:

```sql
REFRESH CATALOG pg_shop SCHEMA public TABLE customers;
```

```text
Catalog  Status  Databases  Relations  Error
pg_shop  ok      1          6          NULL
```

LakeSpace's own databases are not refreshed: Database Explorer reads them as
you browse, so new tables show up straight away. Refreshing one returns
`This catalog is read live in your session; only a catalog made from a
connection is refreshed`.

## Manage with SQL

`SHOW CONNECTIONS`, `DESCRIBE CONNECTION`, `CREATE CONNECTION`,
`DROP CONNECTION`, and `CREATE FOREIGN CATALOG` do the same from SQL. See
[LakeSpace SQL reference](/docs/sql/lakespace-sql-reference#connections-and-external-catalogs).

## Limits and errors

- MySQL, Hive, Kafka and other source types cannot be added as connections.
  To load data that arrives over time, put the files in a stage and create a
  [pipe](/docs/sql/pipes).
- If a catalog's metadata refresh fails, its databases do not appear in
  Database Explorer. The most common cause is a changed password or an account
  that was removed on the source: use **Enter credentials** to update it.
- A sync error that says `the error was withheld because it held credentials`
  hides the source's message to avoid showing secrets. Check the address and
  account on the source side.
- Removing a connection does not remove the data in the source database.
