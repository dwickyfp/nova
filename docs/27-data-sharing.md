# Module 27: Data Sharing

> Share data with other teams and external consumers — views, grants, and
> exports.

> **Implementation status.** LakeSpace has no share object (`CREATE SHARE`)
> and no Data Sharing page. Data is shared with the gateway's own means:
> views, grants to roles, row access and masking policies, and unloads to a
> stage ([governance grammar](architecture/native-engine/grammar/governance.md),
> [DDL grammar](architecture/native-engine/grammar/ddl.md) section 4). The
> cross-cluster example that had a consumer create a StarRocks
> `CREATE EXTERNAL CATALOG` over this deployment's Hive metastore and MinIO
> was removed with StarRocks at the W5 cutover.

---

## Sharing Methods

| Method | Description | Use Case |
|--------|-------------|----------|
| **Views + grants** | Grant `SELECT` on a curated view, and on what it reads, to a role | Internal teams |
| **Export to Stage** | `COPY INTO @stage` writes files the consumer reads | External partners |
| **SQL access** | The consumer signs in as a LakeSpace user and queries over a MySQL client or Flight SQL, under their role's grants | Applications and BI tools |

---

## Shared Views

```sql
-- Create a curated view for sharing
CREATE VIEW shared_order_summary AS
SELECT
    order_date,
    region,
    COUNT(*) AS order_count,
    SUM(amount) AS total_amount
FROM orders
GROUP BY order_date, region;

-- Grant access to a role, and the role to a user
GRANT SELECT ON VIEW shared_order_summary TO ROLE partner_role;
GRANT SELECT ON TABLE orders TO ROLE partner_role;
GRANT ROLE partner_role TO USER partner_user;
```

- A plain view has **invoker rights**: the reader needs a grant on the view
  and on every object it reads, and those objects' row filters and masks
  apply to the reader's role. A view never widens access.
- `SECURE VIEW` (owner rights, so a reader needs only the view) is not
  available yet (`LAKESPACE_FEATURE_UNSUPPORTED`). To hide rows or columns of
  the source from a consumer, put a row access policy or masking policy on
  the source table.
- Privileges are granted to roles, never directly to users.

## Export to a Stage

```sql
COPY INTO @partner_exports/order_report/
FROM (
  SELECT * FROM shared_order_summary
  WHERE order_date >= '2026-01-01'
)
FORMAT = (TYPE = PARQUET);
```

- Needs `WRITE` on the stage; the query reads as your role would, with its
  row filters and masks ([Data Export](16-data-export.md)).
- Unloads go to an internal stage. An external stage
  ([Stage Manager](04-stage-manager.md)) is read-only, so LakeSpace cannot
  write into a partner's own bucket.
- Give a consumer who is a LakeSpace user `READ` on the stage to `LIST`,
  `GET` or query the files.

---

## Security

| Control | Implementation |
|---------|---------------|
| Access control | `GRANT` / `REVOKE` to roles in the gateway's policy store |
| Data masking | Masking policies on the source columns |
| Row filtering | Row access policies on the source tables |
| Audit | Every governed action and every refusal produces a redacted audit event; app actions go to the PostgreSQL audit log |
| Encryption | Gateway connections use TLS; data at rest as the object store is configured |
