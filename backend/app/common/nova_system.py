"""NOVA_SYSTEM database initialization.

The init-nova.sql creates tables with flat naming:
  CONFIG_STAGES, CONFIG_USER_PREFERENCES, CONFIG_PINNED_QUERIES, AUDIT_LOG, etc.

Legacy definitions remain available to source-inventory tools. Runtime control
metadata uses PostgreSQL; startup never applies these definitions.
"""


from app.modules.access_control.security_context import SecurityContext

#: The StarRocks database that holds the legacy system tables. It retires
#: with StarRocks at the W5 cutover; callers outside this module use the name.
SYSTEM_DATABASE = "NOVA_SYSTEM"


WORKSPACE_ENTRIES_DDL = """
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
PROPERTIES("replication_num"="1", "enable_persistent_index"="true")
"""

#: Shared workspaces: a named set of files owned by one user and shared with
#: roles. Files of a workspace live in ``CONFIG_WORKSPACE_ENTRIES`` under the
#: namespace ``~ws/<id>`` (a username never contains ``/``).
WORKSPACES_DDL = """
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_WORKSPACES (
    id           VARCHAR(64) NOT NULL,
    name         VARCHAR(256) NOT NULL,
    owner        VARCHAR(128) NOT NULL,
    created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
    is_deleted   BOOLEAN DEFAULT "false"
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true")
"""

#: Which roles a shared workspace is shared with, and whether they may edit.
#: Anyone with the role assigned sees the workspace, whatever role is active.
WORKSPACE_SHARES_DDL = """
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_WORKSPACE_SHARES (
    workspace_id VARCHAR(64) NOT NULL,
    role_name    VARCHAR(128) NOT NULL,
    permission   VARCHAR(16) NOT NULL,
    granted_by   VARCHAR(128),
    granted_at   DATETIME DEFAULT CURRENT_TIMESTAMP
) PRIMARY KEY(workspace_id, role_name)
DISTRIBUTED BY HASH(workspace_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true")
"""

#: Immutable snapshot of a workspace file at each save. The content itself
#: lives as a separate object in the workspace bucket (see
#: ``WorkspaceService._version_object_key``); this row is metadata only, so a
#: large query never bloats StarRocks. Primary Key on ``id`` because a version
#: is written once and read by (entry, version); ``version`` is a monotonic
#: per-entry counter assigned under the same save that writes the object.
WORKSPACE_FILE_VERSIONS_DDL = """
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
PROPERTIES("replication_num"="1", "enable_persistent_index"="true")
"""


TASK_ORCHESTRATION_DDL = (
    """
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_TASK_ROLE_BINDINGS (
    role_name VARCHAR(128) NOT NULL,
    execution_user VARCHAR(128) NOT NULL,
    configured_by VARCHAR(128) NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
) PRIMARY KEY(role_name)
DISTRIBUTED BY HASH(role_name) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true")
""",
    """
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
PROPERTIES("replication_num"="1", "enable_persistent_index"="true")
""",
    """
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_TASK_EDGES (
    id          VARCHAR(64) NOT NULL,
    graph_id    VARCHAR(64) NOT NULL,
    parent_task VARCHAR(256) NOT NULL,
    child_task  VARCHAR(256) NOT NULL,
    edge_kind   VARCHAR(16) NOT NULL DEFAULT 'after',
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
) PRIMARY KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true")
""",
    """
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
PROPERTIES("replication_num"="1", "enable_persistent_index"="true")
""",
    """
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
PROPERTIES("replication_num"="1", "enable_persistent_index"="true")
""",
)

RANGER_CONTROL_PLANE_DDL = (
    """
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_SECURITY_ROLE_PROJECTIONS (
    role_name VARCHAR(128) NOT NULL,
    state VARCHAR(32) NOT NULL,
    marker_exists BOOLEAN NOT NULL DEFAULT "false",
    ranger_exists BOOLEAN NOT NULL DEFAULT "false",
    message VARCHAR(2048),
    updated_at DATETIME NOT NULL
) PRIMARY KEY(role_name)
DISTRIBUTED BY HASH(role_name) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true")
""",
    """
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_SECURITY_POLICIES (
    policy_name VARCHAR(512) NOT NULL,
    ranger_id BIGINT,
    ranger_guid VARCHAR(128),
    state VARCHAR(32) NOT NULL,
    desired_hash TEXT,
    updated_at DATETIME NOT NULL
) PRIMARY KEY(policy_name)
DISTRIBUTED BY HASH(policy_name) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true")
""",
    """
CREATE TABLE IF NOT EXISTS NOVA_SYSTEM.CONFIG_DATA_SCOPE_ASSIGNMENTS (
    assignment_id VARCHAR(128) NOT NULL,
    principal VARCHAR(128) NOT NULL,
    role_name VARCHAR(128) NOT NULL,
    dimension_key VARCHAR(128) NOT NULL,
    scope_values_json TEXT NOT NULL,
    state VARCHAR(32) NOT NULL,
    updated_at DATETIME NOT NULL
) PRIMARY KEY(assignment_id)
DISTRIBUTED BY HASH(assignment_id) BUCKETS 1
PROPERTIES("replication_num"="1", "enable_persistent_index"="true")
""",
)


async def init_task_orchestration() -> None:
    """Verify the installed metadata epoch; application roles never create tables."""
    from app.core.metadata_runtime import metadata_db

    await metadata_db().probe()


async def init_nova_system() -> None:
    """Verify metadata readiness; legacy DDL above is retained for import tooling."""
    from app.core.metadata_runtime import metadata_db

    await metadata_db().probe()


async def is_setup_complete() -> bool:
    """Check if the initial admin setup has been completed.

    Read before any session exists, with the explicit settings-reader context;
    a missing marker or a store error means not complete.
    """
    from app.common.preference_store import SYSTEM_OWNER, read_value, settings_reader

    try:
        return await read_value(settings_reader(), SYSTEM_OWNER, "setup_complete") == "true"
    except Exception:
        return False


async def mark_setup_complete(actor: SecurityContext) -> None:
    """Mark the initial setup as complete; RLS requires active ACCOUNTADMIN."""
    from app.common.preference_store import SYSTEM_OWNER, write_values

    await write_values(actor, SYSTEM_OWNER, {"setup_complete": "true"})
