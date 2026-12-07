"""0090: sharing a skill with roles, on the real PG17 fixture."""

from __future__ import annotations

import re

import pytest

from app.core.metadata_db import MetadataPermissionDenied
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from tests.integration.test_metadata_agents import agents  # noqa: F401
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg

BODY = "---\nname: supplier_scorecard\ndescription: d\n---\n1. Read supply_db.deliveries.\n"


async def _skill(agents, name="supplier_scorecard", files=True):  # noqa: F811
    async with agents.transaction() as (repo, _):
        skill = await repo.create_skill({"name": name, "description": "Supplier health",
                                         "body": BODY, "scope": "user"})
        if files:
            await repo.replace_skill_files(skill["skill_id"], [
                {"name": "targets.csv", "media_type": "text/csv", "content": "metric,target\n"}])
    return skill


async def test_the_active_role_a_skill_is_shared_with_reads_it_and_its_files(agents):  # noqa: F811
    skill = await _skill(agents)
    private = await _skill(agents, "churn_signals", files=False)
    async with agents.transaction() as (repo, _):
        assert await repo.set_skill_roles(skill["skill_id"], "agent-owner", ["VIEWER"]) \
            == ["VIEWER"]
        assert await repo.skill_roles([skill["skill_id"]]) == {skill["skill_id"]: ["VIEWER"]}
    rows = await agents.admin("SELECT granted_by,provenance FROM lakespace_meta.config_skill_roles")
    assert rows == [{"granted_by": "agent-owner", "provenance": "runtime"}]
    for workload in ("web", "agent"):
        async with agents.transaction(workload, name="colleague", active="VIEWER",
                                      read_only=True) as (repo, _):
            [shared] = await repo.shared_skills()
            assert (shared["skill_id"], shared["body"]) == (skill["skill_id"], BODY)
            files = await repo.skill_files("agent-owner", skill_id=skill["skill_id"],
                                           content=True)
            assert [f["content"] for f in files] == ["metric,target\n"]
            # Only what is shared: not the owner's other skills.
            assert await repo.get_skill(private["skill_id"]) is None
    # The same person under another role reads nothing.
    async with agents.transaction(name="colleague", active="ANALYST", read_only=True) as (repo, _):
        assert await repo.shared_skills() == []
        assert await repo.get_skill(skill["skill_id"]) is None
        assert await repo.skill_files("agent-owner", skill_id=skill["skill_id"]) == []


async def test_a_reader_cannot_change_the_sharing(agents):  # noqa: F811
    skill = await _skill(agents)
    async with agents.transaction() as (repo, _):
        await repo.set_skill_roles(skill["skill_id"], "agent-owner", ["VIEWER"])
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction(name="colleague", active="VIEWER") as (repo, _):
            await repo.set_skill_roles(skill["skill_id"], "agent-owner", ["VIEWER", "ANALYST"])
    # Removing is not theirs either: the delete matches nothing.
    async with agents.transaction(name="colleague", active="VIEWER") as (repo, conn):
        await conn.execute("DELETE FROM lakespace_meta.config_skill_roles")
    # Sharing their own name on someone else's skill is refused by the row guard.
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction(name="colleague", active="VIEWER") as (repo, _):
            await repo.set_skill_roles(skill["skill_id"], "colleague", ["VIEWER"])
    # The guard's setting does not open the skill to anyone directly.
    async with agents.transaction(name="colleague", active="ANALYST", read_only=True) as (_, conn):
        await conn.execute("SELECT set_config('nova.skill_share',%s,true)", (skill["skill_id"],))
        cursor = await conn.execute("SELECT count(*) AS n FROM lakespace_meta.config_agent_skills")
        assert (await cursor.fetchall()) == [{"n": 0}]
    rows = await agents.admin("SELECT role_name FROM lakespace_meta.config_skill_roles")
    assert rows == [{"role_name": "VIEWER"}]


async def test_a_security_admin_changes_any_skills_sharing(agents):  # noqa: F811
    skill = await _skill(agents)
    async with agents.transaction(name="sec", active="SECURITYADMIN") as (repo, _):
        assert await repo.set_skill_roles(skill["skill_id"], "agent-owner", ["ANALYST"]) \
            == ["ANALYST"]
    rows = await agents.admin("SELECT owner_name,role_name,granted_by FROM "
                              "lakespace_meta.config_skill_roles")
    assert rows == [{"owner_name": "agent-owner", "role_name": "ANALYST", "granted_by": "sec"}]
    # An unknown skill or the wrong owner is refused, even for an admin.
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction(name="sec", active="SECURITYADMIN") as (repo, _):
            await repo.set_skill_roles(skill["skill_id"], "someone-else", ["ANALYST"])


async def test_deleting_a_skill_removes_its_sharing(agents):  # noqa: F811
    skill = await _skill(agents)
    async with agents.transaction() as (repo, _):
        await repo.set_skill_roles(skill["skill_id"], "agent-owner", ["VIEWER", "ANALYST"])
        assert await repo.delete_skill(skill["skill_id"])
    assert await agents.admin("SELECT * FROM lakespace_meta.config_skill_roles") == []


def test_the_reversal_drops_exactly_what_0077_adds():
    [migration] = [m for m in load_migrations() if m.name.startswith("0090_")]
    reversal = (MIGRATION_DIRECTORY / "rollback" / migration.name).read_text()
    for name in ("config_skill_roles", "skill_role_guard", "config_agent_skills_share_check",
                 "config_agent_skills_read"):
        assert re.search(rf"\b{name}\b", migration.statement)
        assert re.search(rf"\b{name}\b", reversal)
