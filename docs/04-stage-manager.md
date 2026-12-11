# Module 04: Stage Manager

> Snowflake-like stage abstraction: virtual folders backed by object storage.
> Users interact with stages only — storage backend is invisible.

> **Implementation status.** A stage is a LakeSpace gateway object
> ([pipelines grammar](architecture/native-engine/grammar/pipelines.md), §1).
> The app (`backend/app/modules/stages/`) runs the stage statements in the
> caller's own gateway session; the gateway decides who may see, create,
> drop, list or remove, and issues the storage keys for the one stage a
> statement names. The app never reads a stage's storage location or
> credentials. The earlier design (stages in `LAKESPACE_SYSTEM.CONFIG_STAGES`,
> `@stage` rewritten to StarRocks `FILES()`, access derived from StarRocks
> `SHOW GRANTS`) was removed with StarRocks at the W5 cutover.

---

## Concept

A **Stage** is a named folder that is an object of its `database.schema`, in
the same name space as its tables.

- An **internal stage** keeps its files in the database's lake, below
  `<lake_root>/_stages/`.
- An **external stage** (`CONNECTION = c`) reads files where they already
  are, under the `ENDPOINT` of an account `S3` connection
  (`s3://bucket[/folder]`, see [External Catalogs](10-external-catalogs.md)).
  It is read-only, and a location inside any database's lake root is
  refused, so a stage never reaches table files.

`SHOW STAGES` and `DESCRIBE STAGE` never return a storage location. A stage's
ID is its gateway `object_id`, which `OR REPLACE` changes.

---

## CRUD Operations

### Create Stage

```sql
CREATE STAGE lake.raw.landing
  PATH = 'incoming'
  FORMAT = (TYPE = CSV HEADER = TRUE)
  COMMENT = 'Files from the order system';

-- External, read-only
CREATE STAGE lake.raw.partner_drop CONNECTION = partner_s3;
```

Needs `CREATE STAGE` on the schema (and `USAGE` on the connection for an
external stage); the creating role owns the stage. In the UI, **Create stage**
takes the database, schema, name, a storage choice and an optional base
folder: a storage connection of the server configuration makes an internal
stage, any other name an external stage over that account connection.

### List Stages

```sql
SHOW STAGES [LIKE '...'] [IN ACCOUNT | DATABASE d | SCHEMA s];
DESCRIBE STAGE lake.raw.landing;
```

### Alter and Drop Stage

`ALTER STAGE … SET | UNSET` changes `PATH`, `FORMAT` or `COMMENT` (not the
connection). `DROP STAGE` needs ownership; the app's delete runs
`DROP STAGE`, and the stage's files stay where they are.

---

## File Operations

| Operation | SQL | Privilege |
|-----------|-----|-----------|
| Browse | `LIST @stage[/path] [LIKE …]`: path below the stage, size, last modification, ETag | `READ` |
| Upload | `PUT 'file://<name>' @stage[/folder] [OVERWRITE = TRUE]` (internal stages only) | `WRITE` |
| Read one file | `GET @stage/path` (up to `stage_get_max_bytes`, 2 MiB unless set) | `READ` |
| Delete | `REMOVE @stage[/path] [LIKE …]` (asks for confirmation) | `WRITE` |

- **Browse.** The Database Explorer shows the files and folders directly
  below a folder; no storage details are shown.
- **Upload.** Open the stage and click **Upload**. The file travels with a
  `PUT` statement to the gateway, which checks `WRITE` and its size limit. A
  file of the same name is kept and the upload fails, unless you choose to
  overwrite it. An external stage takes no uploads.
- **Download.** Not offered: `GET /api/v1/stages/{id}/files/{filename}`
  answers `400`. Read a file with `GET @stage/path` or
  `SELECT … FROM @stage`. A chat can attach a small stage file
  (**From a stage**) where the gateway serves `GET`.
- **Folders.** A folder is part of a file's path; there is no separate
  "New Folder" step.

### REST API

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/v1/stages` | Stages the active role can see |
| POST | `/api/v1/stages` | Create (`name`, `database_name`, `schema_name`, `storage_connection`, `base_prefix`) |
| GET / DELETE | `/api/v1/stages/{id}` | Describe / drop |
| GET | `/api/v1/stages/{id}/files?prefix=` | List one folder |
| POST | `/api/v1/stages/{id}/files` | Upload (multipart `file`, `path`, `overwrite`) |
| DELETE | `/api/v1/stages/{id}/files/{filename}` | Remove a file |
| GET | `/api/v1/stages/{id}/attachment/{filename}` | A small file for a chat attachment |
| GET | `/api/v1/stages/attach-availability` | Whether chat attachments from stages are served, and the size limit |

Create, drop, upload and delete are audited.

---

## Query Integration

### @stage Syntax

```sql
SELECT $1, $2 FROM @landing/orders.csv (FORMAT => (TYPE = CSV HEADER = TRUE));
SELECT * FROM @lake.raw.landing/prices/ (FORMAT => (TYPE = PARQUET));
```

`@stage[/path] [(FORMAT => (...))] [alias]` may follow `FROM` or `JOIN`. The
path names one file or a folder (every file below it). The read's `FORMAT`
applies, else the stage's; there is no detection from the file extension.
CSV columns are text named `$1`, `$2`, …; Parquet and JSON columns keep their
names. At most 1000 files are read. AVRO and ORC are not served.

### CTAS / INSERT / JOIN

```sql
CREATE TABLE payments AS
SELECT * FROM @landing/payments/ (FORMAT => (TYPE = PARQUET));

INSERT INTO fact_payments
SELECT * FROM @landing/new_data.parquet (FORMAT => (TYPE = PARQUET));

SELECT a.*, b.name
FROM @landing/transactions.parquet (FORMAT => (TYPE = PARQUET)) a
JOIN dim_customers b ON a.cust_id = b.id;
```

To load files, `COPY INTO table FROM @stage` is usually better
([Data Loading](15-data-loading.md)). A view, task or dynamic table that reads
a stage is `LAKESPACE_FEATURE_UNSUPPORTED`.

### Export to Stage

```sql
COPY INTO @landing/exports/orders/ FROM orders FORMAT = (TYPE = PARQUET);
```

See [Data Export](16-data-export.md).

---

## Stage Access Control

Stages carry their own privileges in the gateway's policy store, granted like
any object privilege:

```sql
GRANT READ ON STAGE lake.raw.landing TO ROLE analyst;
GRANT WRITE ON STAGE lake.raw.landing TO ROLE loader;
```

| Privilege | Browse / `LIST` | Query `@stage` / `COPY INTO` table / `GET` | Upload / `PUT` | `COPY INTO @stage` | Delete / `REMOVE` | Alter / Drop |
|-----------|-----|-----|-----|-----|-----|-----|
| `USAGE` | — (stage visible) | ❌ | ❌ | ❌ | ❌ | ❌ |
| `READ` | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ |
| `WRITE` | ❌ | ❌ | ✅ | ✅ | ✅ | ❌ |
| Ownership | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| None | Stage does not exist (`LAKESPACE_OBJECT_NOT_FOUND`) | | | | | |

The files are the stage's, so no table grant, row filter or mask applies to
them; reading them needs only `READ` on the stage.

### Storage keys

After the privilege check the gateway issues storage credentials for that one
stage: STS `AssumeRole` as the database's `stage_vendor` storage user, with a
session policy limited to the stage's folder and the checked access. A `READ`
key gets and lists files; a `WRITE` key puts, deletes and lists them and
cannot read them. Keys live 15 to 60 minutes and are cached per stage,
revision and access. A database without `stage_vendor` answers
`LAKESPACE_FEATURE_UNSUPPORTED`.
