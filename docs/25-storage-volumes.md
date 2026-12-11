# Module 25: Storage Volumes

> Where LakeSpace keeps table data, and what replaced StarRocks storage volumes.

---

## Status: removed

Storage volumes were StarRocks objects for shared-data (cloud-native) tables:
`CREATE STORAGE VOLUME`, `SHOW STORAGE VOLUMES`, `SET ... AS DEFAULT STORAGE
VOLUME` and the `storage_volume` table and database property. They went away
with StarRocks at the W5 cutover. LakeSpace has no storage volume object, no
page for one, and no statement that names a storage location for a table.

---

## How LakeSpace stores tables now

```
LakeSpace table    →  Iceberg v3 table in the Polaris catalog  →  files in the object store
LakeSpace stage    →  folder of files the gateway reads/writes →  object store (_stages/)
```

- **Tables.** `CREATE TABLE` always creates a managed Iceberg v3 table. There
  is no `ENGINE`, `DISTRIBUTED BY` or free-form `PROPERTIES (...)`; each table
  gets a location of its own under the lake root, chosen by the gateway
  ([DDL grammar](architecture/native-engine/grammar/ddl.md), section 3).
- **Databases.** On a gateway configured with an internal catalog,
  `CREATE DATABASE d` makes a Polaris catalog of its own (`lakespace_d` by
  default) allowed only the folder `<lake_root>/d`. The database's row holds
  its name, catalog and owner role, never an address or credential.
- **Credentials.** The gateway holds no storage key for tables: reads use
  vended, table-scoped credentials from the catalog. Users never see a bucket,
  path or key.
- **Local stack.** `docker/docker-compose-engine.yml` runs the lake object
  store (`lakespace-lake`, RustFS with STS), the Polaris Iceberg REST catalog
  and its PostgreSQL database (`lakespace-catalog-db`). Production storage is
  configured by the operator in the deployment template, not from SQL.

To work with files rather than tables, use a [stage](04-stage-manager.md).
To keep a table compact and its history bounded, see
[table maintenance](26-compaction-manager.md).
