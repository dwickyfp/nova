# Module 21: Backup & Recovery

> Table history, point-in-time reads and restore, and accidental deletion
> recovery.

> **Implementation status.** LakeSpace tables are Iceberg v3 tables, and every
> change is a new snapshot kept for the table's `RETENTION`. Recovery uses
> that history. StarRocks backups (`CREATE REPOSITORY`, `BACKUP SNAPSHOT`,
> `RESTORE SNAPSHOT`, `SHOW BACKUP`, `SHOW REPOSITORIES`) and its recycle bin
> (`RECOVER TABLE|DATABASE`) were removed with StarRocks at the W5 cutover;
> the gateway answers them with `backup is not a LakeSpace statement` (or the
> same message for the statement's first word). There are no backup jobs or
> repositories to manage.

---

## Recovery Concepts

| Concept | Description |
|---------|-------------|
| **Snapshot** | Each commit to a table is an Iceberg snapshot |
| **Retention** | How long earlier snapshots, and a dropped table, are kept (default 1 day, whole days) |
| **Time travel** | Reading a table as of an earlier snapshot (`AT` / `BEFORE`) |
| **Undrop** | Restoring a dropped table within its retention |

---

## Retention

```sql
ALTER TABLE customers SET RETENTION = 7 DAYS;
CREATE SCHEMA lake.sales RETENTION = 14 DAYS;  -- default for its tables
```

Changing a table's retention needs its ownership. The storage safety policy
caps it, and a longer retention keeps more old files in storage. Table
maintenance never expires a snapshot inside the retention
([Compaction Manager](26-compaction-manager.md)).

---

## Recovery Operations

### Bring back a dropped table

```sql
UNDROP TABLE customers_copy;
UNDROP TABLE customers_copy RENAME TO customers_restored;  -- name taken since
```

- Works within the table's retention, in the table's own schema.
- After `DROP SCHEMA … CASCADE`, create the schema again, then `UNDROP TABLE`
  each table. Views dropped with them must be created again.
- `UNDROP SCHEMA` and `UNDROP DATABASE` are not available yet.

### Read a table as it was earlier

```sql
SELECT COUNT(*) FROM orders AT (OFFSET => -1 HOUR);
SELECT * FROM orders AT (TIMESTAMP => TIMESTAMPTZ '2026-12-01 09:00:00+07:00');
SELECT * FROM orders BEFORE (QUERY => '<query ID>');
```

A point older than the retention is `LAKESPACE_SNAPSHOT_EXPIRED`; LakeSpace
never reads a newer snapshot instead. Row filters and masks apply to earlier
versions as to the current table.

### Restore earlier rows

```sql
-- Replace the table's rows with an earlier version
INSERT OVERWRITE INTO orders
SELECT * FROM orders BEFORE (QUERY => '<query ID of the mistaken DELETE>');

-- Or keep the earlier version as its own table
CREATE TABLE orders_earlier AS
SELECT * FROM orders AT (OFFSET => -1 DAY);
```

### Keep a copy as files

`COPY INTO @stage FROM table` writes the rows to a stage
([Data Export](16-data-export.md)).

---

### BI metadata (historical)

Until 2026-11-16 a `LAKESPACE_SYSTEM` snapshot also carried a dump of Apache
Superset's metadata database. Superset has been removed
([Architecture 17](arch-17-superset.md)); snapshots no longer include a BI
dump. Native Dataviz charts, dashboards and datasets are LakeSpace control
metadata and are recovered with it.

---

## Deployment recovery (operators)

Protecting the deployment itself (catalog, metadata and object storage) is an
operator task. On the single-host catalog stack the `lakespace-dr` tool
(`engine/crates/lakespace-dr`) runs recovery drills:

```text
lakespace-dr checkpoint --stack-dir DIR --out DIR [--namespace NS]... [--table NS.NAME]...
lakespace-dr restore    --stack-dir DIR --checkpoint DIR --name NAME [--incident-at-ms EPOCH_MS]
lakespace-dr discard    --stack-dir DIR --name NAME
lakespace-dr copy       --stack-dir DIR --checkpoint DIR --to s3://BUCKET[/PREFIX]
lakespace-dr fetch      --from s3://BUCKET[/PREFIX] --checkpoint-id ID --out DIR --objects DIR
```

`copy` and `fetch` read the off-host store's credentials from
`LAKESPACE_DR_COPY_ACCESS_KEY_ID` and `LAKESPACE_DR_COPY_SECRET_ACCESS_KEY`.
Each command prints JSON and exits 0 when the result is `VERIFIED`, 2 when it
is not (`UNRESOLVED`, `BROKEN`, `SAFE_HOLD`) and 1 on a refusal or error.

---

## Backup API (legacy)

`/api/v1/backup` (`backend/app/modules/backup/`) still exists and still builds
the StarRocks statements (`BACKUP SNAPSHOT`, `RESTORE SNAPSHOT`,
`CREATE REPOSITORY`, `SHOW BACKUP`, `SHOW REPOSITORIES`, `RECOVER`), which the
gateway refuses; `GET /api/v1/backup/recycle-bin` answers `501`. The Console
has no Backup Manager or backup scheduler. Use the SQL above instead.
