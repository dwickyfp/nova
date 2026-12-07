"""0085: reference files beside a personal skill, on the real PG17 fixture."""

from __future__ import annotations

import re

import pytest

from app.core.metadata_db import MetadataIntegrityViolation, MetadataPermissionDenied
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from tests.integration.test_metadata_agents import Agents, agents, create_agent  # noqa: F401
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg

TABLE = {"name": "refund_reasons.csv", "media_type": "text/csv",
         "content": "code,reason\nD1,Arrived damaged\n"}


async def test_files_are_saved_replaced_and_deleted_with_their_skill(agents):  # noqa: F811
    async with agents.transaction() as (repo, _):
        skill = await repo.create_skill({"name": "retail-refunds", "body": "Count refunds."})
        await repo.replace_skill_files(skill["skill_id"], [TABLE])
    async with agents.transaction(read_only=True) as (repo, _):
        [listed] = await repo.skill_files("agent-owner")
        assert (listed["name"], listed["size_bytes"]) == (
            "refund_reasons.csv", len(TABLE["content"].encode()))
        assert "content" not in listed
        [full] = await repo.skill_files("agent-owner", skill_id=skill["skill_id"], content=True)
        assert full["content"] == TABLE["content"]
    async with agents.transaction() as (repo, _):
        notes = {"name": "notes.md", "media_type": "text/markdown", "content": "# Notes"}
        await repo.replace_skill_files(skill["skill_id"], [notes])
    async with agents.transaction(read_only=True) as (repo, _):
        assert [row["name"] for row in await repo.skill_files("agent-owner")] == ["notes.md"]
    async with agents.transaction() as (repo, _):
        assert await repo.delete_skill(skill["skill_id"]) is True
    assert await agents.admin("SELECT 1 FROM lakespace_meta.config_skill_files") == []


async def test_a_failed_save_keeps_the_previous_files(agents):  # noqa: F811
    async with agents.transaction() as (repo, _):
        skill = await repo.create_skill({"name": "retail-refunds", "body": "Count refunds."})
        await repo.replace_skill_files(skill["skill_id"], [TABLE])
    bad = {**TABLE, "name": "../escape.csv"}
    with pytest.raises(MetadataIntegrityViolation):
        async with agents.transaction() as (repo, _):
            await repo.replace_skill_files(skill["skill_id"], [bad])
    async with agents.transaction(read_only=True) as (repo, _):
        assert [row["name"] for row in await repo.skill_files("agent-owner")] == [
            "refund_reasons.csv"]


@pytest.mark.parametrize("change", [
    {"name": "../escape.csv"},
    {"name": "SKILL.md"},
    {"media_type": "application/x-sh"},
])
async def test_the_row_guard_bounds_names_and_types(agents, change):  # noqa: F811
    async with agents.transaction() as (repo, _):
        skill = await repo.create_skill({"name": "retail-refunds", "body": "Count refunds."})
    with pytest.raises(MetadataIntegrityViolation):
        async with agents.transaction() as (repo, _):
            await repo.replace_skill_files(skill["skill_id"], [{**TABLE, **change}])


async def test_only_the_owner_writes_and_readers_follow_the_skill(agents):  # noqa: F811
    agent = await create_agent(agents, visibility="shared")
    async with agents.transaction() as (repo, _):
        forecast = await repo.create_skill({"name": "forecast", "body": "Use seasonality."})
        private = await repo.create_skill({"name": "private-notes", "body": "Owner only."})
        await repo.replace_skill_files(forecast["skill_id"], [TABLE])
        await repo.replace_skill_files(private["skill_id"], [{**TABLE, "name": "secret.csv"}])
        await repo.replace_agent_roles(agent["agent_id"], {"VIEWER": "USAGE"})
    # Another person sees no files of skills they cannot read.
    async with agents.transaction("agent", name="colleague", read_only=True) as (repo, _):
        assert await repo.skill_files("agent-owner") == []
    # Through a shared agent they read only the files of the skill it names.
    async with agents.transaction("agent", name="colleague", active="VIEWER",
                                  read_only=True) as (repo, _):
        assert [row["name"] for row in await repo.skill_files("agent-owner")] == [
            "refund_reasons.csv"]
    # Nobody else adds files to the owner's skill, and no workload changes one in place.
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction(name="colleague") as (_, conn):
            await conn.execute(
                "INSERT INTO lakespace_meta.config_skill_files "
                "(skill_id,owner_name,name,media_type,"
                "content) VALUES (%s,'agent-owner','x.csv','text/csv','a')",
                (forecast["skill_id"],))
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction("agent") as (repo, _):
            await repo.replace_skill_files(forecast["skill_id"], [TABLE])
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction() as (_, conn):
            await conn.execute(
                "UPDATE lakespace_meta.config_skill_files SET content='changed' WHERE skill_id=%s",
                (forecast["skill_id"],))
    # A file cannot point at a skill its writer does not own.
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction(name="colleague") as (_, conn):
            await conn.execute(
                "INSERT INTO lakespace_meta.config_skill_files "
                "(skill_id,owner_name,name,media_type,"
                "content) VALUES (%s,'colleague','x.csv','text/csv','a')",
                (forecast["skill_id"],))


async def test_maintenance_refuses_file_writes(agents):  # noqa: F811
    async with agents.transaction() as (repo, _):
        skill = await repo.create_skill({"name": "retail-refunds", "body": "Count refunds."})
    await agents.admin("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    with pytest.raises(Exception, match="(?i)maintenance|read.only|epoch"):
        async with agents.transaction() as (repo, _):
            await repo.replace_skill_files(skill["skill_id"], [TABLE])
    await agents.admin("UPDATE lakespace_meta.deployment_state SET maintenance=false")


async def test_the_migration_reverts_in_maintenance_and_reapplies(environment, tmp_path):  # noqa: F811
    (tmp_path / "rollback").mkdir()
    for path in sorted(MIGRATION_DIRECTORY.glob("*.sql")):
        (tmp_path / path.name).write_bytes(path.read_bytes())
    for path in (MIGRATION_DIRECTORY / "rollback").glob("*.sql"):
        (tmp_path / "rollback" / path.name).write_bytes(path.read_bytes())
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=tmp_path)
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    latest = len(load_migrations(tmp_path))
    for version in range(latest, 84, -1):
        assert (await revert(migrator, version=version, directory=tmp_path)).schema_version \
            == version - 1
    cursor = await environment.admin.execute(
        "SELECT count(*) AS n FROM information_schema.tables WHERE table_schema='lakespace_meta' "
        "AND table_name='config_skill_files'")
    assert (await cursor.fetchall()) == [{"n": 0}]
    assert (await migrate(migrator, app_version="d" * 40, directory=tmp_path)).applied_versions \
        == tuple(range(85, latest + 1))


def test_the_reversal_drops_exactly_what_0072_adds():
    [migration] = [m for m in load_migrations() if m.name.startswith("0085_")]
    reversal = (MIGRATION_DIRECTORY / "rollback" / migration.name).read_text()
    for name in ("config_skill_files", "skill_file_guard"):
        assert re.search(rf"\b{name}\b", migration.statement)
        assert re.search(rf"\b{name}\b", reversal)
