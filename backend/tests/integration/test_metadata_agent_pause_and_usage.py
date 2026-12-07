"""0089: pausing an agent and its usage figures, on the real PG17 fixture."""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta

import pytest

from app.core.metadata_db import MetadataConflict, MetadataPermissionDenied
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from tests.integration.test_metadata_agents import agents, create_agent  # noqa: F401
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg


async def _history(agents, agent_id):  # noqa: F811
    """Runs and rated answers from three people, imported as they were."""
    now = datetime.now(UTC)
    await agents.admin("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    async with agents.importer() as conn:
        runs = [  # (person, days ago, seconds, status)
            ("agent-owner", 1, 4, "completed"), ("colleague", 2, 6, "completed"),
            ("stranger", 3, 8, "completed"), ("stranger", 3, 90, "failed"),
            ("colleague", 10, 20, "completed"), ("colleague", 40, 5, "completed"),
        ]
        for index, (person, days, seconds, status) in enumerate(runs):
            start = now - timedelta(days=days)
            await conn.execute(
                "INSERT INTO lakespace_meta.config_agent_runs "
                "(run_id,owner_name,agent_id,thread_id,"
                "role_name,status,last_sequence,started_at,updated_at) VALUES "
                "(%s,%s,%s,'t','ANALYST',%s,0,%s,%s)",
                (f"run-{index}", person, agent_id, status, start,
                 start + timedelta(seconds=seconds)))
        ratings = [("agent-owner", 1, "like"), ("colleague", 2, "like"),
                   ("stranger", 3, "dislike"), ("stranger", 3, None), ("colleague", 45, "like")]
        for index, (person, days, feedback) in enumerate(ratings):
            await conn.execute(
                "INSERT INTO lakespace_meta.config_assistant_messages "
                "(message_id,thread_id,user_name,"
                "seq,role,content,created_at,agent_id,feedback) VALUES "
                "(%s,'t',%s,%s,'assistant','private answer',%s,%s,%s)",
                (f"m-{index}", person, index, now - timedelta(days=days), agent_id, feedback))
    await agents.admin("UPDATE lakespace_meta.deployment_state SET maintenance=false")


async def test_the_owner_sees_counts_from_everyone_and_no_content(agents):  # noqa: F811
    agent = await create_agent(agents, visibility="shared")
    await _history(agents, agent["agent_id"])
    async with agents.transaction(read_only=True) as (repo, _):
        figures = await repo.usage_figures([agent["agent_id"], "someone-elses"])
    assert set(figures) == {agent["agent_id"], ""}
    assert {k: v for k, v in figures[""].items() if k != "agent_id"} == {
        k: v for k, v in figures[agent["agent_id"]].items() if k != "agent_id"}
    row = figures[agent["agent_id"]]
    assert set(row) == {"agent_id", "questions", "questions_prior", "rated", "helpful",
                        "rated_prior", "helpful_prior", "p50_seconds", "p50_seconds_prior"}
    assert (row["questions"], row["questions_prior"]) == (5, 1)
    assert (row["rated"], row["helpful"], row["rated_prior"], row["helpful_prior"]) == (3, 2, 1, 1)
    # Completed runs only: 4, 6 and 8 seconds this week; 20 the week before.
    assert row["p50_seconds"] == pytest.approx(6)
    assert row["p50_seconds_prior"] == pytest.approx(20)


async def test_figures_follow_who_may_open_the_agent(agents):  # noqa: F811
    agent = await create_agent(agents, visibility="shared")
    await _history(agents, agent["agent_id"])
    # Not shared with anyone yet: a colleague gets nothing, even with the id.
    async with agents.transaction(name="colleague", active="VIEWER", read_only=True) as (repo, _):
        assert (await repo.usage_figures([agent["agent_id"]]))[""]["questions"] == 0
    async with agents.transaction() as (repo, _):
        await repo.replace_agent_roles(agent["agent_id"], {"VIEWER": "USAGE"})
    async with agents.transaction(name="colleague", active="VIEWER", read_only=True) as (repo, _):
        assert (await repo.usage_figures([agent["agent_id"]]))[agent["agent_id"]]["questions"] == 5
    # The same person under another role does not.
    async with agents.transaction(name="colleague", active="ANALYST", read_only=True) as (repo, _):
        assert set(await repo.usage_figures([agent["agent_id"]])) == {""}
    # Turning the function's setting on does not open anyone else's rows directly.
    async with agents.transaction(read_only=True) as (_, conn):
        await conn.execute("SELECT set_config('nova.agent_usage_read','on',true)")
        cursor = await conn.execute("SELECT DISTINCT owner_name FROM "
                                    "lakespace_meta.config_agent_runs")
        assert [r["owner_name"] for r in await cursor.fetchall()] == ["agent-owner"]
        cursor = await conn.execute(
            "SELECT DISTINCT user_name FROM lakespace_meta.config_assistant_messages")
        assert [r["user_name"] for r in await cursor.fetchall()] == ["agent-owner"]
    # Workloads other than the web process cannot call it.
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction("agent", read_only=True) as (repo, _):
            await repo.usage_figures([agent["agent_id"]])


async def test_only_the_owner_pauses_and_each_change_is_a_revision(agents):  # noqa: F811
    agent = await create_agent(agents, visibility="shared")
    assert agent["paused"] is False
    async with agents.transaction() as (repo, _):
        paused = await repo.update_agent(agent["agent_id"], {"paused": True},
                                         expected_config_revision="rev-0", config_revision="rev-1")
    assert paused["paused"] is True and paused["metadata_revision"] == 2
    async with agents.transaction() as (repo, _):
        await repo.replace_agent_roles(agent["agent_id"], {"VIEWER": "USAGE"})
    with pytest.raises((MetadataPermissionDenied, MetadataConflict)):
        async with agents.transaction(name="colleague", active="VIEWER") as (repo, _):
            await repo.update_agent(agent["agent_id"], {"paused": False},
                                    expected_config_revision="rev-1")
    # A stale revision is refused, so two owners' tabs cannot both resume it.
    with pytest.raises(MetadataConflict):
        async with agents.transaction() as (repo, _):
            await repo.update_agent(agent["agent_id"], {"paused": False},
                                    expected_config_revision="rev-0")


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
    for version in range(latest, 88, -1):
        assert (await revert(migrator, version=version, directory=tmp_path)).schema_version \
            == version - 1
    cursor = await environment.admin.execute(
        "SELECT (SELECT count(*) FROM information_schema.columns WHERE "
        "table_schema='lakespace_meta' "
        "AND table_name='config_agents' AND column_name='paused') + (SELECT count(*) FROM "
        "pg_proc WHERE proname='agent_usage_figures') AS n")
    assert (await cursor.fetchall()) == [{"n": 0}]
    assert (await migrate(migrator, app_version="d" * 40, directory=tmp_path)).applied_versions \
        == tuple(range(89, latest + 1))


def test_the_reversal_drops_exactly_what_0076_adds():
    [migration] = [m for m in load_migrations() if m.name.startswith("0089_")]
    reversal = (MIGRATION_DIRECTORY / "rollback" / migration.name).read_text()
    for name in ("paused", "agent_usage_figures"):
        assert re.search(rf"\b{name}\b", migration.statement)
        assert re.search(rf"\b{name}\b", reversal)


async def test_the_owner_transfers_the_agent_with_its_grants_and_versions(agents):  # noqa: F811
    agent = await create_agent(agents, visibility="shared")
    async with agents.transaction() as (repo, _):
        await repo.replace_agent_roles(agent["agent_id"], {"VIEWER": "USAGE"})
        await repo.store_version("v-1", agent["agent_id"], {"name": "Sales analyst"}, "Saved")
        subject = await repo.transfer_subject(agent["agent_id"])
        assert subject["owner_name"] == "agent-owner"
        revision = await repo.transfer_agent(agent["agent_id"], "colleague",
                                             expected_config_revision="rev-0")
    rows = await agents.admin(
        "SELECT owner_name,transferred_from,transferred_at IS NOT NULL AS stamped,config_revision,"
        "metadata_revision FROM lakespace_meta.config_agents WHERE "
        "agent_id=%s", (agent["agent_id"],))
    assert rows == [{"owner_name": "colleague", "transferred_from": "agent-owner", "stamped": True,
                     "config_revision": revision, "metadata_revision": 2}]
    for table in ("config_agent_roles", "config_agent_versions"):
        owners = await agents.admin(f"SELECT DISTINCT owner_name FROM lakespace_meta.{table} "
                                    "WHERE agent_id=%s", (agent["agent_id"],))
        assert owners == [{"owner_name": "colleague"}]
    # The new owner reads and changes it; the old owner no longer does.
    async with agents.transaction(name="colleague") as (repo, _):
        assert (await repo.get_agent(agent["agent_id"]))["transferred_from"] == "agent-owner"
        await repo.update_agent(agent["agent_id"], {"name": "Mine now"},
                                expected_config_revision=revision, config_revision="rev-2")
    async with agents.transaction(read_only=True) as (repo, _):
        assert await repo.transfer_subject(agent["agent_id"]) is None
    audit = await agents.admin("SELECT count(*) AS n FROM lakespace_meta.audit_log WHERE "
                               "object_name=%s", (agent["agent_id"],))
    assert audit[0]["n"] >= 2


async def test_a_non_owner_cannot_transfer_or_read_the_subject(agents):  # noqa: F811
    agent = await create_agent(agents, visibility="shared")
    async with agents.transaction() as (repo, _):
        await repo.replace_agent_roles(agent["agent_id"], {"VIEWER": "USAGE"})
    async with agents.transaction(name="colleague", active="VIEWER") as (repo, _):
        assert await repo.transfer_subject(agent["agent_id"]) is None
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction(name="colleague", active="VIEWER") as (repo, _):
            await repo.transfer_agent(agent["agent_id"], "colleague",
                                      expected_config_revision="rev-0")
    # Turning the transfer setting on does not let anyone write the rows directly.
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction(name="colleague", active="VIEWER") as (_, conn):
            await conn.execute("SELECT set_config('nova.agent_transfer',%s,true)",
                               (agent["agent_id"],))
            await conn.execute("UPDATE lakespace_meta.config_agents SET owner_name='colleague' "
                               "WHERE agent_id=%s", (agent["agent_id"],))
            raise AssertionError("no row may change")
    rows = await agents.admin("SELECT owner_name FROM lakespace_meta.config_agents WHERE "
                              "agent_id=%s",
                              (agent["agent_id"],))
    assert rows == [{"owner_name": "agent-owner"}]


async def test_a_security_admin_transfers_from_the_checked_revision_only(agents):  # noqa: F811
    agent = await create_agent(agents)
    async with agents.transaction(name="sec-admin", active="SECURITYADMIN",
                                  read_only=True) as (repo, _):
        assert (await repo.transfer_subject(agent["agent_id"]))["config_revision"] == "rev-0"
    async with agents.transaction() as (repo, _):
        await repo.update_agent(agent["agent_id"], {"name": "Edited"},
                                expected_config_revision="rev-0", config_revision="rev-1")
    with pytest.raises(MetadataConflict):
        async with agents.transaction(name="sec-admin", active="SECURITYADMIN") as (repo, _):
            await repo.transfer_agent(agent["agent_id"], "colleague",
                                      expected_config_revision="rev-0")
    async with agents.transaction(name="sec-admin", active="SECURITYADMIN") as (repo, _):
        await repo.transfer_agent(agent["agent_id"], "colleague", expected_config_revision="rev-1")
