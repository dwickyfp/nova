# 06 — LakeSpace Metadata (formerly `LAKESPACE_SYSTEM` Tables)

> Where LakeSpace keeps its own state now, and how SQL users discover objects. `LAKESPACE_SYSTEM` was a StarRocks database holding every LakeSpace table; it was removed with StarRocks in the W5 cutover, and nothing reads or writes it.

Sources: `AGENTS.md` (State and effects), `backend/metadata_migrations/`, `backend/app/common/metadata_audit.py`,
`backend/app/modules/query/service.py` (`get_history`), `engine/crates/lakespace-sql/src/plan/discovery.rs`.
Historical design: [Architecture 06](../arch-06-lakespace-system-database.md).

---

## Concept

| State | Where it lives |
|---|---|
| Control metadata (configuration, audit, catalog store, AI and ML registries, tasks, workspaces, agents, dashboards) | PostgreSQL 17, database `lakespace_control`, schema `lakespace_meta` |
| Users, roles, privileges, row access and masking policies | The PG user and policy stores in `lakespace_meta` (`lakespace_users`, `lakespace_user_roles`, policy-store tables; see [POLICY_STORE.md](../architecture/native-engine/POLICY_STORE.md)) |
| Governed analytical data | The LakeSpace engine: Iceberg tables in the Polaris catalog, files in the object store |
| Stages | Schema objects of the LakeSpace engine ([02](02-stage-queries.md)) |
| Model artifacts, notebook and file payloads | The managed artifact / file storage |

`lakespace_meta` is **not** a SQL connection for users: neither the SQL Workspace nor the MySQL proxy can query it. The app reads and writes it through its services, inside actor-bound transactions, with row-level security on the tables that hold per-user data. Its schema is defined by the numbered migrations in `backend/metadata_migrations/`.

Queries such as `SELECT … FROM LAKESPACE_SYSTEM.AUDIT_LOG` or `LAKESPACE_SYSTEM.ML_MODELS` no longer work. Use the API surfaces or SQL discovery below.

---

## Main table groups in `lakespace_meta`

| Group | Tables (examples) | Read through |
|---|---|---|
| Audit | `audit_log` (partitioned monthly by `event_time`) | `GET /api/v1/query/history`, `/history/stats`; monitoring pages |
| User and policy store | `lakespace_users`, `lakespace_user_roles`, role grants, privileges, data policies | Users and access-control APIs; enforced by the gateway |
| AI registry | `config_ai_providers`, `config_ai_provider_credentials` (encrypted keys), `config_ai_models`, `config_model_aliases` | `/api/v1/ai/...` ([05](05-ai-functions.md)) |
| ML registry | `ml_models`, `ml_model_versions`, `ml_model_aliases`, `ml_runs`, `config_ml_jobs` | `/api/v1/ml/...` ([03](03-ml-model-ddl.md), [04](04-ml-predict-evaluate.md)) |
| Tasks (app scheduler) | `config_tasks`, `config_task_edges`, `config_task_graph_runs`, `config_task_runs` | Tasks page and APIs |
| Workspace and editor | `config_pinned_queries`, `config_user_preferences`, `config_workspaces`, `config_workspace_entries`, `config_workspace_shares` | Workspace APIs |
| Catalog store | `catalog_securables`, `catalog_annotations`, `catalog_lineage`, `catalog_securable_links`, `config_object_tags` | Catalog APIs |
| Dashboards | `config_dashboards`, `config_dashboard_widgets` | Dashboard APIs |
| Analytics | `stage_file_manifest`, `lineage_load_history`, `quality_table_stats`, `usage_query_stats` | Monitoring and catalog APIs |

The StarRocks-era tables that only served removed features are gone (for example `routine_load_jobs`, dropped by migration).

### `audit_log`

| Column | Notes |
|--------|-------|
| `event_time`, `record_id`, `log_id`, `query_id`, `event_type` | Identity of the event. |
| `user_name`, `active_role`, `security_context_version`, `session_id`, `ip_address`, `client_ip` | Actor context. |
| `object_type`, `object_name`, `action` | What was touched. |
| `sql_text` | The statement as the user wrote it, redacted. |
| `rewritten_sql` | The redacted form that ran, or `NULL` for a refusal before the engine. |
| `status`, `error_message`, `duration_ms`, `rows_affected` | Outcomes. |
| `database_name`, `schema_name`, `file_id`, `engine_query_ids` | Context. |

`QueryService` redacts before writing; `_audit_engine_result` writes `rewritten_sql = NULL` for a statement that never reached the engine. The history endpoints read the table through `AuditReader`, filtered to what the caller may see.

---

## Discovering objects with SQL

SQL users see engine objects, filtered to what their active role may see:

```sql
SHOW DATABASES;
SHOW SCHEMAS IN DATABASE sales;
SHOW TABLES;
SHOW STAGES;
SHOW STREAMS;
SHOW TASKS;
SHOW LOADS;

SELECT schema_name, name, owner_role, created_at
FROM sales.information_schema.tables;
```

The engine's `information_schema` views (`<db>.information_schema.<view>`, or `information_schema.<view>` in the current database) are `databases`, `schemata`, `tables`, `views`, `columns`, `streams`, `tasks`, `dynamic_tables`, `task_runs` and `loads`. Each lists only what the active role may read; a table's columns are `name`, `database_name`, `schema_name`, `owner_role`, `created_at` and `comment`. Grammar: [discovery](../architecture/native-engine/grammar/ddl.md) (§7).

---

## Invariant: no credentials in metadata

- AI provider keys are encrypted ciphertext in `config_ai_provider_credentials`, never returned in plaintext.
- `ml_models.training_sql` is the redacted form.
- `audit_log.sql_text` and `rewritten_sql` are redacted.
- Storage and catalog connections hold secret **references**, never secret values.

`tests/unit/test_ml_engine_training_sql.py` asserts the persisted training SQL carries no credential value; `tests/unit/test_audit_credential_redaction.py` covers audit rows.

---

## Verification

| Claim | Source |
|-------|--------|
| Table DDL, partitions, row-level security | `backend/metadata_migrations/*.sql` |
| Control metadata only in PostgreSQL | `AGENTS.md`, State and effects |
| History reads `audit_log` per caller | `backend/app/modules/query/service.py::get_history`, `common/metadata_audit.py` |
| Engine `information_schema` views | `engine/crates/lakespace-sql/src/plan/discovery.rs` |
| Stored training SQL is redacted | `tests/unit/test_ml_engine_training_sql.py` |
