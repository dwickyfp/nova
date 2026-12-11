---
title: Stages
description: Create a stage, put or upload files in it, list and remove them, and use them in SQL.
---

## What it is

A **stage** is a named folder of files that LakeSpace can read and write. A
stage belongs to a schema, like a table. In SQL you write `@` and the stage
name, for example `@landing`, and a path after it for a folder or file:
`@landing/orders/`.

You never handle storage passwords or locations: LakeSpace keeps them, and
checks your role's access to the stage before it opens a file.

## Before you start

- The examples use the schema `stage_demo` in the database `lake`. Your active
  role needs to create it, or an administrator creates it and grants your
  role access.
- Creating a stage needs `CREATE STAGE` on the schema; the role that creates
  it owns it. Reading its files needs `READ` on the stage, and writing or
  removing them needs `WRITE`.
- Stage names are like table names. File and folder names use letters,
  digits, `.`, `_`, `-` and `=`.

## Create a stage

```sql
CREATE SCHEMA lake.stage_demo;
USE SCHEMA lake.stage_demo;

CREATE STAGE landing;
CREATE STAGE csv_files FORMAT = (TYPE = CSV HEADER = TRUE) COMMENT = 'CSV files with a header line';
```

A stage in a database you made with `CREATE DATABASE` works the same way: it
can receive, list and remove files as soon as it is created.

A stage's `FORMAT` is the file format its files use when a statement does not
give one. `TYPE` is `CSV`, `JSON` or `PARQUET`. CSV also takes `HEADER`,
`DELIMITER`, `QUOTE` and `NULL_IF`. A stage without `FORMAT` needs one in each
statement that reads or writes its files.

See a stage's settings, or list the stages your role may use:

```sql
DESCRIBE STAGE csv_files;
SHOW STAGES IN SCHEMA lake.stage_demo;
```

Change a stage's settings with `ALTER STAGE`:

```sql
ALTER STAGE landing SET COMMENT = 'Files for the examples';
```

## Put files in a stage

Write the rows of a table or a query into files with `COPY INTO @stage`.
This creates the sample files the stage guides read:

```sql
CREATE TABLE orders (
  order_id INT,
  customer_id INT,
  order_date DATE,
  amount DECIMAL(10,2),
  status VARCHAR(20)
);
INSERT INTO orders VALUES
  (201, 1, DATE '2026-06-01', 55.00, 'new'),
  (202, 2, DATE '2026-06-02', 18.75, 'new'),
  (203, 3, DATE '2026-06-02', 99.90, 'shipped');

CREATE TABLE customers (customer_id INT, name VARCHAR(100));
INSERT INTO customers VALUES (1, 'Ana'), (2, 'Budi'), (3, 'Citra');

COPY INTO @landing/orders/ FROM orders FORMAT = (TYPE = CSV HEADER = TRUE);
COPY INTO @landing/prices/
  FROM (SELECT order_id, amount FROM orders)
  FORMAT = (TYPE = PARQUET);
```

Each `COPY INTO @stage` writes new files named `data_<id>_<n>.csv` (or
`.parquet`, `.json`) below the path and never replaces a file. See
[Unload data to a stage](/docs/sql/unload-data-to-stages).

### Upload files from your computer

In the **Database Explorer**, open the stage and click **Upload**. Drop files
or browse for them, and choose the folder they go in. Each file can be
queried as soon as it finishes. Uploading needs `WRITE` on the stage, and a
file can be at most 2 MB (the same limit as `GET`). A stage that reads a
connection's storage takes no uploads.

If the folder already has a file of the same name, the upload stops with
**Already in this folder** and keeps the file that is there. Click **Replace**
to upload it again over that file.

A client that sends a file with its statement, such as the Explorer, uploads
it with `PUT`. The file's name is in quotes; only the name is kept, not its
folders on your computer:

```sql no-run
PUT 'file://orders.csv' @landing/orders;
PUT 'file://orders.csv' @landing/orders OVERWRITE = TRUE;
```

`PUT` reports the file's `source` name, its `target` path below the stage,
its `size` and `UPLOADED`. Without `OVERWRITE = TRUE` a file of the same name
is kept and `PUT` fails. The file is stored as it was sent; `PUT` does not
compress it. A worksheet sends no file, so `PUT` typed there is refused.

## List, get and remove files

```sql
LIST @landing;
LIST @landing LIKE '%.parquet';
```

Each row has the file's `name` (its path below the stage), `size` in bytes,
`last_modified` and `etag`. Storage locations are never shown.

`GET` returns one file as one row: its `path`, `size` and `content`. Use a
name from `LIST`:

```sql no-run
GET @landing/orders/data_01a25069605177d98a6219177b7df422_0.csv;
```

A text file's content is shown as text; any other file as hexadecimal
starting with `0x`. A file larger than 2 MB is refused.

Remove the files in a folder. This writes a JSON file into `tmp/` and removes
it again:

```sql
COPY INTO @landing/tmp/ FROM orders FORMAT = (TYPE = JSON);
REMOVE @landing/tmp/;
```

Remove one file by its path, as `LIST` names it:

```sql no-run
REMOVE @landing/orders/data_01a25069605177d98a6219177b7df422_0.csv;
```

`REMOVE` asks you to confirm, and reports `files_removed`. A file that is
not there removes nothing and reports `0`.

## Use the files in SQL

```sql
SELECT $1, $2, $5 FROM @landing/orders/ (FORMAT => (TYPE = CSV HEADER = TRUE));
```

See [Query files in a stage](/docs/sql/query-files-in-stages) and
[Load data from files](/docs/sql/load-data-from-files).

## Stage Manager

The **Stage Manager** page lists the stages your role may use, in every
database. Open it by going to `/stages` in the address bar of LakeSpace (it has
no menu item).

- **Create stage** makes a stage whose files LakeSpace keeps. A **Storage
  connection** made with `CREATE CONNECTION` makes a stage that reads the
  files already there and cannot change them. **Base prefix** names a folder
  below the stage. Creating a stage needs `CREATE STAGE` on the schema.
- **Browse** lists the stage's files and folders. It needs `READ` on the
  stage. Deleting a file needs `WRITE` and asks you to confirm.
- Deleting a stage needs its ownership.

## Remove a stage

```sql no-run
DROP STAGE IF EXISTS landing;
```

## Limits and errors

| Message | What it means |
| --- | --- |
| `stage lake.stage_demo.landing has no FORMAT; give one` | Add `(FORMAT => (TYPE = ...))` after the stage path in a query, `FORMAT = (TYPE = ...)` in `COPY INTO`, or give the stage a `FORMAT`. |
| `COPY INTO needs a FORMAT, from the statement or the stage` | The same, for `COPY INTO`. |
| `file_format is not a LakeSpace property` | Write `FORMAT`, not `FILE_FORMAT`. |
| `stage ... does not exist` | Check the name. A stage your role has no access to is answered the same way. |
