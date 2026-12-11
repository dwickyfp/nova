# Module 26: Compaction Manager

> Keep tables fast to read: compact small files and clear old snapshots.

---

## Concept

LakeSpace tables are Iceberg v3 tables in the Polaris catalog, with their data
files in the object store. Every write adds files and a snapshot, so a table
that takes many small writes collects many small files, deletion vectors and
snapshots. Compaction rewrites those files into fewer, larger ones; the
table's rows do not change.

The StarRocks compaction this page used to describe (`ALTER TABLE ... COMPACT`,
`information_schema.be_compactions`, `SHOW TABLET` compaction scores) is gone
with StarRocks, removed at the W5 cutover. There are no BEs or tablets to
compact and no compaction score. Table maintenance replaces it.

---

## Operations

Maintenance is an action on `ALTER TABLE`
([maintenance grammar](architecture/native-engine/grammar/maintenance.md)),
served by the LakeSpace gateway:

```sql
-- Compact small files and apply deletion vectors
ALTER TABLE orders OPTIMIZE;

-- Remove snapshots outside the retention window (see what would go first)
ALTER TABLE orders EXPIRE SNAPSHOTS OLDER THAN 30 DAYS DRY RUN;
ALTER TABLE orders EXPIRE SNAPSHOTS RETAIN LAST 10;

-- Delete files no snapshot references
ALTER TABLE orders REMOVE ORPHAN FILES OLDER THAN 7 DAYS;

-- Rewrite the table's manifests
ALTER TABLE orders REWRITE MANIFESTS;
```

- Each statement queues a maintenance job and returns one row: `status`
  (`QUEUED`, `ALREADY_QUEUED`, `DRY_RUN` or `SKIPPED`), `job_id` and `detail`.
  `DRY RUN` reports what would change and changes nothing.
- `OPTIMIZE` takes `STRATEGY = BINPACK | SORT` and `TARGET_FILE_SIZE`.
  `OPTIMIZE WHERE` on a column that is not a partition column is refused;
  on partition columns it is not served yet.
- `EXPIRE SNAPSHOTS` never removes the current snapshot, a snapshot inside the
  table's `RETENTION`, one a stream offset points to, or one a running query
  pinned. Values never go below LakeSpace's safety floors.
- Privileges: `EXPIRE SNAPSHOTS` and `REMOVE ORPHAN FILES` without `DRY RUN`
  need `OPERATE` on the table (in practice its ownership) and the
  destructive-action confirmation; every other action needs `ALTER`.
- Maintenance is DDL for transaction purposes: inside `BEGIN` it fails with
  `LAKESPACE_DDL_IN_TRANSACTION`.

### Monitor table health

```sql
SHOW TABLE HEALTH IN SCHEMA sales.public;
```

One row per table the role can read: `snapshot_count`, `data_file_count`,
`small_file_ratio`, `delete_vector_ratio`, `oldest_snapshot_at`,
`last_optimize_at` and `recommended_action`. `DESCRIBE TABLE` also shows the
state of a table's maintenance.

---

## LakeSpace UI

There is no Compaction Manager page. The mockup that used to be here showed
StarRocks per-partition compaction scores, which have no LakeSpace
equivalent. Run the statements above in a worksheet, and read
`SHOW TABLE HEALTH` to decide when a table needs `OPTIMIZE` or
`EXPIRE SNAPSHOTS`.
