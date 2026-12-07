"""0091: agent usage detail, tool policies and tool use, on the real PG17 fixture."""

from __future__ import annotations

import json
import re
from datetime import UTC, datetime, timedelta

import pytest

from app.core.metadata_db import (
    MetadataIntegrityViolation,
    MetadataOperationFailed,
    MetadataPermissionDenied,
)
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from tests.integration.test_metadata_agents import agents, create_agent  # noqa: F401
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg


async def _history(agents, agent_id):  # noqa: F811
    """Runs, questions and answers with tool steps from three people."""
    now = datetime.now(UTC)
    await agents.admin("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    async with agents.importer() as conn:
        runs = [("agent-owner", 0, "completed", "ANALYST"), ("colleague", 1, "completed", "VIEWER"),
                ("stranger", 2, "failed", "VIEWER"), ("colleague", 40, "completed", "VIEWER")]
        for index, (person, days, status, role) in enumerate(runs):
            start = now - timedelta(days=days)
            await conn.execute(
                "INSERT INTO lakespace_meta.config_agent_runs "
                "(run_id,owner_name,agent_id,thread_id,"
                "role_name,status,last_sequence,started_at,updated_at) VALUES "
                "(%s,%s,%s,%s,%s,%s,0,%s,%s)",
                (f"run-{index}", person, agent_id, f"t{index}", role, status, start,
                 start + timedelta(seconds=4)))
        steps = json.dumps([{"kind": "tool", "name": "semantic_query", "status": "done"},
                            {"kind": "tool", "name": "mcp_abc", "status": "failed"}])
        messages = [  # (thread, person, seq, role, content, feedback, days)
            ("t0", "agent-owner", 0, "user", "Revenue by region", None, 0),
            ("t0", "agent-owner", 1, "assistant", "private answer", "like", 0),
            ("t1", "colleague", 0, "user", "revenue  by REGION", None, 1),
            ("t1", "colleague", 1, "assistant", "private answer", "dislike", 1),
        ]
        for index, (thread, person, seq, role, content, feedback, days) in enumerate(messages):
            await conn.execute(
                "INSERT INTO lakespace_meta.config_assistant_messages "
                "(message_id,thread_id,user_name,"
                "seq,role,content,created_at,agent_id,feedback,model_name,total_tokens,steps) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,'m1',%s,%s::jsonb)",
                (f"m-{index}", thread, person, seq, role, content, now - timedelta(days=days),
                 agent_id, feedback, 100 if role == "assistant" else None,
                 steps if role == "assistant" else None))
    await agents.admin("UPDATE lakespace_meta.deployment_state SET maintenance=false")


async def test_the_owner_reads_usage_detail_without_people_or_answers(agents):  # noqa: F811
    agent = await create_agent(agents, visibility="shared")
    await _history(agents, agent["agent_id"])
    async with agents.transaction(read_only=True) as (repo, _):
        detail = await repo.usage_detail(agent["agent_id"], 30)
    assert (detail["questions"], detail["people"], detail["rated"], detail["helpful"]) == (
        3, 3, 2, 1)
    assert detail["tokens"] == 200 and detail["cost"] is None
    assert {r["role"]: r["questions"] for r in detail["by_role"]} == {"ANALYST": 1, "VIEWER": 2}
    [asked] = detail["most_asked"]
    assert asked["times"] == 2 and asked["question"] in ("Revenue by region", "revenue  by REGION")
    text = json.dumps(detail)
    assert "private answer" not in text and "colleague" not in text and "stranger" not in text
    assert len(detail["per_day"]) == 30


async def test_usage_detail_is_refused_to_anyone_else(agents):  # noqa: F811
    agent = await create_agent(agents, visibility="shared")
    await _history(agents, agent["agent_id"])
    async with agents.transaction() as (repo, _):
        await repo.replace_agent_roles(agent["agent_id"], {"VIEWER": "USAGE"})
    # A person who may use the agent still does not see how others use it.
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction(name="colleague", active="VIEWER", read_only=True) as (
                repo, _):
            await repo.usage_detail(agent["agent_id"], 30)
    with pytest.raises(MetadataOperationFailed):
        async with agents.transaction(read_only=True) as (repo, _):
            await repo.usage_detail(agent["agent_id"], 91)
    # A security admin may.
    async with agents.transaction(name="sec", active="SECURITYADMIN", read_only=True) as (
            repo, _):
        assert (await repo.usage_detail(agent["agent_id"], 7))["questions"] == 3
    # The function's setting opens nothing directly.
    async with agents.transaction(name="colleague", active="VIEWER", read_only=True) as (_, conn):
        await conn.execute("SELECT set_config('nova.agent_usage_detail',%s,true)",
                           (agent["agent_id"],))
        await conn.execute("SELECT set_config('nova.tool_usage_stats','on',true)")
        cursor = await conn.execute(
            "SELECT count(*) AS n FROM lakespace_meta.config_assistant_messages "
            "WHERE user_name<>'colleague'")
        assert (await cursor.fetchall()) == [{"n": 0}]


async def test_only_a_security_admin_sets_tool_policies(agents):  # noqa: F811
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction() as (repo, _):
            await repo.set_tool_policy("mcp:abc", allowed=True, ask_mode="never",
                                       approver_roles=[])
    async with agents.transaction(name="sec", active="SECURITYADMIN") as (repo, _):
        saved = await repo.set_tool_policy("mcp:abc", allowed=True, ask_mode="once_per_chat",
                                           approver_roles=["ANALYST"])
        assert saved["updated_by"] == "sec"
        await repo.set_tool_policy("builtin:web_search", allowed=False, ask_mode="every_time",
                                   approver_roles=[])
    # Everyone actor-bound reads them: the consent gate does, during runs.
    for workload in ("web", "agent"):
        async with agents.transaction(workload, name="colleague", active="VIEWER",
                                      read_only=True) as (repo, _):
            policies = {p["tool_key"]: p for p in await repo.tool_policies()}
            assert policies["mcp:abc"]["approver_roles"] == ["ANALYST"]
            assert policies["builtin:web_search"]["allowed"] is False
    # A non-admin changes nothing, directly either.
    async with agents.transaction(name="colleague", active="VIEWER") as (_, conn):
        cursor = await conn.execute("UPDATE lakespace_meta.config_tool_policies SET allowed=true")
        assert cursor.rowcount == 0
    with pytest.raises(MetadataOperationFailed):
        async with agents.transaction(name="sec", active="SECURITYADMIN") as (repo, _):
            await repo.set_tool_policy("mcp:abc", allowed=True, ask_mode="never",
                                       approver_roles=["bad role"])
    with pytest.raises((MetadataIntegrityViolation, MetadataOperationFailed)):
        async with agents.transaction(name="sec", active="SECURITYADMIN") as (repo, _):
            await repo.set_tool_policy("builtin:Drop Table", allowed=True, ask_mode="never",
                                       approver_roles=[])


async def test_tool_use_is_counted_for_admins_only(agents):  # noqa: F811
    agent = await create_agent(agents, default_tools=["semantic_query", "mcp:abc"])
    await _history(agents, agent["agent_id"])
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction(read_only=True) as (repo, _):
            await repo.tool_usage_stats()
    async with agents.transaction(name="sec", active="SECURITYADMIN", read_only=True) as (
            repo, _):
        stats = await repo.tool_usage_stats()
    calls = {row["tool"]: row for row in stats["calls"]}
    assert (calls["semantic_query"]["calls"], calls["semantic_query"]["errors"]) == (2, 0)
    assert (calls["mcp_abc"]["calls"], calls["mcp_abc"]["errors"]) == (2, 2)
    agents_using = {row["tool"]: row["agents"] for row in stats["agents"]}
    assert agents_using["semantic_query"] == 1 and agents_using["mcp:abc"] == 1


def test_the_reversal_drops_exactly_what_0078_adds():
    [migration] = [m for m in load_migrations() if m.name.startswith("0091_")]
    reversal = (MIGRATION_DIRECTORY / "rollback" / migration.name).read_text()
    for name in ("agent_usage_detail", "config_tool_policies", "tool_policy_guard",
                 "tool_usage_stats", "config_agents_tool_stats",
                 "config_assistant_messages_tool_stats", "config_agents_usage_detail",
                 "input_price_per_mtok"):
        assert re.search(rf"\b{name}\b", migration.statement)
        assert re.search(rf"\b{name}\b", reversal)
