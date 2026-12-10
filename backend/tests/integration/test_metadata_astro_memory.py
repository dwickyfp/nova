"""The assistant's memory key on PG17: rows stored under the old key move to
``astro-assistant`` in the projection, the revision history and the evidence,
with memory ids and facts kept and other agents' rows untouched. Re-running
moves nothing, and the reversal returns the rows."""

from __future__ import annotations

from uuid import uuid4

import pytest

from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg

#: The key memories were stored under before the rename, which the migration moves.
OLD_KEY = "neva-assistant"  # rebrand-r4: keep, rebrand-r8a: keep, rebrand-r8: keep (the stored key the migration moves)  # noqa: E501
TABLES = (
    "config_agent_memories", "config_agent_memory_revisions", "config_agent_memory_evidence",
)


def _copy(directory, upto):
    (directory / "rollback").mkdir(exist_ok=True)
    for path in sorted(MIGRATION_DIRECTORY.glob("*.sql"))[:upto]:
        (directory / path.name).write_bytes(path.read_bytes())
    for path in (MIGRATION_DIRECTORY / "rollback").glob("*.sql"):
        (directory / "rollback" / path.name).write_bytes(path.read_bytes())


async def _remember(connection, memory_id, agent_id, fact):
    await connection.execute(
        "INSERT INTO lakespace_meta.config_agent_memories (memory_id,user_name,agent_id,role_name,"
        "fact_key,fact,source_quote,source_thread_id,revision) "
        "VALUES (%s,'alice',%s,'analyst','region',%s,'quote','t1',1)",
        (memory_id, agent_id, fact),
    )
    await connection.execute(
        "INSERT INTO lakespace_meta.config_agent_memory_revisions (memory_id,revision,operation_id,"
        "user_name,agent_id,role_name,payload) VALUES (%s,1,%s,'alice',%s,'analyst','{}')",
        (memory_id, uuid4().hex, agent_id),
    )
    await connection.execute(
        "INSERT INTO lakespace_meta.config_agent_memory_evidence (memory_id,evidence_id,user_name,"
        "agent_id,role_name,payload) VALUES (%s,%s,'alice',%s,'analyst','{}')",
        (memory_id, uuid4().hex, agent_id),
    )


async def test_the_memory_key_moves_and_reverts(environment, tmp_path):  # noqa: F811
    (move,) = MIGRATION_DIRECTORY.glob("*_astro_memory_agent_id.sql")
    version = int(move.name[:4])
    _copy(tmp_path, version - 1)
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=tmp_path)
    async with environment.importer() as connection:
        await _remember(connection, "m-assistant-1", OLD_KEY, "Prefers EMEA")
        await _remember(connection, "m-assistant-2", OLD_KEY, "Fiscal year starts April")
        await _remember(connection, "m-studio", "agent-sales", "Quotes in EUR")

    async def keys():
        rows = {}
        for table in TABLES:
            cursor = await environment.admin.execute(
                f"SELECT memory_id, agent_id FROM lakespace_meta.{table} ORDER BY memory_id")
            rows[table] = [(row["memory_id"], row["agent_id"]) for row in await cursor.fetchall()]
        return rows

    def expected(assistant):
        return {table: [("m-assistant-1", assistant), ("m-assistant-2", assistant),
                        ("m-studio", "agent-sales")] for table in TABLES}

    assert await keys() == expected(OLD_KEY)

    _copy(tmp_path, version)
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    result = await migrate(migrator, app_version="d" * 40, directory=tmp_path)
    assert result.schema_version == version
    assert await keys() == expected("astro-assistant")
    cursor = await environment.admin.execute(
        "SELECT fact FROM lakespace_meta.config_agent_memories ORDER BY memory_id")
    assert [row["fact"] for row in await cursor.fetchall()] == [
        "Prefers EMEA", "Fiscal year starts April", "Quotes in EUR"]

    # Applying again changes nothing.
    await migrate(migrator, app_version="d" * 40, directory=tmp_path)
    assert await keys() == expected("astro-assistant")

    # The reversal returns the rows to the old key, and the move reapplies.
    result = await revert(migrator, version=version, directory=tmp_path)
    assert result.schema_version == version - 1
    assert await keys() == expected(OLD_KEY)
    await migrate(migrator, app_version="d" * 40, directory=tmp_path)
    assert await keys() == expected("astro-assistant")
