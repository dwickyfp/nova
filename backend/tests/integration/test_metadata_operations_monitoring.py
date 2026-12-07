"""Operations can inspect cross-user activity without opening conversations or security audit."""

import pytest

from app.core.metadata_db import MetadataPermissionDenied
from tests.integration.test_metadata_agent_conversation_audit import _ask
from tests.integration.test_metadata_agents import agents  # noqa: F401
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg


async def test_operations_query_visibility_and_counter_projection(agents):  # noqa: F811
    thread = await _ask(agents, "rina", steps=[])
    async with agents.transaction(name="rina") as (_, conn):
        for kind in ("query", "security"):
            await conn.execute(
                "INSERT INTO lakespace_meta.audit_log (event_type,object_name) VALUES (%s,%s)",
                (kind, "operations-test"),
            )

    counters = (
        "SELECT * FROM lakespace_meta.operations_assistant_usage("
        "now() - interval '1 day', now() + interval '1 day', 100)"
    )
    async with agents.transaction(name="operator", active="OPS_ADMIN", read_only=True) as (_, conn):
        cursor = await conn.execute(counters)
        [usage] = await cursor.fetchall()
        assert usage["user_name"] == "rina" and usage["total_tokens"] == 90
        assert set(usage) == {
            "message_id",
            "created_at",
            "user_name",
            "model_name",
            "prompt_tokens",
            "completion_tokens",
            "total_tokens",
            "workspace_file_id",
            "agent_id",
            "active_role",
        }
        cursor = await conn.execute(
            "SELECT content FROM lakespace_meta.config_assistant_messages WHERE thread_id=%s",
            (thread,),
        )
        assert not await cursor.fetchall()
        cursor = await conn.execute(
            "SELECT event_type FROM lakespace_meta.audit_log WHERE object_name='operations-test'"
        )
        assert await cursor.fetchall() == [{"event_type": "query"}]

    async with agents.transaction(name="operator", active="ANALYST") as (_, conn):
        cursor = await conn.execute(
            "SELECT event_type FROM lakespace_meta.audit_log WHERE object_name='operations-test'"
        )
        assert not await cursor.fetchall()
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction(name="operator", active="ANALYST") as (_, conn):
            await conn.execute(counters)


async def test_operational_rule_revision_audit_and_restoration(agents):  # noqa: F811
    from uuid import uuid4

    from psycopg.types.json import Jsonb

    rule_id = uuid4()
    definition = {
        "name": "Query p95",
        "signal": "query.latency_p95_ms",
        "direction": "above",
        "threshold": 1200,
        "severity": "warning",
    }
    revised = {**definition, "threshold": 1000}
    insert = (
        "INSERT INTO "
        "lakespace_meta.operational_alert_revisions(rule_id,revision,action,definition) "
        "VALUES (%s,%s,%s,%s) RETURNING action,definition,previous_definition,user_name,active_role"
    )
    async with agents.transaction(name="operator", active="OPS_ADMIN") as (_, conn):
        for revision, action, value, previous in (
            (1, "create", definition, None),
            (2, "change", revised, definition),
            (3, "delete", None, revised),
            (4, "restore", None, None),
        ):
            result = await conn.execute(
                insert,
                (rule_id, revision, action, Jsonb(value) if value else None),
            )
            row = await result.fetchone()
            assert row["previous_definition"] == previous
            assert row["definition"] == (revised if action == "restore" else value)
            assert (row["user_name"], row["active_role"]) == ("operator", "OPS_ADMIN")
    async with agents.transaction(name="auditor", active="SECURITYADMIN") as (_, conn):
        cursor = await conn.execute(
            "SELECT action,user_name,active_role FROM lakespace_meta.audit_log WHERE "
            "object_name=%s "
            "ORDER BY metadata_revision",
            (str(rule_id),),
        )
        events = [(r["action"], r["user_name"], r["active_role"]) for r in await cursor.fetchall()]
        assert events == [
            (f"ALERT_RULE_{action}", "operator", "OPS_ADMIN")
            for action in ("CREATE", "CHANGE", "DELETE", "RESTORE")
        ]
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction(name="operator", active="ANALYST") as (_, conn):
            await conn.execute(insert, (rule_id, 5, "delete", None))


async def test_pending_transfer_freezes_graph_until_target_accepts(agents):  # noqa: F811
    from uuid import uuid4

    from app.core.metadata_db import MetadataOperationFailed
    from app.modules.task_orchestration.metadata_repository import TaskMetadataRepository

    ident = uuid4()
    graph_id = f"transfer_{ident.hex[:12]}"
    async with agents.transaction(name="creator", active="ANALYST") as (repo, conn):
        task = await TaskMetadataRepository(conn, repo.actor).create_task(
            {
                "name": graph_id,
                "definition": "INSERT INTO summary SELECT 1",
                "handler": "sql",
                "timezone": "UTC",
                "schedule_kind": "manual",
                "owner_role": "ANALYST",
                "lifecycle_state": "SUSPENDED",
            }
        )
    insert = (
        "INSERT INTO lakespace_meta.task_owner_transfers"
            "(id,graph_id,root_id,task_ids,source_role,target_role) "
        "VALUES (%s,%s,%s,%s,'ANALYST','FINANCE_ETL')"
    )
    values = (ident, graph_id, task["id"], [task["id"]])
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction(name="creator", active="ANALYST") as (_, conn):
            await conn.execute(insert, values)
    async with agents.transaction(name="admin", active="ACCOUNTADMIN") as (_, conn):
        await conn.execute(insert, values)
    with pytest.raises(MetadataOperationFailed):
        async with agents.transaction(name="creator", active="ANALYST") as (_, conn):
            await conn.execute(
                "UPDATE lakespace_meta.config_tasks SET lifecycle_state='STARTED' WHERE id=%s",
                (task["id"],),
            )
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction(name="admin", active="ACCOUNTADMIN") as (_, conn):
            await conn.execute(
                "UPDATE lakespace_meta.task_owner_transfers SET state='accepted' WHERE "
                "id=%s", (ident,)
            )
    async with agents.transaction(name="receiver", active="FINANCE_ETL") as (_, conn):
        await conn.execute(
            "UPDATE lakespace_meta.task_owner_transfers SET state='accepted' WHERE id=%s", (ident,)
        )
        cursor = await conn.execute(
            "SELECT owner_role,lifecycle_state FROM lakespace_meta.config_tasks WHERE id=%s",
            (task["id"],),
        )
        assert await cursor.fetchone() == {
            "owner_role": "FINANCE_ETL",
            "lifecycle_state": "SUSPENDED",
        }
    async with agents.transaction(name="admin", active="ACCOUNTADMIN") as (_, conn):
        cur = await conn.execute(
            "SELECT action,active_role FROM lakespace_meta.audit_log "
            "WHERE object_name=%s ORDER BY log_id",
            (graph_id,),
        )
        assert [
            (r["action"], r["active_role"])
            for r in await cur.fetchall()
            if r["action"].startswith("TASK_TRANSFER_")
        ] == [
            ("TASK_TRANSFER_PENDING", "ACCOUNTADMIN"),
            ("TASK_TRANSFER_ACCEPTED", "FINANCE_ETL"),
        ]


SEEDED_DISK_RULE = "6f6345b8-27d9-478b-a0d4-6890139264fa"


async def _rule_signals(admin):
    cursor = await admin.execute(
        "SELECT rule_id::text AS rule_id, definition->>'signal' AS signal "
        "FROM lakespace_meta.operational_alert_revisions ORDER BY rule_id, revision"
    )
    return [(row["rule_id"], row["signal"]) for row in await cursor.fetchall()]


async def _sample_columns(admin):
    cursor = await admin.execute(
        "SELECT column_name FROM information_schema.columns "
        "WHERE table_schema='lakespace_meta' AND table_name='operational_health_samples'"
    )
    return {row["column_name"] for row in await cursor.fetchall()}


async def test_alert_rules_keep_only_gateway_signals_and_reverse(environment, tmp_path):  # noqa: F811
    """0125 deletes every rule that named a disk or compaction signal, refuses
    them afterwards and samples gateway readiness; its reversal restores them."""
    import shutil

    from psycopg.errors import CheckViolation
    from psycopg.types.json import Jsonb

    from app.core.metadata_migrations import migrate, revert
    from app.core.metadata_schema import MIGRATION_DIRECTORY
    from tests.integration.test_metadata_admin_roles_any_case import _directory

    migration = 125
    directory = _directory(tmp_path, migration - 1)
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="e" * 40, directory=directory)
    admin = environment.admin
    assert await _rule_signals(admin) == [(SEEDED_DISK_RULE, "be.disk_used_pct")]

    [path] = MIGRATION_DIRECTORY.glob(f"{migration:04d}_*.sql")
    shutil.copy(path, directory / path.name)
    await migrate(migrator, app_version="e" * 40, directory=directory)
    assert await _rule_signals(admin) == []
    columns = await _sample_columns(admin)
    assert {"gateway_ready", "query_latency_ms", "query_error_ratio"} <= columns
    assert not {"disk_used_pct", "compaction_failures"} & columns
    disk = {"name": "Disk", "signal": "be.disk_used_pct", "direction": "above",
            "threshold": 85, "severity": "warning"}
    async with admin.transaction():
        await admin.execute("SET LOCAL session_replication_role=replica")
        with pytest.raises(CheckViolation):
            await admin.execute(
                "INSERT INTO lakespace_meta.operational_alert_revisions"
                "(rule_id,revision,action,definition,user_name,active_role,session_id) "
                "VALUES (gen_random_uuid(),1,'create',%s,'t','OPS_ADMIN','t')",
                (Jsonb(disk),),
            )

    assert (await revert(migrator, version=migration, directory=directory)).schema_version == (
        migration - 1)
    assert await _rule_signals(admin) == [(SEEDED_DISK_RULE, "be.disk_used_pct")]
    columns = await _sample_columns(admin)
    assert {"disk_used_pct", "compaction_failures"} <= columns
    assert "gateway_ready" not in columns
