"""0094: who reads conversations with an agent, on the real PG17 fixture.

Decision B: everyone reads their own; only a security administrator reads other
people's, read-only, and each such open is audited before content is returned.
"""

from __future__ import annotations

import pytest

from app.core.metadata_db import MetadataPermissionDenied
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from app.modules.access_control.security_context import SecurityContext
from app.modules.assistant.metadata_repository import AssistantMetadataRepository
from tests.integration.test_metadata_agents import agents, runtime_registry  # noqa: F401
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_workspaces import session

pytestmark = pytest.mark.metadata_pg

AGENT = "a1"


async def _ask(agents, name, *, steps, answered=True, attachments=None):  # noqa: F811
    """One conversation of ``name`` with the agent: a question and, if answered, a reply."""
    async with agents.transaction(name=name) as (_, conn):
        actor = SecurityContext.from_session(session(name, active="ANALYST"))
        store = AssistantMetadataRepository(conn, actor)
        thread = await store.create_thread(title=f"{name} asks", agent_id=AGENT)
        context = {"principal": name, "active_role": "ANALYST"}
        await store.append_message(
            thread["thread_id"],
            role="user",
            content=f"secret of {name}",
            agent_id=AGENT,
            usage={"total_tokens": 10},
            security_context=context,
            attachments=attachments,
        )
        if answered:
            await store.append_message(
                thread["thread_id"],
                role="assistant",
                content="answer",
                agent_id=AGENT,
                model_name="claude-sonnet-5-5",
                usage={"total_tokens": 90},
                steps=steps,
            )
        return thread["thread_id"]


def _store(conn, name, active):
    return AssistantMetadataRepository(
        conn, SecurityContext.from_session(session(name, active=active))
    )


TOOL_OK = {
    "kind": "tool",
    "name": "run_query",
    "status": "done",
    "started_offset_ms": 100,
    "duration_ms": 400,
}
TOOL_FAILED = {**TOOL_OK, "status": "failed"}
GUARD = {"kind": "guard", "rule_id": "pii_export", "action": "blocked", "tool_name": "send_email"}
ANSWER = {"kind": "answer", "started_offset_ms": 600, "duration_ms": 900}


async def test_people_read_their_own_and_auditors_read_everyone(agents):  # noqa: F811
    rina = await _ask(
        agents,
        "rina",
        steps=[TOOL_OK, GUARD, ANSWER],
        attachments=[{"name": "a.csv"}, {"name": "b.csv"}],
    )
    budi = await _ask(agents, "budi", steps=[TOOL_OK, TOOL_FAILED, ANSWER])
    sari = await _ask(agents, "sari", steps=[], answered=False)

    # A person, the agent's owner included, reads only their own.
    for name in ("rina", "agent-owner"):
        async with agents.transaction(name=name, read_only=True) as (_, conn):
            rows = await _store(conn, name, "ANALYST").agent_conversations(AGENT, limit=50)
            assert {row["user_name"] for row in rows} <= {name}
            assert await _store(conn, name, "ANALYST").agent_conversation(budi) == []

    # A user administrator is not a security administrator here.
    async with agents.transaction(name="uadmin", active="user_admin", read_only=True) as (_, conn):
        assert await _store(conn, "uadmin", "user_admin").agent_conversations(AGENT, limit=50) == []

    for role in ("ACCOUNTADMIN", "SECURITYADMIN", "security_admin"):
        async with agents.transaction(name="auditor", active=role, read_only=True) as (_, conn):
            store = _store(conn, "auditor", role)
            rows = {
                row["thread_id"]: row for row in await store.agent_conversations(AGENT, limit=50)
            }
            assert set(rows) == {rina, budi, sari}
            assert rows[rina]["status"] == "guard_refused" and rows[rina]["tool_calls"] == 1
            assert rows[rina]["duration_ms"] == 1500 and rows[rina]["attachments"] == 2
            assert rows[rina]["active_role"] == "ANALYST" and rows[rina]["turns"] == 1
            assert rows[rina]["total_tokens"] == 100
            assert (
                rows[rina]["model_name"] == "claude-sonnet-5-5" and rows[sari]["model_name"] is None
            )
            assert rows[budi]["status"] == "step_failed" and rows[budi]["tool_calls"] == 2
            assert rows[sari]["status"] == "running" and rows[sari]["duration_ms"] is None
            messages = await store.agent_conversation(budi)
            assert [m["role"] for m in messages] == ["user", "assistant"]
            assert messages[0]["user_name"] == "budi"


async def test_an_auditor_cannot_change_a_conversation_and_the_setting_opens_nothing(agents):  # noqa: F811
    budi = await _ask(agents, "budi", steps=[ANSWER])
    async with agents.transaction(name="auditor", active="SECURITYADMIN") as (_, conn):
        # The existing monitor policy lets an administrator see rows, never change them.
        cursor = await conn.execute(
            "UPDATE lakespace_meta.config_assistant_messages SET feedback='down' WHERE "
            "thread_id=%s",
            (budi,),
        )
        assert cursor.rowcount == 0
        cursor = await conn.execute(
            "UPDATE lakespace_meta.config_assistant_threads SET title='changed' WHERE thread_id=%s",
            (budi,),
        )
        assert cursor.rowcount == 0
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction(name="auditor", active="SECURITYADMIN") as (_, conn):
            await conn.execute(
                "INSERT INTO lakespace_meta.config_assistant_messages "
                "(message_id,thread_id,user_name,"
                "seq,role,content) VALUES ('planted',%s,'budi',9,'assistant','planted')",
                (budi,),
            )
    # Turning the function's setting on by hand does not open other people's rows.
    async with agents.transaction(name="rina", read_only=True) as (_, conn):
        await conn.execute("SELECT set_config('nova.agent_conversation_read','on',true)")
        cursor = await conn.execute(
            "SELECT count(*) AS n FROM lakespace_meta.config_assistant_messages WHERE "
            "user_name='budi'"
        )
        assert (await cursor.fetchall()) == [{"n": 0}]
    # Not from a run either.
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction("agent", name="auditor", active="ACCOUNTADMIN") as (_, conn):
            await conn.execute("SELECT * FROM lakespace_meta.agent_conversation_list('a1',10)")


async def test_each_open_of_another_persons_conversation_is_audited(agents, runtime_registry):  # noqa: F811
    from app.core.metadata_actor import acting_as
    from app.modules.agents import observability
    from app.modules.agents.studio_router import agent_thread_trace

    budi = await _ask(
        agents,
        "budi",
        steps=[ANSWER],
        attachments=[{"name": "stores.csv", "size_bytes": 214, "content": "planted content"}],
    )
    auditor = session("auditor", active="SECURITYADMIN")
    with acting_as(SecurityContext.from_session(auditor)):
        for _ in range(2):
            trace = await agent_thread_trace(AGENT, budi, user=auditor)
            assert trace.read_only is True and trace.user_name == "budi"
        # A file sent with the question shows its name, size and type, never its content.
        assert [item.model_dump() for item in trace.turns[0].attachments] == [
            {"name": "stores.csv", "size_bytes": 214, "media_type": "text/plain",
             "width_pixels": None, "height_pixels": None, "table_rows": None}
        ]
        assert "planted content" not in trace.model_dump_json()
        # Opening one's own conversation is not an audit event.
        listed = await observability.list_sessions(owner_name="auditor", agent_id=AGENT)
        assert [row["user_name"] for row in listed] == ["budi"]
    rows = await agents.admin(
        "SELECT user_name,event_type,object_name,decision,active_role FROM "
        "lakespace_meta.audit_log "
        "WHERE event_type='AGENT_CONVERSATION_VIEW' ORDER BY event_time"
    )
    assert (
        rows
        == [
            {
                "user_name": "auditor",
                "event_type": "AGENT_CONVERSATION_VIEW",
                "object_name": f"{AGENT}/{budi}",
                "decision": "owner=budi",
                "active_role": "SECURITYADMIN",
            }
        ]
        * 2
    )

    # The agent's owner who is not an administrator gets nothing of Budi's.
    owner = session("agent-owner", active="ANALYST")
    with acting_as(SecurityContext.from_session(owner)):
        assert (
            await observability.thread_trace(
                owner_name="agent-owner", agent_id=AGENT, thread_id=budi
            )
            is None
        )


def test_rollback_reverses_the_migration():
    [migration] = [m for m in load_migrations() if m.name.startswith("0094_")]
    reversal = (MIGRATION_DIRECTORY / "rollback" / migration.name).read_text()
    for name in (
        "agent_conversation_list",
        "agent_conversation_messages",
        "agent_conversation_auditor",
        "config_assistant_threads_conversation_read",
        "config_assistant_messages_conversation_read",
    ):
        assert name in migration.statement and name in reversal
