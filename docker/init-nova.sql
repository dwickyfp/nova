-- =============================================
-- LakeSpace StarRocks Init Script
-- Runs once on first startup via starrocks-init container
-- =============================================

-- ── Global Session Variables ──
SET GLOBAL time_zone = 'Asia/Jakarta';
SET GLOBAL enable_pipeline_engine = true;
SET GLOBAL parallel_fragment_exec_instance_num = 1;
SET GLOBAL enable_profile = false;
SET GLOBAL query_timeout = 300;
SET GLOBAL exec_mem_limit = 2147483648;
SET GLOBAL enable_spill = true;
SET GLOBAL spill_mode = "auto";
SET GLOBAL enable_materialized_view_rewrite = true;
-- Strict Ranger mode requires one explicit role. Activating every assigned role
-- would let Ranger resolve a union of unrelated authorization contexts.
SET GLOBAL activate_all_roles_on_login = false;
SET GLOBAL query_queue_concurrency_limit = 100;
SET GLOBAL query_queue_max_queued_queries = 1000;
SET GLOBAL query_queue_pending_timeout_second = 300;

-- ── Create ACCOUNTADMIN role (IMMUTABLE — never drop/revoke) ──
-- This is the SUPER USER role — maximum privileges, cannot be restricted
CREATE ROLE IF NOT EXISTS ACCOUNTADMIN;
CREATE ROLE IF NOT EXISTS SECURITYADMIN;

-- Object-level privileges (ALL databases, tables, views, etc.)
GRANT ALL ON CATALOG default_catalog TO ROLE ACCOUNTADMIN WITH GRANT OPTION;
-- ALL ON CATALOG does NOT include CREATE DATABASE: a role holding every other
-- catalog privilege is still refused CREATE DATABASE with error 5203. Grant it
-- explicitly (NOVA: ACCOUNTADMIN = maximum privilege).
GRANT CREATE DATABASE ON CATALOG default_catalog TO ROLE ACCOUNTADMIN;
GRANT ALL ON ALL DATABASES TO ROLE ACCOUNTADMIN WITH GRANT OPTION;
GRANT ALL ON ALL TABLES IN ALL DATABASES TO ROLE ACCOUNTADMIN WITH GRANT OPTION;
GRANT ALL ON ALL VIEWS IN ALL DATABASES TO ROLE ACCOUNTADMIN WITH GRANT OPTION;
GRANT ALL ON ALL MATERIALIZED VIEWS IN ALL DATABASES TO ROLE ACCOUNTADMIN WITH GRANT OPTION;
GRANT ALL ON ALL FUNCTIONS IN ALL DATABASES TO ROLE ACCOUNTADMIN WITH GRANT OPTION;

-- Built-in roles. A custom role cannot hold NODE and some cluster-admin bits
-- directly — the engine directs callers to a built-in role — so ACCOUNTADMIN is
-- granted them to be equal to root.
GRANT root TO ROLE ACCOUNTADMIN;
GRANT db_admin TO ROLE ACCOUNTADMIN;
GRANT cluster_admin TO ROLE ACCOUNTADMIN;
GRANT user_admin TO ROLE ACCOUNTADMIN;
GRANT security_admin TO ROLE ACCOUNTADMIN;

-- System-level privileges (explicit — NOT covered by ALL ON *.*)
GRANT OPERATE ON SYSTEM TO ROLE ACCOUNTADMIN;
GRANT CREATE RESOURCE GROUP ON SYSTEM TO ROLE ACCOUNTADMIN;
GRANT CREATE WAREHOUSE ON SYSTEM TO ROLE ACCOUNTADMIN;
GRANT CREATE RESOURCE ON SYSTEM TO ROLE ACCOUNTADMIN;
GRANT CREATE EXTERNAL CATALOG ON SYSTEM TO ROLE ACCOUNTADMIN;
GRANT REPOSITORY ON SYSTEM TO ROLE ACCOUNTADMIN;
GRANT CREATE STORAGE VOLUME ON SYSTEM TO ROLE ACCOUNTADMIN;
GRANT BLACKLIST ON SYSTEM TO ROLE ACCOUNTADMIN;
GRANT FILE ON SYSTEM TO ROLE ACCOUNTADMIN;
GRANT PLUGIN ON SYSTEM TO ROLE ACCOUNTADMIN;
GRANT SECURITY ON SYSTEM TO ROLE ACCOUNTADMIN;

-- ── Create nova_admin user ──
-- Default password: nova (must be changed on first login)
CREATE USER IF NOT EXISTS 'nova_admin' IDENTIFIED BY '!1password';
GRANT ACCOUNTADMIN TO USER 'nova_admin'@'%';
SET DEFAULT ROLE ACCOUNTADMIN TO 'nova_admin'@'%';

-- ── Create NOVA_SYSTEM database ──
CREATE DATABASE IF NOT EXISTS NOVA_SYSTEM;

-- ═══════════════════════════════════════
-- StarRocks has catalog.database.table namespaces (no nested schemas).
-- LakeSpace keeps all state in the single NOVA_SYSTEM database and uses a
-- <group>_<table> naming convention to preserve logical grouping.
--
-- CONFIG group (Primary Key tables — CRUD)
-- ═══════════════════════════════════════

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_STAGES (
  id                  VARCHAR(64) NOT NULL,
  name                VARCHAR(128) NOT NULL,
  database_name       VARCHAR(128) NOT NULL,
  schema_name         VARCHAR(128) NOT NULL,
  storage_connection  VARCHAR(128) NOT NULL,
  base_prefix         VARCHAR(512) NOT NULL,
  created_at          DATETIME DEFAULT CURRENT_TIMESTAMP,
  created_by          VARCHAR(128)
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_PINNED_QUERIES (
  id            VARCHAR(64) NOT NULL,
  user_name     VARCHAR(128) NOT NULL,
  name          VARCHAR(256) NOT NULL,
  sql_text      TEXT NOT NULL,
  database_name VARCHAR(128),
  schema_name   VARCHAR(128),
  is_shared     BOOLEAN DEFAULT "false",
  created_at    DATETIME DEFAULT CURRENT_TIMESTAMP
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_USER_PREFERENCES (
  user_name  VARCHAR(128) NOT NULL,
  pref_key   VARCHAR(128) NOT NULL,
  pref_value TEXT,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
) PRIMARY KEY (user_name, pref_key)
DISTRIBUTED BY HASH(user_name) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_WORKSPACE_ENTRIES (
  id           VARCHAR(64) NOT NULL,
  user_name    VARCHAR(128) NOT NULL,
  parent_path  VARCHAR(1024) NOT NULL,
  name         VARCHAR(256) NOT NULL,
  entry_type   VARCHAR(32) NOT NULL,
  object_key   VARCHAR(1024),
  size_bytes   BIGINT DEFAULT "0",
  etag         VARCHAR(256),
  created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
  deleted_at   DATETIME,
  is_deleted   BOOLEAN DEFAULT "false"
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

-- Shared workspaces and the roles they are shared with. Files of a shared
-- workspace live in CONFIG_WORKSPACE_ENTRIES under the namespace ~ws/<id>.
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_WORKSPACES (
  id           VARCHAR(64) NOT NULL,
  name         VARCHAR(256) NOT NULL,
  owner        VARCHAR(128) NOT NULL,
  created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
  is_deleted   BOOLEAN DEFAULT "false"
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_WORKSPACE_SHARES (
  workspace_id VARCHAR(64) NOT NULL,
  role_name    VARCHAR(128) NOT NULL,
  permission   VARCHAR(16) NOT NULL,
  granted_by   VARCHAR(128),
  granted_at   DATETIME DEFAULT CURRENT_TIMESTAMP
) PRIMARY KEY(workspace_id, role_name)
DISTRIBUTED BY HASH(workspace_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_WORKSPACE_FILE_VERSIONS (
  id          VARCHAR(64) NOT NULL,
  entry_id    VARCHAR(64) NOT NULL,
  user_name   VARCHAR(128) NOT NULL,
  version     BIGINT NOT NULL,
  object_key  VARCHAR(1024) NOT NULL,
  size_bytes  BIGINT DEFAULT "0",
  etag        VARCHAR(256),
  created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
ORDER BY (entry_id, version)
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_AI_PROVIDERS (
  id             VARCHAR(64) NOT NULL,
  name           VARCHAR(128) NOT NULL,
  type           VARCHAR(32) NOT NULL,
  endpoint       VARCHAR(512) NOT NULL,
  api_key        VARCHAR(512),
  default_params TEXT,
  is_active      BOOLEAN DEFAULT "true",
  created_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
  created_by     VARCHAR(128)
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_AI_MODELS (
  id             VARCHAR(64) NOT NULL,
  provider_id    VARCHAR(64) NOT NULL,
  name           VARCHAR(128) NOT NULL,
  display_name   VARCHAR(256),
  type           VARCHAR(32) NOT NULL,
  max_tokens     INT DEFAULT "4096",
  logical_alias  VARCHAR(128),
  revision       VARCHAR(128),
  dimensions     INT,
  modality       VARCHAR(32),
  metric         VARCHAR(32),
  default_params TEXT,
  is_active      BOOLEAN DEFAULT "true",
  created_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
  created_by     VARCHAR(128)
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_ENTITIES (
  catalog_name  VARCHAR(128) NOT NULL,
  database_name VARCHAR(128) NOT NULL,
  schema_name   VARCHAR(128) NOT NULL,
  name          VARCHAR(128) NOT NULL,
  id            VARCHAR(64) NOT NULL,
  description   TEXT,
  relation_name VARCHAR(512) NOT NULL,
  key_columns   JSON NOT NULL,
  owner_name    VARCHAR(128) NOT NULL,
  tags          JSON,
  status        VARCHAR(32) NOT NULL,
  created_at    DATETIME NOT NULL,
  updated_at    DATETIME NOT NULL
) PRIMARY KEY(catalog_name, database_name, schema_name, name)
DISTRIBUTED BY HASH(catalog_name, database_name, schema_name, name) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

-- LakeSpace Catalog store: catalogs, synced objects and columns, and sync runs.
-- Mirrors backend/app/modules/catalog/repository.py. No credential column.
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CATALOG_CATALOGS (
    name               VARCHAR(256) NOT NULL,
    kind               VARCHAR(32) NOT NULL,
    catalog_type       VARCHAR(64) NOT NULL,
    managed            BOOLEAN NOT NULL,
    source             VARCHAR(32) NOT NULL,
    metastore_type     VARCHAR(32),
    metastore_uri      VARCHAR(1024),
    storage_connection VARCHAR(256),
    comment            VARCHAR(1024),
    properties_json    STRING,
    status             VARCHAR(32),
    last_sync_at       DATETIME,
    last_sync_error    VARCHAR(2048),
    created_by         VARCHAR(128),
    created_at         DATETIME,
    updated_at         DATETIME,
    dropped_at         DATETIME
) PRIMARY KEY(name)
DISTRIBUTED BY HASH(name) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CATALOG_OBJECTS (
    id            VARCHAR(64) NOT NULL,
    catalog_name  VARCHAR(256) NOT NULL,
    database_name VARCHAR(256) NOT NULL,
    object_name   VARCHAR(256) NOT NULL,
    object_type   VARCHAR(32) NOT NULL,
    engine        VARCHAR(64),
    comment       VARCHAR(2048),
    row_count     BIGINT,
    data_size     BIGINT,
    fingerprint   VARCHAR(64),
    first_seen_at DATETIME,
    last_seen_at  DATETIME,
    dropped_at    DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CATALOG_COLUMNS (
    id             VARCHAR(64) NOT NULL,
    catalog_name   VARCHAR(256) NOT NULL,
    database_name  VARCHAR(256) NOT NULL,
    object_name    VARCHAR(256) NOT NULL,
    ordinal        INT NOT NULL,
    column_name    VARCHAR(256) NOT NULL,
    data_type      VARCHAR(1024),
    is_nullable    BOOLEAN,
    column_comment VARCHAR(2048)
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CATALOG_SYNC_RUNS (
    id           VARCHAR(64) NOT NULL,
    catalog_name VARCHAR(256) NOT NULL,
    `trigger`    VARCHAR(32) NOT NULL,
    status       VARCHAR(32) NOT NULL,
    started_at   DATETIME,
    finished_at  DATETIME,
    counts_json  STRING,
    error        VARCHAR(2048)
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

-- LakeSpace Catalog connections (phase 2): external sources foreign catalogs are
-- built from. Endpoint metadata and a secret reference only, never a secret.
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CATALOG_CONNECTIONS (
    name             VARCHAR(256) NOT NULL,
    connector_type   VARCHAR(64) NOT NULL,
    host             VARCHAR(512) NOT NULL,
    port             INT,
    database_name    VARCHAR(256),
    options_json     STRING,
    secret_ref       VARCHAR(1024) NOT NULL,
    owner            VARCHAR(128),
    comment          VARCHAR(1024),
    created_at       DATETIME,
    updated_at       DATETIME
) PRIMARY KEY(name)
DISTRIBUTED BY HASH(name) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

-- Credentials entered through LakeSpace for a connection whose secret_ref is
-- nova://<name>. Fernet ciphertext only; never read back to a client.
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CATALOG_CONNECTION_CREDENTIALS (
    connection_name  VARCHAR(256) NOT NULL,
    username_enc     STRING NOT NULL,
    password_enc     STRING NOT NULL,
    updated_by       VARCHAR(128),
    updated_at       DATETIME
) PRIMARY KEY(connection_name)
DISTRIBUTED BY HASH(connection_name) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

-- The credential notebook write-back uses (Postgres, Snowflake). The engine's
-- JDBC catalog keeps its read credential and stays read-only.
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CATALOG_CONNECTION_WRITE_CREDENTIALS (
    connection_name  VARCHAR(256) NOT NULL,
    username_enc     STRING NOT NULL,
    password_enc     STRING NOT NULL,
    updated_by       VARCHAR(128),
    updated_at       DATETIME
) PRIMARY KEY(connection_name)
DISTRIBUTED BY HASH(connection_name) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

-- LakeSpace Catalog business metadata (phase 3). Securable ids are stable per
-- catalog, database, relation, and column; tags, annotations, lineage, and
-- Semantic View/entity links attach to them and outlive a drop. Mirrors
-- backend/app/modules/catalog/{securables,metadata,lineage,links}.py.
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CATALOG_SECURABLES (
    id             VARCHAR(64) NOT NULL,
    securable_type VARCHAR(32) NOT NULL,
    catalog_name   VARCHAR(256) NOT NULL,
    database_name  VARCHAR(256) NOT NULL,
    object_name    VARCHAR(256) NOT NULL,
    column_name    VARCHAR(256) NOT NULL,
    parent_id      VARCHAR(64),
    data_type      VARCHAR(1024),
    ordinal        INT,
    first_seen_at  DATETIME,
    updated_at     DATETIME,
    dropped_at     DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CATALOG_ANNOTATIONS (
    securable_id   VARCHAR(64) NOT NULL,
    securable_type VARCHAR(32) NOT NULL,
    comment        VARCHAR(4096),
    owner_name     VARCHAR(128),
    owner_type     VARCHAR(16),
    classification VARCHAR(32),
    updated_at     DATETIME,
    updated_by     VARCHAR(128)
) PRIMARY KEY(securable_id)
DISTRIBUTED BY HASH(securable_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CATALOG_LINEAGE (
    id             VARCHAR(64) NOT NULL,
    source_id      VARCHAR(64) NOT NULL,
    target_id      VARCHAR(64) NOT NULL,
    source_name    VARCHAR(1024) NOT NULL,
    target_name    VARCHAR(1024) NOT NULL,
    statement_kind VARCHAR(32) NOT NULL,
    first_seen_at  DATETIME,
    last_seen_at   DATETIME,
    last_query_id  VARCHAR(64)
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CATALOG_SECURABLE_LINKS (
    id            VARCHAR(64) NOT NULL,
    owner_type    VARCHAR(32) NOT NULL,
    owner_id      VARCHAR(64) NOT NULL,
    owner_label   VARCHAR(512),
    securable_id  VARCHAR(64) NOT NULL,
    relation_name VARCHAR(1024) NOT NULL,
    updated_at    DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

-- Assistant conversations. Persisted per user so history survives a reload;
-- every read/write is filtered by user_name. No credential column exists here.
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_ASSISTANT_THREADS (
    thread_id         VARCHAR(64) NOT NULL,
    user_name         VARCHAR(128) NOT NULL,
    title             VARCHAR(256) NOT NULL,
    workspace_file_id VARCHAR(64),
    agent_id          VARCHAR(64),
    learning_enabled  BOOLEAN NOT NULL DEFAULT "true",
    created_at        DATETIME NOT NULL,
    updated_at        DATETIME NOT NULL
) PRIMARY KEY(thread_id)
DISTRIBUTED BY HASH(thread_id) BUCKETS 1
ORDER BY (user_name, updated_at, thread_id)
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_ASSISTANT_MESSAGES (
    message_id  VARCHAR(64) NOT NULL,
    thread_id   VARCHAR(64) NOT NULL,
    user_name   VARCHAR(128) NOT NULL,
    seq         INT NOT NULL,
    role        VARCHAR(16) NOT NULL,
    content     TEXT,
    created_at  DATETIME NOT NULL,
    agent_id    VARCHAR(64),
    model_name  VARCHAR(128),
    prompt_tokens     INT,
    completion_tokens INT,
    total_tokens      INT,
    steps             JSON,
    instructions      TEXT,
    security_context  JSON,
    feedback          VARCHAR(16),
    attachments       JSON,
    learning_state    VARCHAR(32)
) PRIMARY KEY(message_id)
DISTRIBUTED BY HASH(message_id) BUCKETS 1
ORDER BY (thread_id, seq)
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

-- LakeSpace Catalog tags, keyed by securable id (CATALOG_SECURABLES.id). Mirrors
-- backend/app/modules/catalog/metadata.py, which also moves a pre-catalog
-- name-keyed table aside on startup.
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_OBJECT_TAGS (
    securable_id   VARCHAR(64) NOT NULL,
    tag_key        VARCHAR(128) NOT NULL,
    tag_value      VARCHAR(512),
    securable_type VARCHAR(32) NOT NULL,
    created_at     DATETIME,
    created_by     VARCHAR(128),
    updated_at     DATETIME,
    updated_by     VARCHAR(128)
) PRIMARY KEY(securable_id, tag_key)
DISTRIBUTED BY HASH(securable_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_DASHBOARDS (
  id          VARCHAR(64) NOT NULL,
  name        VARCHAR(256) NOT NULL,
  description TEXT,
  is_shared   BOOLEAN DEFAULT "false",
  created_by  VARCHAR(128),
  created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_DASHBOARD_WIDGETS (
  id              VARCHAR(64) NOT NULL,
  dashboard_id    VARCHAR(64),
  title           VARCHAR(256),
  sql_text        TEXT,
  chart_type      VARCHAR(32),
  x_axis          VARCHAR(64),
  y_axis          VARCHAR(64),
  position_x      INT,
  position_y      INT,
  width           INT DEFAULT "4",
  height          INT DEFAULT "3",
  refresh_seconds INT DEFAULT "300",
  created_at      DATETIME DEFAULT CURRENT_TIMESTAMP
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

-- Phase 9 Task Orchestration (NOVA-23) — graph definitions and run history.
-- Credential-invisible by construction: no password/token/secret/credential
-- column exists, and wal_marks holds metadata only (partition names, IDs, timestamps).
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_TASKS (
    id             VARCHAR(64) NOT NULL,
    name           VARCHAR(256) NOT NULL,
    database_name  VARCHAR(128),
    schema_name    VARCHAR(128),
    definition     TEXT,
    schedule_kind  VARCHAR(32) NOT NULL,
    schedule_expr  VARCHAR(256),
    timezone       VARCHAR(64) NOT NULL,
    when_expr      TEXT,
    overlap_policy VARCHAR(32),
    owner_role     VARCHAR(128),
    created_by     VARCHAR(128),
    consecutive_fail_count INT DEFAULT "0",
    version        BIGINT DEFAULT "1",
    handler        VARCHAR(64) DEFAULT "sql",
    handler_config JSON,
    lifecycle_state VARCHAR(16) DEFAULT "STARTED",
    when_ast       STRING,
    created_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at     DATETIME DEFAULT CURRENT_TIMESTAMP
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_TASK_EDGES (
  id          VARCHAR(64) NOT NULL,
  graph_id    VARCHAR(64) NOT NULL,
  parent_task VARCHAR(256) NOT NULL,
  child_task  VARCHAR(256) NOT NULL,
  edge_kind   VARCHAR(16) NOT NULL DEFAULT 'after',
  created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_TASK_ROLE_BINDINGS (
    role_name VARCHAR(128) NOT NULL,
    execution_user VARCHAR(128) NOT NULL,
    configured_by VARCHAR(128) NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
) PRIMARY KEY(role_name)
DISTRIBUTED BY HASH(role_name) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_TASK_GRAPH_RUNS (
  id             VARCHAR(64) NOT NULL,
  graph_id       VARCHAR(64) NOT NULL,
  trigger_type   VARCHAR(32) NOT NULL,
  state          VARCHAR(32) NOT NULL,
  overlap_policy VARCHAR(16) NOT NULL DEFAULT 'skip',
    wal_marks      TEXT,
    execution_user VARCHAR(128),
    execution_role VARCHAR(128),
    execution_session_id VARCHAR(128),
  started_at     DATETIME,
  heartbeat_at   DATETIME,
  finished_at    DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_TASK_RUNS (
  id                 VARCHAR(64) NOT NULL,
  graph_run_id       VARCHAR(64),
  task_id            VARCHAR(64),
  attempt            INT DEFAULT "1",
  state              VARCHAR(32) NOT NULL,
  delegated          BOOLEAN DEFAULT "true",
  starrocks_query_id VARCHAR(128),
  error_message      TEXT,
  output             TEXT,
  started_at         DATETIME,
  heartbeat_at       DATETIME,
  finished_at        DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

-- ═══════════════════════════════════════
-- ML Schema
-- ═══════════════════════════════════════

-- LLM Function Aliases: maps SQL function names (AI_COMPLETE, AI_SENTIMENT, etc.)
-- to provider+model configs. Backend reads this to register SQL UDFs.
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_MODEL_ALIASES (
  id              VARCHAR(64) NOT NULL,
  alias_name      VARCHAR(128) NOT NULL,
  function_type   VARCHAR(32) NOT NULL,
  provider_id     VARCHAR(64) NOT NULL,
  model_id        VARCHAR(64),
  system_prompt   TEXT,
  default_params  TEXT,
  is_default      BOOLEAN DEFAULT "true",
  is_active       BOOLEAN DEFAULT "true",
  created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
  created_by      VARCHAR(128)
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.ML_MODELS (
  model_id    VARCHAR(64) NOT NULL,
  model_type  VARCHAR(64) NOT NULL,
  model_name  VARCHAR(256) NOT NULL,
  target_column VARCHAR(128),
  feature_columns TEXT,
  hyperparameters TEXT,
  training_sql TEXT,
  database_name VARCHAR(128),
  schema_name   VARCHAR(128),
  created_at  DATETIME NOT NULL,
  created_by  VARCHAR(128),
  current_version INT DEFAULT "0",
  tenant_name VARCHAR(128) NOT NULL DEFAULT "default",
  updated_at  DATETIME NOT NULL
) PRIMARY KEY(model_id)
DISTRIBUTED BY HASH(model_id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.ML_MODEL_VERSIONS (
  model_id     VARCHAR(64) NOT NULL,
  version      INT NOT NULL,
  status       VARCHAR(32) NOT NULL,
  training_rows BIGINT,
  metrics      TEXT,
  artifact_uri VARCHAR(2048),
  artifact_sha256 VARCHAR(64),
  artifact_size BIGINT,
  task VARCHAR(64),
  framework VARCHAR(128),
  framework_version VARCHAR(64),
  algorithm VARCHAR(128),
  feature_schema TEXT,
  training_duration_ms BIGINT,
  reservation_token VARCHAR(64),
  ready_at DATETIME,
  failed_at DATETIME,
  failure_reason TEXT,
  model_binary TEXT,
  created_at   DATETIME NOT NULL,
  created_by   VARCHAR(128)
) PRIMARY KEY(model_id, version)
DISTRIBUTED BY HASH(model_id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.ML_MODEL_ALIASES (
  alias_name  VARCHAR(128) NOT NULL,
  owner_name  VARCHAR(128) NOT NULL,
  database_name VARCHAR(128) NOT NULL,
  model_id    VARCHAR(64) NOT NULL,
  version     INT NOT NULL,
  created_at  DATETIME NOT NULL,
  updated_at  DATETIME NOT NULL
) PRIMARY KEY(alias_name, owner_name, database_name)
DISTRIBUTED BY HASH(alias_name) BUCKETS 2
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.ML_EPHEMERAL_RUNS (
    run_id VARCHAR(64) NOT NULL,
    scope_key VARCHAR(2048) NOT NULL,
    fingerprint VARCHAR(64) NOT NULL,
    descriptor_json STRING NOT NULL,
    expires_epoch DOUBLE NOT NULL
) PRIMARY KEY(run_id)
DISTRIBUTED BY HASH(run_id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.ML_RUNS (
  run_id VARCHAR(64) NOT NULL,
  task VARCHAR(64) NOT NULL,
  mode VARCHAR(32) NOT NULL,
  status VARCHAR(32) NOT NULL,
  owner_name VARCHAR(128) NOT NULL,
  tenant_name VARCHAR(128) NOT NULL,
  database_name VARCHAR(128),
  model_id VARCHAR(64),
  model_version INT,
  artifact_uri VARCHAR(2048),
  fingerprint VARCHAR(64),
  telemetry TEXT,
  error_class VARCHAR(128),
  error_message TEXT,
  created_at DATETIME NOT NULL,
  expires_at DATETIME,
  updated_at DATETIME NOT NULL
) PRIMARY KEY(run_id)
DISTRIBUTED BY HASH(run_id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

-- ═══════════════════════════════════════
-- AUDIT Schema
-- ═══════════════════════════════════════

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.AUDIT_LOG (
  log_id        BIGINT NOT NULL AUTO_INCREMENT,
  query_id      VARCHAR(36),
  event_type    VARCHAR(64) NOT NULL,
  event_time    DATETIME NOT NULL,
  user_name     VARCHAR(128),
  ip_address    VARCHAR(45),
  object_type   VARCHAR(64),
  object_name   VARCHAR(512),
  action        VARCHAR(128),
  sql_text      TEXT,
  status        VARCHAR(32),
  error_message TEXT,
  duration_ms   BIGINT,
  rows_affected BIGINT,
  client_ip     VARCHAR(45),
  session_id    VARCHAR(64),
  rewritten_sql TEXT,
  file_id       VARCHAR(64),
  database_name VARCHAR(128),
  schema_name   VARCHAR(128),
  active_role   VARCHAR(128),
  security_context_version BIGINT,
  decision      VARCHAR(32),
  ranger_policy_ids VARCHAR(2048),
  nova_execution_id VARCHAR(64),
  engine_query_ids JSON,
  execution_purpose VARCHAR(16)
) DUPLICATE KEY(log_id, query_id, event_type, event_time)
PARTITION BY RANGE(event_time) (
  PARTITION p202601 VALUES LESS THAN ("2026-02-01"),
  PARTITION p202602 VALUES LESS THAN ("2026-03-01"),
  PARTITION p202603 VALUES LESS THAN ("2026-04-01"),
  PARTITION p202604 VALUES LESS THAN ("2026-05-01"),
  PARTITION p202605 VALUES LESS THAN ("2026-06-01"),
  PARTITION p202606 VALUES LESS THAN ("2026-07-01"),
  PARTITION p202607 VALUES LESS THAN ("2026-08-01"),
  PARTITION p202608 VALUES LESS THAN ("2026-09-01"),
  PARTITION p202609 VALUES LESS THAN ("2026-10-01"),
  PARTITION p202610 VALUES LESS THAN ("2026-11-01"),
  PARTITION p202611 VALUES LESS THAN ("2026-12-01"),
  PARTITION p202612 VALUES LESS THAN ("2027-01-01")
)
DISTRIBUTED BY HASH(log_id) BUCKETS 8
ORDER BY (event_time, log_id)
PROPERTIES(
  "replication_num"="1",
  "dynamic_partition.enable"="true",
  "dynamic_partition.time_unit"="MONTH",
  "dynamic_partition.end"="6",
  "dynamic_partition.prefix"="p",
  "dynamic_partition.buckets"="8"
);

-- ═══════════════════════════════════════
-- STAGE Schema
-- ═══════════════════════════════════════

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.STAGE_FILE_MANIFEST (
  file_id      BIGINT NOT NULL AUTO_INCREMENT,
  stage_id     VARCHAR(64) NOT NULL,
  file_path    VARCHAR(1024) NOT NULL,
  file_name    VARCHAR(256) NOT NULL,
  file_size    BIGINT,
  file_format  VARCHAR(32),
  uploaded_at  DATETIME NOT NULL,
  uploaded_by  VARCHAR(128),
  checksum     VARCHAR(128)
) DUPLICATE KEY(file_id, stage_id)
DISTRIBUTED BY HASH(stage_id) BUCKETS 4
PROPERTIES("replication_num"="1");

-- ═══════════════════════════════════════
-- LINEAGE Schema
-- ═══════════════════════════════════════

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.LINEAGE_LOAD_HISTORY (
  load_id      BIGINT NOT NULL AUTO_INCREMENT,
  target_table VARCHAR(512) NOT NULL,
  started_at   DATETIME NOT NULL,
  stage_id     VARCHAR(64),
  file_path    VARCHAR(1024),
  file_format  VARCHAR(32),
  rows_loaded  BIGINT,
  rows_rejected BIGINT,
  load_time_ms BIGINT,
  status       VARCHAR(32),
  error_message TEXT,
  completed_at DATETIME
) DUPLICATE KEY(load_id, target_table, started_at)
PARTITION BY RANGE(started_at) (
  PARTITION p202601 VALUES LESS THAN ("2026-02-01"),
  PARTITION p202602 VALUES LESS THAN ("2026-03-01"),
  PARTITION p202603 VALUES LESS THAN ("2026-04-01"),
  PARTITION p202604 VALUES LESS THAN ("2026-05-01"),
  PARTITION p202605 VALUES LESS THAN ("2026-06-01"),
  PARTITION p202606 VALUES LESS THAN ("2026-07-01"),
  PARTITION p202607 VALUES LESS THAN ("2026-08-01"),
  PARTITION p202608 VALUES LESS THAN ("2026-09-01"),
  PARTITION p202609 VALUES LESS THAN ("2026-10-01"),
  PARTITION p202610 VALUES LESS THAN ("2026-11-01"),
  PARTITION p202611 VALUES LESS THAN ("2026-12-01"),
  PARTITION p202612 VALUES LESS THAN ("2027-01-01")
)
DISTRIBUTED BY HASH(load_id) BUCKETS 4
PROPERTIES(
  "replication_num"="1",
  "dynamic_partition.enable"="true",
  "dynamic_partition.time_unit"="MONTH",
  "dynamic_partition.end"="6",
  "dynamic_partition.prefix"="p",
  "dynamic_partition.buckets"="4"
);

-- ═══════════════════════════════════════
-- QUALITY Schema
-- ═══════════════════════════════════════

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.QUALITY_TABLE_STATS (
  stat_id       BIGINT NOT NULL AUTO_INCREMENT,
  table_name    VARCHAR(512) NOT NULL,
  database_name VARCHAR(128),
  schema_name   VARCHAR(128),
  row_count     BIGINT,
  data_size_bytes BIGINT,
  index_size_bytes BIGINT,
  partition_count INT,
  collected_at  DATETIME NOT NULL
) DUPLICATE KEY(stat_id, table_name)
DISTRIBUTED BY HASH(stat_id) BUCKETS 4
PROPERTIES("replication_num"="1");

-- ═══════════════════════════════════════
-- USAGE Schema
-- ═══════════════════════════════════════

-- Model training handed to lakespace-worker; a job names the caller's session and
-- carries no credential (backend/app/modules/ml_engine/jobs.py).
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_ML_JOBS (
    id                       VARCHAR(64) NOT NULL,
    actor                    VARCHAR(128) NOT NULL,
    session_fingerprint      VARCHAR(64) NOT NULL,
    active_role              VARCHAR(128),
    security_context_version INT NOT NULL DEFAULT "1",
    tenant                   VARCHAR(128) NOT NULL DEFAULT "default",
    request_json             STRING NOT NULL,
    encrypted_sql            STRING NOT NULL,
    status                   VARCHAR(16) NOT NULL,
    cancel_requested         BOOLEAN NOT NULL DEFAULT "false",
    result_json              STRING,
    error_kind               VARCHAR(32),
    error_message            STRING,
    created_at               DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    started_at               DATETIME,
    heartbeat_at             DATETIME,
    finished_at              DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

-- Token usage of the AI_* SQL functions, summed per function and written in
-- batches by the internal LLM gateway (backend/app/modules/llm_functions/gateway.py).
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.USAGE_LLM_FUNCTIONS (
  usage_id          BIGINT NOT NULL AUTO_INCREMENT,
  recorded_at       DATETIME NOT NULL,
  function_name     VARCHAR(64) NOT NULL,
  alias_name        VARCHAR(128),
  model_name        VARCHAR(256),
  status            VARCHAR(32) NOT NULL,
  request_count     BIGINT NOT NULL,
  prompt_tokens     BIGINT,
  completion_tokens BIGINT,
  total_tokens      BIGINT,
  duration_ms       BIGINT
) DUPLICATE KEY(usage_id, recorded_at)
DISTRIBUTED BY HASH(usage_id) BUCKETS 1
PROPERTIES("replication_num"="1");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.USAGE_QUERY_STATS (
  stat_id         BIGINT NOT NULL AUTO_INCREMENT,
  user_name       VARCHAR(128),
  started_at      DATETIME NOT NULL,
  query_id        VARCHAR(128),
  database_name   VARCHAR(128),
  sql_text        TEXT,
  query_type      VARCHAR(32),
  execution_time_ms BIGINT,
  rows_scanned    BIGINT,
  rows_returned   BIGINT,
  memory_used_bytes BIGINT,
  cpu_time_ms     BIGINT,
  spill_bytes     BIGINT,
  completed_at    DATETIME
) DUPLICATE KEY(stat_id, user_name, started_at)
PARTITION BY RANGE(started_at) (
  PARTITION p202601 VALUES LESS THAN ("2026-02-01"),
  PARTITION p202602 VALUES LESS THAN ("2026-03-01"),
  PARTITION p202603 VALUES LESS THAN ("2026-04-01"),
  PARTITION p202604 VALUES LESS THAN ("2026-05-01"),
  PARTITION p202605 VALUES LESS THAN ("2026-06-01"),
  PARTITION p202606 VALUES LESS THAN ("2026-07-01"),
  PARTITION p202607 VALUES LESS THAN ("2026-08-01"),
  PARTITION p202608 VALUES LESS THAN ("2026-09-01"),
  PARTITION p202609 VALUES LESS THAN ("2026-10-01"),
  PARTITION p202610 VALUES LESS THAN ("2026-11-01"),
  PARTITION p202611 VALUES LESS THAN ("2026-12-01"),
  PARTITION p202612 VALUES LESS THAN ("2027-01-01")
)
DISTRIBUTED BY HASH(stat_id) BUCKETS 8
PROPERTIES(
  "replication_num"="1",
  "dynamic_partition.enable"="true",
  "dynamic_partition.time_unit"="MONTH",
  "dynamic_partition.end"="6",
  "dynamic_partition.prefix"="p",
  "dynamic_partition.buckets"="8"
);

SELECT 'LakeSpace init complete! All tables created.' AS status;

-- ═══════════════════════════════════════════════════════════════
-- NOVA_DEMO — E-Commerce Sample Database
-- ═══════════════════════════════════════════════════════════════

CREATE DATABASE IF NOT EXISTS NOVA_DEMO;

-- ── Sales: Customers ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS NOVA_DEMO.customers (
  customer_id   BIGINT        NOT NULL,
  first_name    VARCHAR(50)   NOT NULL,
  last_name     VARCHAR(50)   NOT NULL,
  email         VARCHAR(120)  NOT NULL,
  phone         VARCHAR(20),
  city          VARCHAR(80),
  country       VARCHAR(60)   DEFAULT 'Indonesia',
  created_at    DATETIME      NOT NULL
) PRIMARY KEY(customer_id)
DISTRIBUTED BY HASH(customer_id) BUCKETS 4
PROPERTIES("replication_num"="1");

INSERT INTO NOVA_DEMO.customers VALUES
(1, 'Dwicky', 'Putra', 'dwicky@example.com', '081234567890', 'Jakarta', 'Indonesia', '2025-01-15 10:00:00'),
(2, 'Kezia', 'Tan', 'kezia@example.com', '081298765432', 'Surabaya', 'Indonesia', '2025-02-20 14:30:00'),
(3, 'Budi', 'Santoso', 'budi@example.com', '085612345678', 'Bandung', 'Indonesia', '2025-03-10 09:15:00'),
(4, 'Sarah', 'Kim', 'sarah@example.com', '087812345678', 'Semarang', 'Indonesia', '2025-04-05 16:45:00'),
(5, 'Rizki', 'Pratama', 'rizki@example.com', '089912345678', 'Yogyakarta', 'Indonesia', '2025-05-12 11:20:00'),
(6, 'Maya', 'Wijaya', 'maya@example.com', '081112223344', 'Medan', 'Indonesia', '2025-06-18 08:00:00'),
(7, 'Andi', 'Kusuma', 'andi@example.com', '082212345678', 'Makassar', 'Indonesia', '2025-07-22 13:10:00'),
(8, 'Lisa', 'Chen', 'lisa@example.com', '083312345678', 'Bali', 'Indonesia', '2025-08-30 17:30:00'),
(9, 'Dimas', 'Rahardian', 'dimas@example.com', '084412345678', 'Malang', 'Indonesia', '2025-09-14 12:00:00'),
(10, 'Nina', 'Sari', 'nina@example.com', '085512345678', 'Palembang', 'Indonesia', '2025-10-25 15:45:00');

-- ── Sales: Orders ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS NOVA_DEMO.orders (
  order_id      BIGINT        NOT NULL,
  customer_id   BIGINT        NOT NULL,
  order_date    DATETIME      NOT NULL,
  status        VARCHAR(20)   NOT NULL DEFAULT 'pending',
  total_amount  DECIMAL(14,2) NOT NULL,
  payment_method VARCHAR(30),
  shipping_city VARCHAR(80)
) PRIMARY KEY(order_id)
DISTRIBUTED BY HASH(order_id) BUCKETS 4
PROPERTIES("replication_num"="1");

INSERT INTO NOVA_DEMO.orders VALUES
(1001, 1, '2025-06-01 10:30:00', 'completed', 23298000.00, 'DANA', 'Jakarta'),
(1002, 2, '2025-06-02 14:00:00', 'completed', 4299000.00, 'GoPay', 'Surabaya'),
(1003, 3, '2025-06-03 09:15:00', 'completed', 18999000.00, 'Bank Transfer', 'Bandung'),
(1004, 1, '2025-06-05 16:45:00', 'completed', 2899000.00, 'QRIS', 'Jakarta'),
(1005, 4, '2025-06-07 11:20:00', 'shipped', 24999000.00, 'Credit Card', 'Semarang'),
(1006, 5, '2025-06-10 08:00:00', 'completed', 6499000.00, 'DANA', 'Yogyakarta'),
(1007, 6, '2025-06-12 13:10:00', 'processing', 19999000.00, 'Bank Transfer', 'Medan'),
(1008, 2, '2025-06-15 17:30:00', 'completed', 1499000.00, 'GoPay', 'Surabaya'),
(1009, 7, '2025-06-18 12:00:00', 'shipped', 12999000.00, 'Credit Card', 'Makassar'),
(1010, 8, '2025-06-20 15:45:00', 'completed', 3999000.00, 'QRIS', 'Bali'),
(1011, 3, '2025-06-22 10:00:00', 'pending', 3299000.00, 'DANA', 'Bandung'),
(1012, 9, '2025-06-25 14:30:00', 'completed', 22499000.00, 'Bank Transfer', 'Malang'),
(1013, 10, '2025-06-28 09:00:00', 'shipped', 599000.00, 'GoPay', 'Palembang'),
(1014, 1, '2025-07-01 11:00:00', 'completed', 4299000.00, 'QRIS', 'Jakarta'),
(1015, 5, '2025-07-05 16:00:00', 'completed', 24999000.00, 'Credit Card', 'Yogyakarta');

-- ── Sales: Order Items ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS NOVA_DEMO.order_items (
  item_id       BIGINT        NOT NULL,
  order_id      BIGINT        NOT NULL,
  product_id    BIGINT        NOT NULL,
  quantity      INT           NOT NULL,
  unit_price    DECIMAL(12,2) NOT NULL,
  subtotal      DECIMAL(14,2) NOT NULL
) PRIMARY KEY(item_id)
DISTRIBUTED BY HASH(item_id) BUCKETS 4
PROPERTIES("replication_num"="1");

INSERT INTO NOVA_DEMO.order_items VALUES
(1, 1001, 1, 1, 18999000.00, 18999000.00),
(2, 1001, 4, 1, 4299000.00, 4299000.00),
(3, 1002, 4, 1, 4299000.00, 4299000.00),
(4, 1003, 1, 1, 18999000.00, 18999000.00),
(5, 1004, 5, 1, 2899000.00, 2899000.00),
(6, 1005, 2, 1, 24999000.00, 24999000.00),
(7, 1006, 6, 1, 6499000.00, 6499000.00),
(8, 1007, 3, 1, 19999000.00, 19999000.00),
(9, 1008, 7, 1, 1499000.00, 1499000.00),
(10, 1009, 8, 1, 12999000.00, 12999000.00),
(11, 1010, 10, 1, 3999000.00, 3999000.00),
(12, 1011, 9, 1, 3299000.00, 3299000.00),
(13, 1012, 11, 1, 22499000.00, 22499000.00),
(14, 1013, 12, 1, 599000.00, 599000.00),
(15, 1014, 4, 1, 4299000.00, 4299000.00),
(16, 1015, 2, 1, 24999000.00, 24999000.00);


-- ═══════════════════════════════════════════════════════════════
-- NOVA_CATALOG — Product Catalog & Inventory Database
-- ═══════════════════════════════════════════════════════════════

CREATE DATABASE IF NOT EXISTS NOVA_CATALOG;

-- ── Products ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS NOVA_CATALOG.products (
  product_id    BIGINT        NOT NULL,
  product_name  VARCHAR(200)  NOT NULL,
  category      VARCHAR(80)   NOT NULL,
  brand         VARCHAR(80),
  price         DECIMAL(12,2) NOT NULL,
  stock_qty     INT           NOT NULL,
  created_at    DATETIME      NOT NULL
) PRIMARY KEY(product_id)
DISTRIBUTED BY HASH(product_id) BUCKETS 4
PROPERTIES("replication_num"="1");

INSERT INTO NOVA_CATALOG.products VALUES
(1, 'Laptop ASUS ROG Strix G16', 'Electronics', 'ASUS', 18999000.00, 25, '2025-01-01 00:00:00'),
(2, 'iPhone 16 Pro Max 256GB', 'Electronics', 'Apple', 24999000.00, 50, '2025-01-01 00:00:00'),
(3, 'Samsung Galaxy S25 Ultra', 'Electronics', 'Samsung', 19999000.00, 40, '2025-01-01 00:00:00'),
(4, 'Sony WH-1000XM5 Headphones', 'Audio', 'Sony', 4299000.00, 100, '2025-01-15 00:00:00'),
(5, 'Mechanical Keyboard Keychron Q1', 'Accessories', 'Keychron', 2899000.00, 80, '2025-02-01 00:00:00'),
(6, 'LG UltraGear 27 4K Monitor', 'Electronics', 'LG', 6499000.00, 30, '2025-02-15 00:00:00'),
(7, 'Logitech MX Master 3S Mouse', 'Accessories', 'Logitech', 1499000.00, 120, '2025-03-01 00:00:00'),
(8, 'iPad Air M3 256GB', 'Electronics', 'Apple', 12999000.00, 35, '2025-03-15 00:00:00'),
(9, 'Samsung 990 PRO SSD 2TB', 'Storage', 'Samsung', 3299000.00, 60, '2025-04-01 00:00:00'),
(10, 'AirPods Pro 3', 'Audio', 'Apple', 3999000.00, 90, '2025-04-15 00:00:00'),
(11, 'Dell XPS 15 Laptop', 'Electronics', 'Dell', 22499000.00, 20, '2025-05-01 00:00:00'),
(12, 'Anker 65W USB-C Charger', 'Accessories', 'Anker', 599000.00, 200, '2025-05-15 00:00:00');

-- ── Categories ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS NOVA_CATALOG.categories (
  category_id   BIGINT        NOT NULL,
  category_name VARCHAR(80)   NOT NULL,
  parent_id     BIGINT,
  description   VARCHAR(255)
) PRIMARY KEY(category_id)
DISTRIBUTED BY HASH(category_id) BUCKETS 2
PROPERTIES("replication_num"="1");

INSERT INTO NOVA_CATALOG.categories VALUES
(1, 'Electronics', NULL, 'Gadgets and electronic devices'),
(2, 'Audio', NULL, 'Headphones, speakers, and audio equipment'),
(3, 'Accessories', NULL, 'Peripherals and add-on accessories'),
(4, 'Storage', NULL, 'SSDs, HDDs, and storage devices'),
(5, 'Laptops', 1, 'Notebook computers and laptops'),
(6, 'Smartphones', 1, 'Mobile phones and tablets'),
(7, 'Monitors', 1, 'Display monitors and screens');

-- ── Warehouses ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS NOVA_CATALOG.warehouses (
  warehouse_id  BIGINT        NOT NULL,
  warehouse_name VARCHAR(100) NOT NULL,
  city          VARCHAR(80)   NOT NULL,
  capacity      INT           NOT NULL,
  manager       VARCHAR(80)
) PRIMARY KEY(warehouse_id)
DISTRIBUTED BY HASH(warehouse_id) BUCKETS 2
PROPERTIES("replication_num"="1");

INSERT INTO NOVA_CATALOG.warehouses VALUES
(1, 'Jakarta Central Hub', 'Jakarta', 50000, 'Hendra Wijaya'),
(2, 'Surabaya East DC', 'Surabaya', 30000, 'Siti Rahayu'),
(3, 'Bandung West DC', 'Bandung', 20000, 'Agus Prabowo'),
(4, 'Medan North DC', 'Medan', 15000, 'Ratna Dewi');


-- ═══════════════════════════════════════════════════════════════
-- NOVA_ANALYTICS — Business Intelligence Sample Database
-- ═══════════════════════════════════════════════════════════════

CREATE DATABASE IF NOT EXISTS NOVA_ANALYTICS;

-- ── Marketing: Campaigns ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS NOVA_ANALYTICS.campaigns (
  campaign_id   BIGINT        NOT NULL,
  campaign_name VARCHAR(150)  NOT NULL,
  channel       VARCHAR(40)   NOT NULL,
  start_date    DATE          NOT NULL,
  end_date      DATE,
  budget        DECIMAL(14,2) NOT NULL,
  status        VARCHAR(20)   NOT NULL DEFAULT 'draft'
) PRIMARY KEY(campaign_id)
DISTRIBUTED BY HASH(campaign_id) BUCKETS 4
PROPERTIES("replication_num"="1");

INSERT INTO NOVA_ANALYTICS.campaigns VALUES
(1, 'Ramadan Sale 2025', 'Instagram', '2025-03-01', '2025-04-10', 50000000.00, 'completed'),
(2, 'Harbolnas 12.12', 'Google Ads', '2025-12-01', '2025-12-15', 75000000.00, 'completed'),
(3, 'Back to School', 'TikTok', '2025-06-15', '2025-07-31', 30000000.00, 'completed'),
(4, 'Tech Week Flash Sale', 'Email', '2025-08-01', '2025-08-07', 10000000.00, 'completed'),
(5, 'Year End Clearance', 'Meta Ads', '2025-12-20', '2026-01-05', 60000000.00, 'active'),
(6, 'New Year New Gadgets', 'Google Ads', '2026-01-01', '2026-01-31', 45000000.00, 'active'),
(7, 'Valentine Special', 'Instagram', '2026-02-01', '2026-02-14', 20000000.00, 'draft'),
(8, 'Brand Awareness Q1', 'YouTube', '2026-01-15', '2026-03-31', 80000000.00, 'active');

-- ── Marketing: Channel Performance ─────────────────────────────
CREATE TABLE IF NOT EXISTS NOVA_ANALYTICS.channel_performance (
  record_id     BIGINT        NOT NULL,
  channel       VARCHAR(40)   NOT NULL,
  report_date   DATE          NOT NULL,
  impressions   BIGINT        NOT NULL,
  clicks        BIGINT        NOT NULL,
  conversions   INT           NOT NULL,
  spend         DECIMAL(14,2) NOT NULL
) PRIMARY KEY(record_id)
DISTRIBUTED BY HASH(record_id) BUCKETS 4
PROPERTIES("replication_num"="1");

INSERT INTO NOVA_ANALYTICS.channel_performance VALUES
(1, 'Instagram', '2025-06-01', 1250000, 43750, 875, 5200000.00),
(2, 'Google Ads', '2025-06-01', 980000, 58800, 1176, 8500000.00),
(3, 'TikTok', '2025-06-01', 2100000, 63000, 945, 3800000.00),
(4, 'Email', '2025-06-01', 150000, 12000, 720, 800000.00),
(5, 'Meta Ads', '2025-06-01', 1800000, 54000, 1080, 6500000.00),
(6, 'YouTube', '2025-06-01', 750000, 22500, 450, 4200000.00),
(7, 'Instagram', '2025-07-01', 1400000, 49000, 980, 5800000.00),
(8, 'Google Ads', '2025-07-01', 1100000, 66000, 1320, 9200000.00),
(9, 'TikTok', '2025-07-01', 2500000, 75000, 1125, 4100000.00),
(10, 'Email', '2025-07-01', 180000, 14400, 864, 900000.00),
(11, 'Meta Ads', '2025-07-01', 2000000, 60000, 1200, 7000000.00),
(12, 'YouTube', '2025-07-01', 900000, 27000, 540, 4800000.00);

-- ── Finance: Invoices ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS NOVA_ANALYTICS.invoices (
  invoice_id    BIGINT        NOT NULL,
  customer_name VARCHAR(100)  NOT NULL,
  issue_date    DATE          NOT NULL,
  due_date      DATE          NOT NULL,
  amount        DECIMAL(14,2) NOT NULL,
  tax_amount    DECIMAL(12,2) NOT NULL,
  status        VARCHAR(20)   NOT NULL DEFAULT 'unpaid'
) PRIMARY KEY(invoice_id)
DISTRIBUTED BY HASH(invoice_id) BUCKETS 4
PROPERTIES("replication_num"="1");

INSERT INTO NOVA_ANALYTICS.invoices VALUES
(1, 'PT Teknologi Nusantara', '2025-06-01', '2025-06-30', 125000000.00, 13750000.00, 'paid'),
(2, 'CV Maju Bersama', '2025-06-05', '2025-07-05', 45000000.00, 4950000.00, 'paid'),
(3, 'PT Digital Kreatif', '2025-06-10', '2025-07-10', 78500000.00, 8635000.00, 'paid'),
(4, 'UD Sumber Rejeki', '2025-06-15', '2025-07-15', 32000000.00, 3520000.00, 'overdue'),
(5, 'PT Global Solusi', '2025-07-01', '2025-07-31', 95000000.00, 10450000.00, 'paid'),
(6, 'CV Karya Mandiri', '2025-07-10', '2025-08-10', 28000000.00, 3080000.00, 'paid'),
(7, 'PT Inovasi Data', '2025-07-20', '2025-08-20', 150000000.00, 16500000.00, 'unpaid'),
(8, 'PT Awan Teknologi', '2025-08-01', '2025-08-31', 67000000.00, 7370000.00, 'paid'),
(9, 'CV Bintang Timur', '2025-08-15', '2025-09-15', 41000000.00, 4510000.00, 'unpaid'),
(10, 'PT Sentosa Abadi', '2025-09-01', '2025-09-30', 88000000.00, 9680000.00, 'paid');

-- ── Finance: Monthly Revenue ───────────────────────────────────
CREATE TABLE IF NOT EXISTS NOVA_ANALYTICS.monthly_revenue (
  record_id     BIGINT        NOT NULL,
  report_month  DATE          NOT NULL,
  gross_revenue DECIMAL(16,2) NOT NULL,
  refunds       DECIMAL(14,2) NOT NULL,
  net_revenue   DECIMAL(16,2) NOT NULL,
  order_count   INT           NOT NULL,
  avg_order_value DECIMAL(12,2) NOT NULL
) PRIMARY KEY(record_id)
DISTRIBUTED BY HASH(record_id) BUCKETS 2
PROPERTIES("replication_num"="1");

INSERT INTO NOVA_ANALYTICS.monthly_revenue VALUES
(1, '2025-06-01', 175000000.00, 3500000.00, 171500000.00, 2450, 71428571.00),
(2, '2025-07-01', 192000000.00, 4800000.00, 187200000.00, 2680, 71641791.00),
(3, '2025-08-01', 210000000.00, 5200000.00, 204800000.00, 2900, 72413793.00),
(4, '2025-09-01', 185000000.00, 3700000.00, 181300000.00, 2550, 72549020.00),
(5, '2025-10-01', 225000000.00, 6000000.00, 219000000.00, 3100, 72580645.00),
(6, '2025-11-01', 310000000.00, 9300000.00, 300700000.00, 4200, 73809524.00),
(7, '2025-12-01', 480000000.00, 14400000.00, 465600000.00, 6500, 73846154.00);

SELECT 'NOVA_DEMO + NOVA_CATALOG + NOVA_ANALYTICS sample data loaded!' AS status;

-- LakeSpace Intelligence Engine: immutable revisions and governed lifecycle
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_CONTEXT_NODES (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_CONTEXT_EDGES (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_INTELLIGENCE_MONITORS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_INTELLIGENCE_OBSERVATIONS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_INTELLIGENCE_NEWS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_INTELLIGENCE_INVESTIGATIONS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_INTELLIGENCE_DECISIONS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_DECISION_EVENTS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_DECISION_OUTCOMES (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_AGENT_MEMORIES (
    memory_id VARCHAR(64) NOT NULL,
    user_name VARCHAR(128) NOT NULL,
    agent_id VARCHAR(64) NOT NULL,
    role_name VARCHAR(128) NOT NULL,
    fact_key VARCHAR(160) NOT NULL,
    fact TEXT NOT NULL,
    source_quote VARCHAR(512) NOT NULL,
    source_thread_id VARCHAR(64) NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL
) PRIMARY KEY(memory_id)
DISTRIBUTED BY HASH(memory_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_AGENT_MEMORY_REVISIONS (
    memory_id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    user_name VARCHAR(128) NOT NULL,
    agent_id VARCHAR(64) NOT NULL,
    role_name VARCHAR(128) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(memory_id, revision, operation_id)
DISTRIBUTED BY HASH(memory_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_AGENT_MEMORY_EVIDENCE (
    memory_id VARCHAR(64) NOT NULL,
    evidence_id VARCHAR(32) NOT NULL,
    user_name VARCHAR(128) NOT NULL,
    agent_id VARCHAR(64) NOT NULL,
    role_name VARCHAR(128) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(memory_id, evidence_id)
DISTRIBUTED BY HASH(memory_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_AGENT_RULE_PROPOSALS (
    proposal_id VARCHAR(64) NOT NULL,
    owner_name VARCHAR(128) NOT NULL,
    agent_id VARCHAR(64) NOT NULL,
    role_name VARCHAR(128) NOT NULL,
    memory_id VARCHAR(64) NOT NULL,
    semantic_model_id VARCHAR(64) NOT NULL,
    metric_name VARCHAR(160) NOT NULL,
    prior_expression TEXT NOT NULL,
    proposed_expression TEXT NOT NULL,
    prior_fingerprint VARCHAR(128) NOT NULL,
    proposed_fingerprint VARCHAR(128) NOT NULL,
    status VARCHAR(32) NOT NULL,
    previewed_at DATETIME NULL,
    reviewed_by VARCHAR(128) NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL
    ,proposal_kind VARCHAR(32) DEFAULT 'metric'
    ,details JSON
) PRIMARY KEY(proposal_id)
DISTRIBUTED BY HASH(proposal_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_SEMANTIC_MODEL_VERSIONS (
    version_id VARCHAR(64) NOT NULL,
    semantic_model_id VARCHAR(64) NOT NULL,
    owner_name VARCHAR(128) NOT NULL,
    proposal_id VARCHAR(64) NOT NULL,
    model_fingerprint VARCHAR(128) NOT NULL,
    definition JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(version_id)
DISTRIBUTED BY HASH(version_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_BUSINESS_POLICIES (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    definition JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

INSERT INTO NOVA_SYSTEM.CONFIG_AGENT_MEMORY_REVISIONS
(memory_id,revision,operation_id,user_name,agent_id,role_name,payload,created_at)
SELECT m.memory_id,1,'legacy-private-statement-v1',m.user_name,m.agent_id,m.role_name,
       JSON_OBJECT('memory_id',m.memory_id,'revision',1,'fact',m.fact,
                   'state','HYPOTHESIS','visibility','PRIVATE','authority','user_statement'),
       m.created_at
FROM NOVA_SYSTEM.CONFIG_AGENT_MEMORIES m
LEFT JOIN NOVA_SYSTEM.CONFIG_AGENT_MEMORY_REVISIONS r ON m.memory_id=r.memory_id
WHERE r.memory_id IS NULL;
-- End LakeSpace Intelligence Engine schema

-- LakeSpace News: shared editions over Semantic Views and their access-proven stories
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_INTELLIGENCE_EDITIONS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_INTELLIGENCE_STORIES (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_INTELLIGENCE_STORY_FEEDBACK (
    user_name VARCHAR(128) NOT NULL,
    story_id VARCHAR(64) NOT NULL,
    reaction VARCHAR(8) NOT NULL,
    features JSON NOT NULL,
    updated_at DATETIME NOT NULL
) PRIMARY KEY(user_name, story_id)
DISTRIBUTED BY HASH(user_name) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");
-- End LakeSpace News schema

-- Supernova Business Ontology: append-only revisions of shared business meaning
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_ONTOLOGY_DOMAINS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_ONTOLOGY_CONCEPTS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_ONTOLOGY_RELATIONS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_ONTOLOGY_REPRESENTATIONS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_ONTOLOGY_PROPOSALS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_ONTOLOGY_RELEASES (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_ONTOLOGY_ALIASES (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

-- End Supernova Business Ontology schema

-- Supernova derived ontology layer: what the compiler proves from published Semantic Views
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_ONTOLOGY_DERIVED (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_ONTOLOGY_COMPILATIONS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");
-- End Supernova derived ontology layer

-- Supernova ontology evaluation: gold cases, runs and per-case results
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_ONTOLOGY_EVAL_CASES (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_ONTOLOGY_EVAL_RUNS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_ONTOLOGY_EVAL_RESULTS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");
-- End Supernova ontology evaluation

-- Business Event Hub: shared signals and incidents over News sources
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_INTELLIGENCE_SIGNALS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_INTELLIGENCE_INCIDENTS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_INTELLIGENCE_INVESTIGATION_UPDATES (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

-- End Business Event Hub schema

-- ============================================================================
-- LakeSpace Built-in AI/ML UDFs
-- ============================================================================
-- These SQL UDFs are registered as "built-in" functions that behave like
-- native StarRocks functions. They wrap the built-in ai_query() function
-- for LLM inference, and provide placeholder ML_PREDICT for classical ML.
--
-- On backend startup, the llm_functions module will DROP and re-register
-- these UDFs with actual provider config (if aliases are configured).
-- Without aliases, they return a helpful error message.
--
-- DROP protection: These UDFs should NOT be dropped manually.
-- The backend auto-registers them on every startup.
-- ============================================================================

-- AI_COMPLETE: General LLM completion
DROP GLOBAL FUNCTION IF EXISTS AI_COMPLETE(STRING);
CREATE GLOBAL FUNCTION AI_COMPLETE(prompt STRING)
RETURNS CONCAT('ERROR: AI_COMPLETE not configured. Set up an alias in AI Providers > Functions tab. Input was: prompt=', prompt);

-- AI_SENTIMENT: Sentiment analysis
DROP GLOBAL FUNCTION IF EXISTS AI_SENTIMENT(STRING);
CREATE GLOBAL FUNCTION AI_SENTIMENT(txt STRING)
RETURNS CONCAT('ERROR: AI_SENTIMENT not configured. Set up an alias in AI Providers > Functions tab. Input was: txt=', txt);

-- AI_CLASSIFY: Zero-shot classification
DROP GLOBAL FUNCTION IF EXISTS AI_CLASSIFY(STRING, STRING);
CREATE GLOBAL FUNCTION AI_CLASSIFY(txt STRING, categories STRING)
RETURNS CONCAT('ERROR: AI_CLASSIFY not configured. Set up an alias in AI Providers > Functions tab. Input was: txt=', txt, ', categories=', categories);

-- AI_SUMMARIZE: Text summarization
DROP GLOBAL FUNCTION IF EXISTS AI_SUMMARIZE(STRING);
CREATE GLOBAL FUNCTION AI_SUMMARIZE(txt STRING)
RETURNS CONCAT('ERROR: AI_SUMMARIZE not configured. Set up an alias in AI Providers > Functions tab. Input was: txt=', txt);

-- AI_EXTRACT: Entity extraction
DROP GLOBAL FUNCTION IF EXISTS AI_EXTRACT(STRING, STRING);
CREATE GLOBAL FUNCTION AI_EXTRACT(txt STRING, json_schema STRING)
RETURNS CONCAT('ERROR: AI_EXTRACT not configured. Set up an alias in AI Providers > Functions tab. Input was: txt=', txt, ', json_schema=', json_schema);

-- AI_TRANSLATE: Text translation
DROP GLOBAL FUNCTION IF EXISTS AI_TRANSLATE(STRING, STRING);
CREATE GLOBAL FUNCTION AI_TRANSLATE(txt STRING, target_lang STRING)
RETURNS CONCAT('ERROR: AI_TRANSLATE not configured. Set up an alias in AI Providers > Functions tab. Input was: txt=', txt, ', target_lang=', target_lang);

-- AI_FILTER: Semantic boolean filter
DROP GLOBAL FUNCTION IF EXISTS AI_FILTER(STRING, STRING);
CREATE GLOBAL FUNCTION AI_FILTER(txt STRING, criteria STRING)
RETURNS CONCAT('ERROR: AI_FILTER not configured. Set up an alias in AI Providers > Functions tab. Input was: txt=', txt, ', criteria=', criteria);

-- ML_PREDICT: Classical ML prediction (calls backend API)
DROP GLOBAL FUNCTION IF EXISTS ML_PREDICT(STRING, STRING);
CREATE GLOBAL FUNCTION ML_PREDICT(model_alias STRING, features_json STRING)
RETURNS CONCAT('Use POST /api/v1/ml/predict with {"model_alias":"', model_alias, '","features":', features_json, '} to get prediction');

/* Native object grants are intentionally disabled in strict Ranger mode.
   Ranger policies are the sole authority for global-function usage.
GRANT USAGE ON GLOBAL FUNCTION AI_COMPLETE(STRING) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_COMPLETE(STRING) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_COMPLETE(STRING) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_COMPLETE(STRING) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_COMPLETE(STRING) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_COMPLETE(VARCHAR) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_COMPLETE(VARCHAR) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_COMPLETE(VARCHAR) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_COMPLETE(VARCHAR) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_COMPLETE(VARCHAR) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_COMPLETE(VARCHAR(65533)) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_COMPLETE(VARCHAR(65533)) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_COMPLETE(VARCHAR(65533)) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_COMPLETE(VARCHAR(65533)) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_COMPLETE(VARCHAR(65533)) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_SENTIMENT(STRING) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_SENTIMENT(STRING) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SENTIMENT(STRING) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SENTIMENT(STRING) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SENTIMENT(STRING) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_SENTIMENT(VARCHAR) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_SENTIMENT(VARCHAR) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SENTIMENT(VARCHAR) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SENTIMENT(VARCHAR) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SENTIMENT(VARCHAR) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_SENTIMENT(VARCHAR(65533)) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_SENTIMENT(VARCHAR(65533)) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SENTIMENT(VARCHAR(65533)) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SENTIMENT(VARCHAR(65533)) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SENTIMENT(VARCHAR(65533)) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_SUMMARIZE(STRING) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_SUMMARIZE(STRING) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SUMMARIZE(STRING) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SUMMARIZE(STRING) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SUMMARIZE(STRING) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_SUMMARIZE(VARCHAR) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_SUMMARIZE(VARCHAR) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SUMMARIZE(VARCHAR) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SUMMARIZE(VARCHAR) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SUMMARIZE(VARCHAR) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_SUMMARIZE(VARCHAR(65533)) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_SUMMARIZE(VARCHAR(65533)) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SUMMARIZE(VARCHAR(65533)) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SUMMARIZE(VARCHAR(65533)) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_SUMMARIZE(VARCHAR(65533)) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_CLASSIFY(STRING, STRING) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_CLASSIFY(STRING, STRING) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_CLASSIFY(STRING, STRING) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_CLASSIFY(STRING, STRING) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_CLASSIFY(STRING, STRING) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_CLASSIFY(VARCHAR, VARCHAR) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_CLASSIFY(VARCHAR, VARCHAR) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_CLASSIFY(VARCHAR, VARCHAR) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_CLASSIFY(VARCHAR, VARCHAR) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_CLASSIFY(VARCHAR, VARCHAR) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_CLASSIFY(VARCHAR(65533), VARCHAR(65533)) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_CLASSIFY(VARCHAR(65533), VARCHAR(65533)) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_CLASSIFY(VARCHAR(65533), VARCHAR(65533)) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_CLASSIFY(VARCHAR(65533), VARCHAR(65533)) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_CLASSIFY(VARCHAR(65533), VARCHAR(65533)) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_EXTRACT(STRING, STRING) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_EXTRACT(STRING, STRING) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_EXTRACT(STRING, STRING) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_EXTRACT(STRING, STRING) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_EXTRACT(STRING, STRING) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_EXTRACT(VARCHAR, VARCHAR) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_EXTRACT(VARCHAR, VARCHAR) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_EXTRACT(VARCHAR, VARCHAR) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_EXTRACT(VARCHAR, VARCHAR) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_EXTRACT(VARCHAR, VARCHAR) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_EXTRACT(VARCHAR(65533), VARCHAR(65533)) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_EXTRACT(VARCHAR(65533), VARCHAR(65533)) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_EXTRACT(VARCHAR(65533), VARCHAR(65533)) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_EXTRACT(VARCHAR(65533), VARCHAR(65533)) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_EXTRACT(VARCHAR(65533), VARCHAR(65533)) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_TRANSLATE(STRING, STRING) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_TRANSLATE(STRING, STRING) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_TRANSLATE(STRING, STRING) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_TRANSLATE(STRING, STRING) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_TRANSLATE(STRING, STRING) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_TRANSLATE(VARCHAR, VARCHAR) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_TRANSLATE(VARCHAR, VARCHAR) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_TRANSLATE(VARCHAR, VARCHAR) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_TRANSLATE(VARCHAR, VARCHAR) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_TRANSLATE(VARCHAR, VARCHAR) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_TRANSLATE(VARCHAR(65533), VARCHAR(65533)) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_TRANSLATE(VARCHAR(65533), VARCHAR(65533)) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_TRANSLATE(VARCHAR(65533), VARCHAR(65533)) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_TRANSLATE(VARCHAR(65533), VARCHAR(65533)) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_TRANSLATE(VARCHAR(65533), VARCHAR(65533)) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_FILTER(STRING, STRING) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_FILTER(STRING, STRING) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_FILTER(STRING, STRING) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_FILTER(STRING, STRING) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_FILTER(STRING, STRING) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_FILTER(VARCHAR, VARCHAR) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_FILTER(VARCHAR, VARCHAR) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_FILTER(VARCHAR, VARCHAR) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_FILTER(VARCHAR, VARCHAR) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_FILTER(VARCHAR, VARCHAR) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION AI_FILTER(VARCHAR(65533), VARCHAR(65533)) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION AI_FILTER(VARCHAR(65533), VARCHAR(65533)) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_FILTER(VARCHAR(65533), VARCHAR(65533)) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_FILTER(VARCHAR(65533), VARCHAR(65533)) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION AI_FILTER(VARCHAR(65533), VARCHAR(65533)) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION ML_PREDICT(STRING, STRING) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION ML_PREDICT(STRING, STRING) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION ML_PREDICT(STRING, STRING) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION ML_PREDICT(STRING, STRING) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION ML_PREDICT(STRING, STRING) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION ML_PREDICT(VARCHAR, VARCHAR) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION ML_PREDICT(VARCHAR, VARCHAR) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION ML_PREDICT(VARCHAR, VARCHAR) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION ML_PREDICT(VARCHAR, VARCHAR) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION ML_PREDICT(VARCHAR, VARCHAR) TO ROLE ACCOUNTADMIN;
GRANT USAGE ON GLOBAL FUNCTION ML_PREDICT(VARCHAR(65533), VARCHAR(65533)) TO ROLE root;
GRANT USAGE ON GLOBAL FUNCTION ML_PREDICT(VARCHAR(65533), VARCHAR(65533)) TO ROLE db_admin;
GRANT USAGE ON GLOBAL FUNCTION ML_PREDICT(VARCHAR(65533), VARCHAR(65533)) TO ROLE cluster_admin;
GRANT USAGE ON GLOBAL FUNCTION ML_PREDICT(VARCHAR(65533), VARCHAR(65533)) TO ROLE user_admin;
GRANT USAGE ON GLOBAL FUNCTION ML_PREDICT(VARCHAR(65533), VARCHAR(65533)) TO ROLE ACCOUNTADMIN;
*/

SELECT 'LakeSpace built-in AI/ML UDFs registered; access is managed by Ranger.' AS status;

-- ── Ranger acceptance fixture (local development only) ─────────────
-- These roles have no native object grants. They exist only as session markers;
-- Ranger policies bootstrapped by docker/ranger/bootstrap.py authorize data.
CREATE ROLE IF NOT EXISTS marketing;
CREATE ROLE IF NOT EXISTS finance;
CREATE ROLE IF NOT EXISTS regional_manager;

CREATE USER IF NOT EXISTS 'alice' IDENTIFIED BY 'NovaAlice2026!';
CREATE USER IF NOT EXISTS 'bob' IDENTIFIED BY 'NovaBob2026!';
GRANT marketing TO USER 'alice'@'%';
GRANT finance TO USER 'alice'@'%';
GRANT regional_manager TO USER 'alice'@'%';
GRANT marketing TO USER 'bob'@'%';
SET DEFAULT ROLE marketing TO 'alice'@'%';
SET DEFAULT ROLE marketing TO 'bob'@'%';

CREATE DATABASE IF NOT EXISTS analytics;
CREATE TABLE IF NOT EXISTS analytics.sales (
  id BIGINT NOT NULL,
  city VARCHAR(64) NOT NULL,
  amount DECIMAL(18, 2) NOT NULL
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS analytics.customers (
  id BIGINT NOT NULL,
  city VARCHAR(64) NOT NULL,
  phone VARCHAR(64) NOT NULL
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

INSERT INTO analytics.sales VALUES
  (1, 'Jakarta', 100),
  (2, 'Bandung', 200),
  (3, 'Jakarta', 300),
  (4, 'Bandung', 400);
INSERT INTO analytics.customers VALUES
  (1, 'Jakarta', '+62-811-0001'),
  (2, 'Bandung', '+62-811-0002');

SELECT 'LakeSpace Ranger acceptance fixture created!' AS status;

-- Query Autopilot
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.QUERY_AUTOPILOT_FAMILIES (
    id VARCHAR(128) NOT NULL,
    family_id VARCHAR(64) NOT NULL,
    cohort_id VARCHAR(64) NOT NULL,
    version BIGINT NOT NULL,
    state VARCHAR(32) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    expires_at DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.QUERY_AUTOPILOT_OBSERVATIONS (
    id VARCHAR(128) NOT NULL,
    family_id VARCHAR(64) NOT NULL,
    cohort_id VARCHAR(64) NOT NULL,
    version BIGINT NOT NULL,
    state VARCHAR(32) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    expires_at DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.QUERY_AUTOPILOT_ROLLUPS (
    id VARCHAR(128) NOT NULL,
    family_id VARCHAR(64) NOT NULL,
    cohort_id VARCHAR(64) NOT NULL,
    version BIGINT NOT NULL,
    state VARCHAR(32) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    expires_at DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.QUERY_AUTOPILOT_BASELINES (
    id VARCHAR(128) NOT NULL,
    family_id VARCHAR(64) NOT NULL,
    cohort_id VARCHAR(64) NOT NULL,
    version BIGINT NOT NULL,
    state VARCHAR(32) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    expires_at DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.QUERY_AUTOPILOT_EVIDENCE (
    id VARCHAR(128) NOT NULL,
    family_id VARCHAR(64) NOT NULL,
    cohort_id VARCHAR(64) NOT NULL,
    version BIGINT NOT NULL,
    state VARCHAR(32) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    expires_at DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.QUERY_AUTOPILOT_INCIDENTS (
    id VARCHAR(128) NOT NULL,
    family_id VARCHAR(64) NOT NULL,
    cohort_id VARCHAR(64) NOT NULL,
    version BIGINT NOT NULL,
    state VARCHAR(32) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    expires_at DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.QUERY_AUTOPILOT_OPPORTUNITIES (
    id VARCHAR(128) NOT NULL,
    family_id VARCHAR(64) NOT NULL,
    cohort_id VARCHAR(64) NOT NULL,
    version BIGINT NOT NULL,
    state VARCHAR(32) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    expires_at DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.QUERY_AUTOPILOT_EXPERIMENTS (
    id VARCHAR(128) NOT NULL,
    family_id VARCHAR(64) NOT NULL,
    cohort_id VARCHAR(64) NOT NULL,
    version BIGINT NOT NULL,
    state VARCHAR(32) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    expires_at DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.QUERY_AUTOPILOT_ACTIONS (
    id VARCHAR(128) NOT NULL,
    family_id VARCHAR(64) NOT NULL,
    cohort_id VARCHAR(64) NOT NULL,
    version BIGINT NOT NULL,
    state VARCHAR(32) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    expires_at DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.QUERY_AUTOPILOT_OUTCOMES (
    id VARCHAR(128) NOT NULL,
    family_id VARCHAR(64) NOT NULL,
    cohort_id VARCHAR(64) NOT NULL,
    version BIGINT NOT NULL,
    state VARCHAR(32) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    expires_at DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.QUERY_AUTOPILOT_POLICIES (
    id VARCHAR(128) NOT NULL,
    family_id VARCHAR(64) NOT NULL,
    cohort_id VARCHAR(64) NOT NULL,
    version BIGINT NOT NULL,
    state VARCHAR(32) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    expires_at DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.QUERY_AUTOPILOT_ENROLLMENTS (
    id VARCHAR(128) NOT NULL,
    family_id VARCHAR(64) NOT NULL,
    cohort_id VARCHAR(64) NOT NULL,
    version BIGINT NOT NULL,
    state VARCHAR(32) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    expires_at DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.QUERY_AUTOPILOT_JOBS (
    id VARCHAR(128) NOT NULL,
    family_id VARCHAR(64) NOT NULL,
    cohort_id VARCHAR(64) NOT NULL,
    version BIGINT NOT NULL,
    state VARCHAR(32) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    expires_at DATETIME
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

-- Governed Studio business workflow
-- Governed Studio metadata. Runtime initializers also apply additive column upgrades.

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_AGENT_RELEASE_MANIFESTS (
    manifest_id VARCHAR(64) NOT NULL,
    agent_id VARCHAR(64) NOT NULL,
    owner_name VARCHAR(128) NOT NULL,
    version_id VARCHAR(64) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(manifest_id)
DISTRIBUTED BY HASH(manifest_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_AGENT_QUALITY_CASES (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    agent_id VARCHAR(64) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_AGENT_QUALITY_RUNS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    agent_id VARCHAR(64) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_AGENT_QUALITY_MONITORING (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    agent_id VARCHAR(64) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_AGENT_IMPROVEMENT_PROPOSALS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    agent_id VARCHAR(64) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_AGENT_HARNESS_LESSONS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    agent_id VARCHAR(64) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_STUDIO_MISSIONS (
    mission_id VARCHAR(64) NOT NULL,
    owner_name VARCHAR(128) NOT NULL,
    thread_id VARCHAR(64) NOT NULL,
    role_name VARCHAR(128) NOT NULL,
    session_id VARCHAR(128) NOT NULL,
    security_version INT NOT NULL,
    revision BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL
) PRIMARY KEY(mission_id)
DISTRIBUTED BY HASH(mission_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_STUDIO_DELIVERABLES (
    deliverable_id VARCHAR(64) NOT NULL,
    mission_id VARCHAR(64) NOT NULL,
    owner_name VARCHAR(128) NOT NULL,
    role_name VARCHAR(128) NOT NULL,
    session_id VARCHAR(128) NOT NULL,
    security_version INT NOT NULL,
    request_digest VARCHAR(64) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(deliverable_id)
DISTRIBUTED BY HASH(deliverable_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_STUDIO_RESOURCES (
    resource_id VARCHAR(64) NOT NULL,
    owner_name VARCHAR(128) NOT NULL,
    role_name VARCHAR(128) NOT NULL,
    session_id VARCHAR(128) NOT NULL,
    security_version INT NOT NULL,
    thread_id VARCHAR(64) NOT NULL,
    root_run_id VARCHAR(64) NOT NULL,
    message_id VARCHAR(64) NOT NULL,
    attachment_index INT NOT NULL,
    payload JSON NOT NULL
) PRIMARY KEY(resource_id)
DISTRIBUTED BY HASH(resource_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_STUDIO_RESOURCE_GRANTS (
    resource_id VARCHAR(64) NOT NULL,
    participant_id VARCHAR(64) NOT NULL,
    owner_name VARCHAR(128) NOT NULL,
    role_name VARCHAR(128) NOT NULL,
    session_id VARCHAR(128) NOT NULL,
    security_version INT NOT NULL,
    thread_id VARCHAR(64) NOT NULL,
    root_run_id VARCHAR(64) NOT NULL,
    grantor_participant_id VARCHAR(64) NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(resource_id,participant_id)
DISTRIBUTED BY HASH(resource_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_INTELLIGENCE_ACTIONS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_INTELLIGENCE_ACTION_EVENTS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_INTELLIGENCE_COMPARISONS (
    id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    operation_id VARCHAR(32) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(id, revision, operation_id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_AGENTS (
    agent_id                   VARCHAR(64) NOT NULL,
    owner_name                 VARCHAR(128) NOT NULL,
    database_name              VARCHAR(128),
    schema_name                VARCHAR(128),
    name                       VARCHAR(128) NOT NULL,
    description                TEXT,
    avatar                     VARCHAR(256),
    color                      VARCHAR(32),
    model_provider_id          VARCHAR(64),
    model_name                 VARCHAR(128),
    instructions_response      TEXT,
    instructions_orchestration TEXT,
    response_style             VARCHAR(64),
    sample_questions           JSON,
    budget_seconds             INT,
    budget_tokens              INT,
    tool_not_accessible        VARCHAR(16),
    default_tools              JSON,
    default_skills             JSON,
    discoverable_skills        JSON,
    compiled_instructions      JSON,
    harness_mode               VARCHAR(16),
    policy                     VARCHAR(32),
    semantic_model_id          VARCHAR(64),
    semantic_model_ids         JSON,
    semantic_view_ids          JSON,
    visibility                 VARCHAR(16),
    created_at                 DATETIME NOT NULL,
    updated_at                 DATETIME NOT NULL,
    resource_bindings          JSON,
    config_revision            VARCHAR(64),
    budget_profile             VARCHAR(16),
    release_manifest_id        VARCHAR(64),
    harness_policy             JSON
) PRIMARY KEY(agent_id)
DISTRIBUTED BY HASH(agent_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.AUDIT_SEMANTIC_QUERY_USAGE (
    usage_id VARCHAR(64) NOT NULL,
    owner_name VARCHAR(128) NOT NULL,
    semantic_model_id VARCHAR(64) NOT NULL,
    model_fingerprint VARCHAR(64) NOT NULL,
    metric_names JSON,
    dimension_names JSON,
    filter_shape JSON,
    time_grain VARCHAR(32),
    execution_latency_ms BIGINT,
    scan_bytes BIGINT,
    succeeded BOOLEAN NOT NULL,
    created_at DATETIME NOT NULL,
    active_role VARCHAR(128),
    security_context_version BIGINT,
    semantic_version BIGINT
) PRIMARY KEY(usage_id)
DISTRIBUTED BY HASH(usage_id) BUCKETS 4
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_AGENT_RUNS (
    run_id VARCHAR(64) NOT NULL,
    owner_name VARCHAR(128) NOT NULL,
    agent_id VARCHAR(64) NOT NULL,
    thread_id VARCHAR(64) NOT NULL,
    role_name VARCHAR(128) NOT NULL,
    status VARCHAR(32) NOT NULL,
    last_sequence BIGINT NOT NULL,
    started_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    session_id VARCHAR(64),
    security_version INT
) PRIMARY KEY(run_id)
DISTRIBUTED BY HASH(run_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_AGENT_RUN_EVENTS (
    run_id VARCHAR(64) NOT NULL,
    sequence BIGINT NOT NULL,
    frame TEXT NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(run_id, sequence)
DISTRIBUTED BY HASH(run_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

-- Streams namespace: immutable generations and durable arbitration.
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.AUDIT_STREAM_CLAIMS (
    claim_key VARCHAR(64) NOT NULL,
    resource_id VARCHAR(64) NOT NULL,
    epoch BIGINT NOT NULL,
    generation BIGINT NOT NULL,
    attempt_id VARCHAR(64) NOT NULL,
    operation_digest VARCHAR(64) NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(claim_key)
DISTRIBUTED BY HASH(claim_key) BUCKETS 1
PROPERTIES ('replication_num'='1');

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_STREAMS (
    catalog_name VARCHAR(128) NOT NULL,
    database_name VARCHAR(128) NOT NULL,
    schema_name VARCHAR(128) NOT NULL,
    name VARCHAR(128) NOT NULL,
    generation BIGINT NOT NULL,
    stream_id VARCHAR(64) NOT NULL,
    source_database VARCHAR(128) NOT NULL,
    source_name VARCHAR(128) NOT NULL,
    source_id VARCHAR(64) NOT NULL,
    owner_role VARCHAR(128) NOT NULL,
    cursor_epoch BIGINT NOT NULL,
    cursor_sequence BIGINT NOT NULL,
    status VARCHAR(32) NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(catalog_name, database_name, schema_name, name, generation)
DISTRIBUTED BY HASH(catalog_name, database_name, schema_name, name) BUCKETS 1
PROPERTIES ('replication_num'='1');

-- Streams namespace recovery: immutable operation facts for durable claim winners.
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.AUDIT_STREAM_NAMESPACE_OPERATIONS (
    operation_digest VARCHAR(64) NOT NULL,
    catalog_name VARCHAR(128) NOT NULL,
    database_name VARCHAR(128) NOT NULL,
    schema_name VARCHAR(128) NOT NULL,
    name VARCHAR(128) NOT NULL,
    generation BIGINT NOT NULL,
    stream_id VARCHAR(64) NOT NULL,
    source_database VARCHAR(128) NOT NULL,
    source_name VARCHAR(128) NOT NULL,
    source_id VARCHAR(64) NOT NULL,
    owner_role VARCHAR(128) NOT NULL,
    cursor_epoch BIGINT NOT NULL,
    cursor_sequence BIGINT NOT NULL,
    status VARCHAR(32) NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(operation_digest)
DISTRIBUTED BY HASH(operation_digest) BUCKETS 1
PROPERTIES ('replication_num'='1');

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.AUDIT_STREAM_CONSUMPTIONS (
    event_id VARCHAR(64) NOT NULL,
    consume_id VARCHAR(64) NOT NULL,
    stream_id VARCHAR(64) NOT NULL,
    epoch BIGINT NOT NULL,
    generation BIGINT NOT NULL,
    sequence_from BIGINT NOT NULL,
    sequence_to BIGINT NOT NULL,
    operation_digest VARCHAR(64) NOT NULL,
    target_database VARCHAR(256) NOT NULL,
    target_object VARCHAR(256) NOT NULL,
    engine_label VARCHAR(128) NOT NULL,
    principal VARCHAR(256) NOT NULL,
    state VARCHAR(32) NOT NULL,
    receipt JSON,
    created_at DATETIME NOT NULL
) PRIMARY KEY(event_id)
DISTRIBUTED BY HASH(event_id) BUCKETS 1
PROPERTIES ('replication_num'='1');

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.AUDIT_STREAM_CONSUMPTION_OPERATIONS (
    consume_id VARCHAR(64) NOT NULL,
    stream_id VARCHAR(64) NOT NULL,
    generation BIGINT NOT NULL,
    source_id VARCHAR(64) NOT NULL,
    epoch BIGINT NOT NULL,
    sequence_from BIGINT NOT NULL,
    sequence_to BIGINT NOT NULL,
    schema_version BIGINT NOT NULL,
    operation_digest VARCHAR(64) NOT NULL,
    target_database VARCHAR(256) NOT NULL,
    target_object VARCHAR(256) NOT NULL,
    engine_label VARCHAR(128) NOT NULL,
    principal VARCHAR(256) NOT NULL,
    target_load_id BIGINT,
    target_transaction_id BIGINT,
    active_role VARCHAR(128),
    security_context_version BIGINT,
    dispatch_attempt BIGINT,
    submission_digest VARCHAR(64) NOT NULL,
    cancellation_digest VARCHAR(64) NOT NULL,
    created_at DATETIME NOT NULL
) PRIMARY KEY(consume_id)
DISTRIBUTED BY HASH(consume_id) BUCKETS 1
PROPERTIES ('replication_num'='1');

-- Streams capture (2026-11-11): sources, captured-commit index, stream definitions.
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_STREAM_SOURCES (
    source_id VARCHAR(64) NOT NULL,
    epoch BIGINT NOT NULL,
    database_name VARCHAR(128) NOT NULL,
    table_name VARCHAR(128) NOT NULL,
    table_id BIGINT NOT NULL,
    key_columns STRING NOT NULL,
    columns_json STRING NOT NULL,
    schema_fingerprint VARCHAR(64) NOT NULL,
    journal_table VARCHAR(128) NOT NULL,
    lineage_table VARCHAR(128) NOT NULL,
    status VARCHAR(32) NOT NULL,
    status_reason VARCHAR(512),
    registered_by VARCHAR(128) NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL
) PRIMARY KEY(source_id)
DISTRIBUTED BY HASH(source_id) BUCKETS 1
PROPERTIES ('replication_num'='1');

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.AUDIT_STREAM_SOURCE_COMMITS (
    source_id VARCHAR(64) NOT NULL,
    commit_seq BIGINT NOT NULL,
    commit_id VARCHAR(64) NOT NULL,
    version_before BIGINT NOT NULL,
    version_after BIGINT NOT NULL,
    row_count BIGINT NOT NULL,
    principal VARCHAR(256) NOT NULL,
    active_role VARCHAR(128),
    recorded_at DATETIME NOT NULL
) PRIMARY KEY(source_id, commit_seq)
DISTRIBUTED BY HASH(source_id) BUCKETS 1
PROPERTIES ('replication_num'='1');

CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_STREAM_DEFINITIONS (
    stream_id VARCHAR(64) NOT NULL,
    mode VARCHAR(16) NOT NULL,
    source_id VARCHAR(64) NOT NULL,
    created_by VARCHAR(128) NOT NULL,
    created_at DATETIME NOT NULL,
    show_initial_rows BOOLEAN,
    initial_commit_seq BIGINT
) PRIMARY KEY(stream_id)
DISTRIBUTED BY HASH(stream_id) BUCKETS 1
PROPERTIES ('replication_num'='1');

-- Declarative Studio UI state, separate from immutable message output.
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_ASSISTANT_UI_STATE (
    state_id VARCHAR(64) NOT NULL,
    user_name VARCHAR(128) NOT NULL,
    thread_id VARCHAR(64) NOT NULL,
    message_id VARCHAR(64) NOT NULL,
    content_id VARCHAR(64) NOT NULL,
    active_role VARCHAR(128) NOT NULL,
    security_context_version BIGINT NOT NULL,
    program_sha256 VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    state JSON NOT NULL,
    updated_at DATETIME NOT NULL
) PRIMARY KEY(state_id)
DISTRIBUTED BY HASH(state_id) BUCKETS 1
ORDER BY (user_name, thread_id, message_id)
PROPERTIES("replication_num"="1", "enable_persistent_index"="true");

