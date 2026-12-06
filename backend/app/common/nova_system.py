"""NOVA_SYSTEM database initialization.

The init-nova.sql creates tables with flat naming:
  CONFIG_STAGES, CONFIG_USER_PREFERENCES, CONFIG_PINNED_QUERIES, AUDIT_LOG, etc.

Legacy definitions remain available to source-inventory tools. Runtime control
metadata uses PostgreSQL; startup never applies these definitions.
"""


from asyncmy.errors import ProgrammingError

from app.modules.access_control.security_context import SecurityContext

#: The StarRocks database that holds the legacy system tables. It retires
#: with StarRocks at the W5 cutover; callers outside this module use the name.
SYSTEM_DATABASE = "NOVA_SYSTEM"


def _admin():
    """Engine administration for this module (system_metadata)."""
    from app.sql_frontend.engine import current_engine

    return current_engine().admin("system_metadata")


AI_MODEL_COLUMN_MIGRATIONS: tuple[tuple[str, str], ...] = (
    ("logical_alias", "VARCHAR(128)"),
    ("revision", "VARCHAR(128)"),
    ("dimensions", "INT"),
    ("modality", "VARCHAR(32)"),
    ("metric", "VARCHAR(32)"),
)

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

#: Additive migrations for tables that shipped without a heartbeat column.
#: ``CREATE TABLE IF NOT EXISTS`` cannot evolve an existing table, and the
#: heartbeat is what lets a restarted worker tell a live run from an abandoned
#: one (acceptance criterion 7), so it is added explicitly.
#:
#: StarRocks rejects ``ALTER TABLE … ADD COLUMN IF NOT EXISTS`` (verified on
#: 4.1.1: "No viable statement for input 'ADD COLUMN IF'"), so idempotency is
#: the caller's job: each entry is ``(table, column, type)`` and the migration
#: is applied only when ``information_schema.columns`` says it is absent.
TASK_ORCHESTRATION_COLUMN_MIGRATIONS: tuple[tuple[str, str, str], ...] = (
    ("CONFIG_TASKS", "handler", 'VARCHAR(64) DEFAULT "sql"'),
    ("CONFIG_TASKS", "handler_config", "JSON"),
    ("CONFIG_TASK_GRAPH_RUNS", "execution_session_id", "VARCHAR(128)"),
    ("CONFIG_TASK_GRAPH_RUNS", "execution_user", "VARCHAR(128)"),
    ("CONFIG_TASK_GRAPH_RUNS", "execution_role", "VARCHAR(128)"),
    ("CONFIG_TASK_RUNS", "heartbeat_at", "DATETIME"),
    ("CONFIG_TASK_GRAPH_RUNS", "heartbeat_at", "DATETIME"),
    # LakeSpace's own consecutive-failure counter. The engine auto-pauses a task
    # after ``max_task_consecutive_fail_count`` consecutive failures but does
    # not expose the count, so LakeSpace keeps its own to detect the threshold
    # (NOVA-37 AC #3). Reset to 0 on a successful run.
    ("CONFIG_TASKS", "consecutive_fail_count", 'INT DEFAULT "0"'),
    # Tasks are scoped to a database.schema like a stage (CONFIG_STAGES). The
    # column was added after the table shipped, so an existing install needs the
    # additive migration; existing rows default to NULL and are treated as the
    # legacy flat-``name`` scope until re-created.
    ("CONFIG_TASKS", "schema_name", "VARCHAR(128)"),
    # NOVA-54 / 9b: distinguishes a normal dependency edge (``after``) from a
    # ``FINALIZE`` edge. The finalizer must be stored, not dropped: its run
    # semantics are wired in PR 3b, and losing the flag here would make a
    # finalizer indistinguishable from an ordinary dependency. Existing rows
    # default to ``after``, which is the behaviour they already had.
    ("CONFIG_TASK_EDGES", "edge_kind", "VARCHAR(16) NOT NULL DEFAULT 'after'"),
    # NOVA-54 / 9b stage 3b: the overlap policy is copied onto the graph run at
    # enqueue so the worker can honour QUEUE (defer while another run for the
    # same graph is active) versus ALLOW (proceed concurrently). Existing rows
    # default to ``skip``, the strictest policy, so nothing starts overlapping
    # behaviour simply because the column arrived.
    ("CONFIG_TASK_GRAPH_RUNS", "overlap_policy", "VARCHAR(16) NOT NULL DEFAULT 'skip'"),
    # Script and Python tasks: what a node run reported (the tail of a Python
    # task's printed output, a script's statement summary). Never a credential.
    ("CONFIG_TASK_RUNS", "output", "TEXT"),
    # Snowflake lifecycle: tasks created by SQL start SUSPENDED and run on a
    # schedule or stream trigger only after ALTER TASK … RESUME. Existing rows
    # keep running (STARTED), so no schedule changes behaviour on upgrade.
    ("CONFIG_TASKS", "lifecycle_state", 'VARCHAR(16) DEFAULT "STARTED"'),
    # A WHEN over streams, compiled (task_orchestration/stream_when.py).
    ("CONFIG_TASKS", "when_ast", "STRING"),
)


async def _column_exists(table: str, column: str) -> bool:
    result = await _admin().execute(
        "SELECT COLUMN_NAME FROM information_schema.columns "
        "WHERE TABLE_SCHEMA = 'NOVA_SYSTEM' AND TABLE_NAME = %s "
        "AND COLUMN_NAME = %s",
        [table, column],
    )
    return bool(result["rows"])


async def migrate_task_orchestration_columns() -> None:
    """Add late-arriving columns to an existing ``CONFIG_TASK*`` table."""
    for table, column, column_type in TASK_ORCHESTRATION_COLUMN_MIGRATIONS:
        if await _column_exists(table, column):
            continue
        try:
            await _admin().execute(
                f"ALTER TABLE NOVA_SYSTEM.{table} ADD COLUMN {column} {column_type}"
            )
        except ProgrammingError:
            # Web, scheduler, and worker initialize concurrently in development.
            # Another process may add the column after our existence check.
            if not await _column_exists(table, column):
                raise


async def migrate_ai_model_columns() -> None:
    """Add embedding metadata to existing AI model registries."""
    for column, column_type in AI_MODEL_COLUMN_MIGRATIONS:
        if await _column_exists("CONFIG_AI_MODELS", column):
            continue
        try:
            await _admin().execute(
                f"ALTER TABLE NOVA_SYSTEM.CONFIG_AI_MODELS ADD COLUMN {column} {column_type}"
            )
        except ProgrammingError:
            if not await _column_exists("CONFIG_AI_MODELS", column):
                raise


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
