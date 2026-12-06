---
title: Stages
description: Create a stage, upload, browse, download, and delete its files, and use them in SQL.
---

## What it is

A **stage** is a named folder of files that LakeSpace can read. Each stage belongs
to one database. You upload files to it, then query or load them with SQL by
writing `@` and the stage name, for example `@docs_qa_sql_files`.

You never handle storage passwords or locations: the stage keeps them, and
LakeSpace checks your access to the stage's database before it opens a file.

## Before you start

- Your active role needs access to the stage's scope. Creating or deleting a
  stage requires `DELETE`; uploading requires `INSERT`. Browsing and downloading
  require `SELECT` or `INSERT`.
- Stage names use lowercase letters, numbers, and underscores.

## Create a stage

1. Open **Database Explorer** and expand the database that should own the
   stage.
2. Right-click the **Stages** group under it (it is there even when the
   database has no stages yet) and choose **Create stage**.
3. In **Name**, type a name such as `docs_qa_sql_files` after the `@`.
4. Click **Create stage**.

Files of a stage created here are **Managed by LakeSpace**: each new stage
starts with its own empty folder. Creating another stage with
the same name after deletion does not reconnect the old files. Existing stages
keep their files and locations.

## Upload files

1. In **Database Explorer**, click the stage.
2. Click **Upload**.
3. Optional: choose another **Folder**. The list offers the folder you are
   viewing and the folders inside it.
4. Drag files onto the box, or click **Drop files here or browse**. Each file
   starts uploading at once.
5. Click **Done** when you are finished. Files still uploading keep going, and
   the file list updates as each one finishes.

Each file shows its progress and the time left. Click **×** to stop one
upload, or **Cancel uploads** to stop them all. A file whose upload stopped,
for example because the connection dropped, shows **Stopped** in red, with its
bar showing how far it got, and a retry button.

The stage's file list shows each file's name, size, and date. Click a folder
to open it. Click the delete button next to a file and confirm **Delete
File** to remove it; this cannot be undone.

## Use the files in SQL

```sql
LIST @docs_qa_sql_files;
SELECT * FROM @docs_qa_sql_files/new_orders.csv;
COPY INTO orders FROM @docs_qa_sql_files/new_orders.csv;
```

See [Query files in a stage](/docs/sql/query-files-in-stages) and
[Load data from files](/docs/sql/load-data-from-files).

## Stage Manager

The **Stage Manager** page lists every stage you can see, across databases.
Open it by going to `/stages` in the address bar of LakeSpace (it has
no menu item). It shows each stage's **Stage** name, **Database** (database and
schema), **Storage connection**, and **Created** date, 25 to a page.

- **Create stage** opens a form with **Name**, **Database**, **Schema**,
  **Storage connection** (a connection name from the server configuration,
  such as `production`). A connection name must be configured before you use it.
- When your active role is **ACCOUNTADMIN**, the form also offers **Base prefix**
  to register an existing folder. Leave it empty to create a new folder. Having
  ACCOUNTADMIN assigned while another role is active does not grant this access.
- Click a stage, or choose **Browse files** in its **...** menu, to open it.
  The **Files** tab lists names, formats, sizes and dates. Search by name or
  pick a format above the list. Click a folder to open it, and **Up one level**
  to go back.
- Click a file to see its path, size, format and date on the right, with a
  ready query (`SELECT * FROM @stage.path LIMIT 100`). **Open in editor** or
  **Query files** opens that query in a new worksheet; **Download** saves the
  file. A file's **...** menu also has **Copy query reference** (for example
  `@docs_qa_sql_files.new_orders.csv`) and **Delete file...**.
- **Upload** saves files in the folder you are viewing, or in the folder
  inside it you choose under **Folder**. Return to the stage root first if
  you want to upload there.
- **Delete stage...** in the stage's **...** menu removes it after you confirm.

> **Warning:** Deleting a stage removes only its registration. Files already
> stored under it are not deleted. Delete the files first if you no longer
> need them.

## On the LakeSpace engine

On the LakeSpace engine a stage is a LakeSpace object of its schema, and the
**Stage Manager** works on those stages with your active role:

- The list shows the stages your role may use, in every database.
- **Create stage** with a configured storage connection such as `production`
  makes a stage whose files LakeSpace keeps. Any other **Storage connection**
  is a connection made with `CREATE CONNECTION`: the stage reads the files
  already there and cannot change them. **Base prefix** names a folder below
  the stage. Creating a stage needs `CREATE STAGE` on the schema.
- **Browse** lists the stage's files and folders. It needs `READ` on the
  stage. Deleting a file needs `WRITE` and asks you to confirm.
- Deleting a stage needs its ownership. Its files are not deleted.
- **Upload** and downloading a file are not available. Put files in a stage
  with `COPY INTO @stage FROM (query)` and read them with
  `SELECT ... FROM @stage`. The answer is `On LakeSpace, files reach a stage
  with COPY INTO @stage and are read with SELECT ... FROM @stage; the stage has
  no upload or download`.
- File and folder names use letters, digits, `.`, `_`, `-` and `=`.

```sql
CREATE STAGE sales.public.landing;
LIST @sales.public.landing;
REMOVE @sales.public.landing/incoming/old.csv;
```

## Limits and errors

- JSON files can be uploaded but not queried. Use CSV, TSV, or Parquet.
- `Stage '<name>' not found in <database>` means the stage belongs to another
  database or was deleted. Without a selected database the message ends with
  `(no database is selected)`; choose the database in the worksheet first.
- `Stage '<name>' matches more than one stage in <database>` means stages with
  that name exist in more than one schema. Write the full name,
  `@<database>.<schema>.<stage>`.
- `Access denied` means your active role may not use the stage's database.
- `Storage connection is not configured` means the connection name is unknown.
  Ask your administrator for the configured name.
- Names, scope fields, and connection names must fit within 128 UTF-8 bytes;
  **Base prefix** allows 512. Some characters use more than one byte.
