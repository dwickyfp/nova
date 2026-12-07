"""Assistant, access-control, migration and AI-usage metadata on real PG.

Owner isolation, append-only retries, CAS one-winner concurrency, workload
grants, maintenance, maintenance-only legacy import and credential refusal.
"""

from __future__ import annotations

import asyncio
import hashlib
from contextlib import asynccontextmanager
from uuid import uuid4

import psycopg
import pytest
import pytest_asyncio

from app.core.metadata_bootstrap import WORKLOAD_ROLES
from app.core.metadata_db import (
    MetadataConflict,
    MetadataDatabase,
    MetadataIntegrityViolation,
    MetadataPermissionDenied,
    MetadataReadOnlyMaintenance,
)
from app.core.metadata_migrations import migrate
from app.core.metadata_schema import load_migrations
from app.modules.access_control.domain import ProjectionState
from app.modules.access_control.metadata_repository import (
    AccessControlMetadataRepository,
    data_scope_assignment_id,
)
from app.modules.access_control.security_context import SecurityContext
from app.modules.assistant.metadata_repository import AssistantMetadataRepository
from app.modules.llm_functions.metadata_repository import LLMUsageMetadataRepository
from app.modules.migration.metadata_repository import MigrationMetadataRepository
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_workspaces import session

pytestmark = pytest.mark.metadata_pg
SHA = "a" * 64
REPOSITORIES = {
    "assistant": AssistantMetadataRepository, "access": AccessControlMetadataRepository,
    "migration": MigrationMetadataRepository,
    "usage": LLMUsageMetadataRepository,
}


class Fixture:
    def __init__(self, env, epoch):
        self.environment = env
        self.epoch = epoch

    @asynccontextmanager
    async def transaction(self, kind="assistant", workload="web", *, name="alice",
                          role="ANALYST", read_only=False, service=False):
        if service:
            actor = SecurityContext(name, role, principal_type="SERVICE")
        else:
            actor = SecurityContext.from_session(session(name, active=role))
        db = MetadataDatabase(self.environment.role_config("nova_meta_" + workload))
        try:
            await db.open(schema_version=len(load_migrations()), metadata_epoch=self.epoch)
            async with db.transaction(actor, read_only=read_only) as conn:
                yield REPOSITORIES[kind](conn, actor), conn
        finally:
            await db.close()

    async def admin(self, query, params=()):
        cursor = await self.environment.admin.execute(query, params)
        return await cursor.fetchall() if cursor.description else None

    @asynccontextmanager
    async def importer(self):
        """The one-shot migrator writing legacy rows under maintenance."""
        env = self.environment
        await self.admin("UPDATE nova_meta.deployment_state SET maintenance=true")
        try:
            async with await psycopg.AsyncConnection.connect(
                env.role_config("nova_meta_migrator").dsn, autocommit=True,
            ) as conn, conn.transaction():
                await conn.execute("SET LOCAL ROLE nova_meta_owner")
                yield conn
        finally:
            await self.admin("UPDATE nova_meta.deployment_state SET maintenance=false")


@pytest_asyncio.fixture
async def meta(environment):  # noqa: F811
    await environment.bootstrap()
    await migrate(environment.role_config("nova_meta_migrator"), app_version="f" * 40)
    epoch = str(uuid4())
    await environment.admin.execute(
        "UPDATE nova_meta.deployment_state SET metadata_epoch=%s,maintenance=false", (epoch,),
    )
    return Fixture(environment, epoch)


def stamp(name="alice", role="ANALYST"):
    return {"principal": name, "active_role": role, "security_context_version": 5}


async def thread_with_answer(meta, *, name="alice"):
    async with meta.transaction(name=name) as (repo, _):
        thread = await repo.create_thread(title="Orders", thread_id="t-" + name)
        await repo.append_message(thread["thread_id"], role="user", content="How many?",
                                  message_id="q-" + name, security_context=stamp(name))
        answer, _ = await repo.append_message(
            thread["thread_id"], role="assistant", content="42", message_id="a-" + name,
            usage={"total_tokens": 9}, steps=[{"kind": "ui", "content_id": "c1"}],
            security_context=stamp(name))
    return thread, answer


# ── Assistant ─────────────────────────────────────────────────────────────


async def test_structured_reply_roundtrips_engine_values_and_retries_without_precision_loss(meta):
    import json
    from datetime import UTC, date, datetime
    from decimal import Decimal

    from app.modules.assistant.events import format_sse

    steps = [{"kind": "table", "rows": [[
        Decimal("12345678901234567890.1200"), date(2026, 11, 13),
        datetime(2026, 11, 13, 1, 2, 3, tzinfo=UTC), b"synthetic", (1, 2),
    ]]}]
    wire = json.loads(format_sse("content", {"steps": steps}).split("data: ", 1)[1])["steps"]
    async with meta.transaction() as (repo, _):
        thread = await repo.create_thread(title="Synthetic engine values")
        saved, created = await repo.append_message(
            thread["thread_id"], role="assistant", content="Result", message_id="engine-reply",
            steps=steps,
        )
        assert created and saved["steps"] == wire
        assert saved["steps"][0]["rows"][0][0] == "12345678901234567890.1200"
        for retry in (steps, wire):
            same, created = await repo.append_message(
                thread["thread_id"], role="assistant", content="Result",
                message_id="engine-reply", steps=retry,
            )
            assert not created and same == saved
        assert len(await repo.list_messages(thread["thread_id"])) == 1
        with pytest.raises(MetadataConflict):
            await repo.append_message(
                thread["thread_id"], role="assistant", content="Result",
                message_id="engine-reply", steps=[{"kind": "table", "rows": [[1]]}],
            )


async def test_a_reply_with_nul_or_lone_surrogates_is_kept_with_placeholders(meta):
    # jsonb refuses an escaped NUL (SQLSTATE 22P05) and text refuses a raw one;
    # either used to fail the write and lose the whole reply.
    bad = "North\x00 \ud83d region"
    steps = [{"kind": "table", "rows": [[bad, 3]], bad: "key"}]
    async with meta.transaction() as (repo, _):
        thread = await repo.create_thread(title="Synthetic unstorable text")
        saved, created = await repo.append_message(
            thread["thread_id"], role="assistant", content=f"Top: {bad}",
            message_id="nul-reply", steps=steps, instructions=bad,
        )
        clean = "North\ufffd \ufffd region"
        assert created and saved["content"] == f"Top: {clean}"
        assert saved["instructions"] == clean
        assert saved["steps"] == [{"kind": "table", "rows": [[clean, 3]], clean: "key"}]
        # The retry of the same turn matches the stored, cleaned turn.
        same, created = await repo.append_message(
            thread["thread_id"], role="assistant", content=f"Top: {bad}",
            message_id="nul-reply", steps=steps, instructions=bad,
        )
        assert not created and same == saved
        assert [m["content"] for m in await repo.list_messages(thread["thread_id"])] == [
            f"Top: {clean}"
        ]


async def test_people_see_and_change_only_their_own_conversations(meta):
    thread, _ = await thread_with_answer(meta)
    async with meta.transaction(name="bob") as (repo, conn):
        assert await repo.get_thread(thread["thread_id"]) is None
        assert await repo.list_messages(thread["thread_id"]) == []
        assert await repo.set_feedback(thread["thread_id"], "a-alice", "like") is False
        assert await repo.delete_thread(thread["thread_id"]) is False
        cursor = await conn.execute("SELECT count(*) AS n FROM nova_meta.config_assistant_messages")
        assert (await cursor.fetchone())["n"] == 0
    # Bob cannot append to Alice's thread or reuse her ids.
    with pytest.raises(MetadataConflict):
        async with meta.transaction(name="bob") as (repo, _):
            await repo.append_message(thread["thread_id"], role="user", content="x")
    with pytest.raises(MetadataConflict):
        async with meta.transaction(name="bob") as (repo, _):
            await repo.create_thread(thread_id=thread["thread_id"])
    with pytest.raises(MetadataPermissionDenied):
        async with meta.transaction(name="bob") as (_, conn):
            await conn.execute(
                "INSERT INTO nova_meta.config_assistant_threads (thread_id,user_name,title) "
                "VALUES ('forged','alice','x')")
    async with meta.transaction(name="alice") as (repo, _):
        assert [m["message_id"] for m in await repo.list_messages("t-alice")] == [
            "q-alice", "a-alice"]
        assert (await repo.get_thread("t-alice"))["message_count"] == 2
        assert await repo.set_feedback("t-alice", "a-alice", "like") is True
        assert await repo.set_feedback("t-alice", "q-alice", "like") is False


async def test_disliked_agent_messages_preserve_person_role_and_agent_scope(meta):
    for name, role, agent in (
        ("alice", "ANALYST", "sales"), ("alice", "OTHER", "sales"),
        ("bob", "ANALYST", "sales"), ("alice", "ANALYST", "inventory"),
    ):
        identifier = "-".join((name, role, agent))
        async with meta.transaction(name=name, role=role) as (repo, _):
            await repo.create_thread(thread_id=identifier, agent_id=agent)
            await repo.append_message(
                identifier, role="assistant", content=identifier, message_id=identifier,
                agent_id=agent, steps=[{"candidate": identifier}],
                security_context=stamp(name, role),
            )
            assert await repo.set_feedback(identifier, identifier, "dislike")
    async with meta.transaction(read_only=True) as (repo, _):
        rows = await repo.disliked_agent_messages("sales")
        assert rows == [{"steps": [{"candidate": "alice-ANALYST-sales"}]}]
    async with meta.transaction() as (repo, _):
        assert await repo.set_feedback("alice-ANALYST-sales", "alice-ANALYST-sales", "like")
        assert await repo.disliked_agent_messages("sales") == []


async def test_administrators_read_usage_across_people_but_change_nothing(meta):
    await thread_with_answer(meta)
    async with meta.transaction(name="root-admin", role="ACCOUNTADMIN") as (repo, conn):
        cursor = await conn.execute(
            "SELECT count(*) AS n FROM nova_meta.config_assistant_messages")
        assert (await cursor.fetchone())["n"] == 2
        assert await repo.set_feedback("t-alice", "a-alice", "dislike") is False
        assert await repo.delete_thread("t-alice") is False


@pytest.mark.parametrize("role,expected", [("ANALYST", {"alice"}),
                                          ("ACCOUNTADMIN", {"alice", "bob"})])
async def test_ai_monitoring_reads_pg_counters_and_audit_under_caller_rls(
    meta, role, expected,
):
    from app.core.metadata_runtime import install_metadata_db, uninstall_metadata_db
    from app.modules.monitoring.ai_usage import AIUsageService

    for name in ("alice", "bob"):
        await thread_with_answer(meta, name=name)
        async with meta.transaction(name=name) as (_, conn):
            # The gateway's batch event (engine_api): the function and the
            # statement's query ID, never the argument.
            for _batch in range(2):
                await conn.execute(
                    "INSERT INTO nova_meta.audit_log (event_type,object_type,object_name,action,"
                    "status,duration_ms,engine_query_ids) VALUES ('AI_FUNCTION','AI_FUNCTION',"
                    "'AI_COMPLETE','EXECUTE','SUCCESS',17,%s::jsonb)",
                    (f'["{name}-query"]',),
                )

    database = MetadataDatabase(meta.environment.role_config("nova_meta_web"))
    try:
        await database.open(schema_version=len(load_migrations()), metadata_epoch=meta.epoch)
        install_metadata_db(database)
        actor = SecurityContext.from_session(session("alice", active=role))
        begin, end = await _window(meta)
        usage = AIUsageService()
        messages, truncated = await usage._messages(begin, end, actor=actor)
        queries, query_truncated = await usage._functions(begin, end, actor=actor)
    finally:
        uninstall_metadata_db(database)
        await database.close()
    assert not truncated and not query_truncated
    assert {row["user_name"] for row in messages} == expected
    assert {row["user_name"] for row in queries} == expected
    assert all(row["total_tokens"] == 9 for row in messages)
    assert all(row["action"] == "AI_COMPLETE" for row in queries)
    # Two batches of one statement make one event.
    assert len(queries) == len(expected)
    assert all(row["duration_ms"] == 34 for row in queries)
    assert "private-accounting-fixture" not in str(queries)


async def test_messages_are_appended_once_and_conflicting_retries_are_refused(meta):
    await thread_with_answer(meta)

    async def append(content):
        async with meta.transaction() as (repo, _):
            return await repo.append_message("t-alice", role="user", content=content,
                                             message_id="retry-1", security_context=stamp())

    results = await asyncio.gather(*(append("again?") for _ in range(4)))
    assert sum(created for _, created in results) == 1
    assert {row["seq"] for row, _ in results} == {2}
    with pytest.raises(MetadataConflict):
        await append("something else")

    async def turn(index):
        async with meta.transaction() as (repo, _):
            return await repo.append_message("t-alice", role="user", content=str(index))

    rows = await asyncio.gather(*(turn(i) for i in range(5)))
    assert sorted(row["seq"] for row, _ in rows) == [3, 4, 5, 6, 7]
    with pytest.raises(MetadataIntegrityViolation):
        async with meta.transaction() as (_, conn):
            await conn.execute("UPDATE nova_meta.config_assistant_messages SET feedback='like' "
                               "WHERE message_id='retry-1'")
    with pytest.raises(MetadataPermissionDenied):
        async with meta.transaction() as (_, conn):
            await conn.execute("UPDATE nova_meta.config_assistant_messages SET content='edited' "
                               "WHERE message_id='retry-1'")


async def test_turns_are_stamped_with_the_bound_principal_and_role(meta):
    await thread_with_answer(meta)
    for forged in (stamp("bob"), stamp("alice", "ACCOUNTADMIN")):
        with pytest.raises(MetadataIntegrityViolation):
            async with meta.transaction() as (repo, _):
                await repo.append_message("t-alice", role="assistant", content="x",
                                          security_context=forged)
    with pytest.raises(MetadataIntegrityViolation):
        async with meta.transaction() as (repo, _):
            await repo.append_message("t-alice", role="system", content="x")


async def test_learning_progress_is_the_service_principals_only_change(meta):
    async with meta.transaction() as (repo, _):
        await repo.create_thread(thread_id="t-learn", agent_id="agent-1")
        await repo.append_message("t-learn", role="user", content="teach", message_id="m-l",
                                  agent_id="agent-1", learning_enabled=True)
        await repo.append_message("t-learn", role="user", content="plain", message_id="m-p")
    async with meta.transaction(workload="task", name="learning-worker",
                                service=True) as (repo, _):
        assert [row["message_id"] for row in await repo.pending_learning()] == ["m-l"]
        await repo.record_learning_trace("m-l", {"id": "s1", "kind": "plan"})
        await repo.record_learning_trace("m-l", {"id": "s1", "kind": "final"})
        assert await repo.mark_learning_complete("m-l") is True
        assert await repo.mark_learning_complete("m-l") is False
        cursor = await repo.connection.execute(
            "SELECT message_id FROM nova_meta.config_assistant_messages ORDER BY 1")
        assert [r["message_id"] for r in await cursor.fetchall()] == ["m-l"]  # never "m-p"
    async with meta.transaction() as (repo, _):
        stored = {m["message_id"]: m for m in await repo.list_messages("t-learn")}
    assert stored["m-l"]["steps"] == [{"id": "s1", "kind": "final"}]
    assert stored["m-l"]["learning_state"] == "complete"
    # A person in the task worker sees nothing; disabled learning hides the thread.
    async with meta.transaction(workload="task", name="alice") as (repo, _):
        assert await repo.pending_learning() == []
    with pytest.raises(MetadataIntegrityViolation):
        async with meta.transaction() as (repo, _):
            await repo.disable_learning("t-learn")
            await repo.connection.execute(
                "UPDATE nova_meta.config_assistant_threads SET learning_enabled=true "
                "WHERE thread_id='t-learn'")


async def test_ui_state_saves_from_the_revision_read_in_its_role(meta):
    await thread_with_answer(meta)
    state_id = hashlib.sha256(b"alice/t-alice/a-alice/c1").hexdigest()
    fields = {"thread_id": "t-alice", "message_id": "a-alice", "content_id": "c1",
              "program_sha256": SHA}
    async with meta.transaction() as (repo, _):
        first = await repo.put_ui_state(state_id, state={"x": 1}, expected_revision=0, **fields)
        assert first["revision"] == 1 and first["security_context_version"] == 5
    ready = asyncio.Barrier(2)

    async def save(value):
        async with meta.transaction() as (repo, _):
            await ready.wait()
            return await repo.put_ui_state(state_id, state={"x": value}, expected_revision=1,
                                           **fields)

    results = await asyncio.gather(save(2), save(3), return_exceptions=True)
    assert sum(isinstance(r, dict) for r in results) == 1
    assert sum(isinstance(r, MetadataConflict) for r in results) == 1
    # Another role neither reads nor overwrites the state saved in ANALYST.
    async with meta.transaction(role="ACCOUNTADMIN") as (repo, _):
        assert await repo.get_ui_state(state_id) is None
    with pytest.raises(MetadataIntegrityViolation):
        async with meta.transaction(role="ACCOUNTADMIN") as (repo, _):
            await repo.put_ui_state(state_id, state={"x": 9}, expected_revision=2, **fields)
    with pytest.raises(MetadataIntegrityViolation):
        async with meta.transaction() as (repo, _):
            await repo.put_ui_state("other", state={"x": 1}, expected_revision=0,
                                    **{**fields, "message_id": "q-alice"})


async def test_a_chat_charts_edit_log_has_one_writer_and_stays_in_its_role(meta):
    """Studio chart artifacts keep edits and saves in the answer's UI state (F4)."""
    await thread_with_answer(meta)
    await thread_with_answer(meta, name="bob")
    fields = {"thread_id": "t-alice", "message_id": "a-alice", "content_id": "artifacts",
              "program_sha256": SHA}
    state_id = hashlib.sha256(b"alice/t-alice/a-alice/artifacts/ANALYST").hexdigest()
    ready = asyncio.Barrier(2)

    async def first_edit(revision):
        async with meta.transaction() as (repo, _):
            await ready.wait()
            return await repo.put_ui_state(
                state_id, state={"events": [{"event": "artifact.draft", "revision": revision}]},
                expected_revision=0, **fields)

    # Two panels editing the same draft from nothing saved: one wins.
    results = await asyncio.gather(first_edit(2), first_edit(2), return_exceptions=True)
    assert sum(isinstance(r, dict) for r in results) == 1
    assert sum(isinstance(r, MetadataConflict) for r in results) == 1
    async with meta.transaction() as (repo, _):
        logs = await repo.ui_states_of("t-alice", "artifacts")
        assert [row["state_id"] for row in logs] == [state_id]
        assert await repo.ui_states_of("t-alice", "c1") == []
    # Another role of the same person and another person see none of it.
    async with meta.transaction(role="ACCOUNTADMIN") as (repo, _):
        assert await repo.ui_states_of("t-alice", "artifacts") == []
    async with meta.transaction(name="bob") as (repo, _):
        assert await repo.ui_states_of("t-alice", "artifacts") == []
    # A log is only written against the person's own answer.
    with pytest.raises(MetadataIntegrityViolation):
        async with meta.transaction(name="bob") as (repo, _):
            await repo.put_ui_state("bob-log", state={"events": []}, expected_revision=0,
                                    **fields)


async def test_translations_are_shared_and_never_move_back(meta):
    async with meta.transaction(workload="agent", name="alice") as (repo, _):
        await repo.store_translations("id", 2, {"loop.ui_unavailable": "Belum bisa."})
    async with meta.transaction(workload="automation", name="bob") as (repo, _):
        await repo.store_translations("id", 1, {"loop.ui_unavailable": "Lama."})
        assert await repo.translations("id", 2) == {"loop.ui_unavailable": "Belum bisa."}
    with pytest.raises(MetadataIntegrityViolation):
        async with meta.transaction() as (repo, _):
            await repo.store_translations("pt-BR", 2, {"x": "y"})


# ── Access control ────────────────────────────────────────────────────────


async def test_projection_changes_need_the_revision_read_and_an_admin_role(meta):
    async with meta.transaction("access", name="sec", role="SECURITYADMIN") as (repo, _):
        row = await repo.put_role_projection("analyst_eu", ProjectionState.PROVISIONING,
                                             expected_revision=None)
    assert row["metadata_revision"] == 1 and row["updated_by"] == "sec"
    ready = asyncio.Barrier(2)

    async def move(state):
        async with meta.transaction("access", name="sec", role="SECURITYADMIN") as (repo, _):
            await ready.wait()
            return await repo.put_role_projection("analyst_eu", state, expected_revision=1)

    results = await asyncio.gather(move(ProjectionState.ACTIVE), move(ProjectionState.ERROR),
                                   return_exceptions=True)
    assert sum(isinstance(r, dict) for r in results) == 1
    assert sum(isinstance(r, MetadataConflict) for r in results) == 1
    with pytest.raises(MetadataPermissionDenied):
        async with meta.transaction("access", role="ANALYST") as (repo, _):
            await repo.put_role_projection("analyst_eu", ProjectionState.DRIFTED,
                                           expected_revision=2)
    async with meta.transaction("access", role="ANALYST") as (_, conn):
        # Forged past the repository check: the row is not changeable in this role.
        cursor = await conn.execute("UPDATE nova_meta.config_security_role_projections "
                                    "SET state='DRIFTED',metadata_revision=3")
        assert cursor.rowcount == 0
    with pytest.raises(MetadataPermissionDenied):
        async with meta.transaction("access", role="ANALYST") as (_, conn):
            await conn.execute("INSERT INTO nova_meta.config_security_role_projections "
                               "(role_name,state) VALUES ('mine','ACTIVE')")
    with pytest.raises(MetadataPermissionDenied):
        async with meta.transaction("access", name="sec", role="SECURITYADMIN") as (repo, _):
            await repo.put_role_projection("ACCOUNTADMIN", ProjectionState.DELETING,
                                           expected_revision=None)
    async with meta.transaction("access", name="sec", role="SECURITYADMIN") as (repo, _):
        await repo.put_policy_state("nova/p1", {"id": 7, "guid": "g"},
                                    ProjectionState.PROPAGATING, expected_revision=None)
        assert await repo.health_counts() == {"pending_propagation": 1, "drift_count": 0}
        await repo.delete_role_projection("analyst_eu", expected_revision=2)
    audit = await meta.admin(
        "SELECT metadata_table,action,metadata_revision,user_name,active_role "
        "FROM nova_meta.audit_log WHERE metadata_table LIKE 'config_security%%' "
        "ORDER BY recorded_at")
    assert [(a["metadata_table"], a["action"], a["metadata_revision"]) for a in audit] == [
        ("config_security_role_projections", "CREATE", 1),
        ("config_security_role_projections", "UPDATE", 2),
        ("config_security_policies", "CREATE", 1),
        ("config_security_role_projections", "DELETE", 2),
    ]
    assert {(a["user_name"], a["active_role"]) for a in audit} == {("sec", "SECURITYADMIN")}


async def test_data_scopes_keep_the_source_identity_and_hide_values_from_audit(meta):
    async with meta.transaction("access", name="sec", role="ACCOUNTADMIN") as (repo, _):
        row = await repo.put_data_scope("bob", "ANALYST", "region", ["EU", "US", "EU"],
                                        expected_revision=None)
        assert row["assignment_id"] == data_scope_assignment_id("bob", "ANALYST", "region")
        assert row["scope_values_json"] == '["EU", "US"]'
        changed = await repo.put_data_scope("bob", "ANALYST", "region", ["APAC"],
                                            expected_revision=1)
        assert changed["metadata_revision"] == 2
    with pytest.raises(MetadataIntegrityViolation):
        async with meta.transaction("access", name="sec", role="ACCOUNTADMIN") as (_, conn):
            await conn.execute(
                "INSERT INTO nova_meta.config_data_scope_assignments (assignment_id,principal,"
                "role_name,dimension_key,scope_values_json,state) "
                "VALUES ('chosen','bob','ANALYST','city','[]','PENDING')")
    audit = await meta.admin("SELECT metadata_key::text AS key FROM nova_meta.audit_log "
                             "WHERE metadata_table='config_data_scope_assignments'")
    assert audit and all("EU" not in a["key"] and "APAC" not in a["key"] for a in audit)


async def test_business_policy_revisions_have_one_winner(meta):
    policy = {"id": "default", "revision": 1, "maximum_cost": 10, "automatic_cost_limit": 1,
              "reviewer_roles": ["ACCOUNTADMIN"], "blocked_actions": [],
              "allow_high_risk": False}
    ready = asyncio.Barrier(3)

    async def save(cost):
        async with meta.transaction("access", name="owner", role="ACCOUNTADMIN") as (repo, _):
            await ready.wait()
            return await repo.save_business_policy({**policy, "maximum_cost": cost})

    results = await asyncio.gather(*(save(c) for c in (11, 12, 13)), return_exceptions=True)
    assert sum(isinstance(r, dict) for r in results) == 1
    assert all(isinstance(r, dict | MetadataConflict) for r in results)
    winner = next(r for r in results if isinstance(r, dict))
    assert winner["revision"] == 2 and winner["definition"]["revision"] == 2
    async with meta.transaction("access", workload="agent", name="bob") as (repo, _):
        assert (await repo.current_business_policy())["revision"] == 2
    with pytest.raises(MetadataConflict):  # edited from a revision that is no longer current
        async with meta.transaction("access", name="owner", role="ACCOUNTADMIN") as (repo, _):
            await repo.save_business_policy(policy)
    with pytest.raises(MetadataPermissionDenied):
        async with meta.transaction("access", name="sec", role="SECURITYADMIN") as (repo, _):
            await repo.save_business_policy({**policy, "revision": 2})
    with pytest.raises(MetadataPermissionDenied):
        async with meta.transaction("access", name="owner", role="ACCOUNTADMIN") as (_, conn):
            await conn.execute("UPDATE nova_meta.config_business_policies SET revision=9")


async def test_a_policy_save_that_read_before_another_commit_is_a_conflict(meta):
    """The trigger refuses a save whose read predates a committed revision; that is a conflict."""
    policy = {"id": "default", "revision": 1, "maximum_cost": 10, "automatic_cost_limit": 1,
              "reviewer_roles": ["ACCOUNTADMIN"], "blocked_actions": [],
              "allow_high_risk": False}
    async with meta.transaction("access", name="owner", role="ACCOUNTADMIN") as (repo, _):
        await repo.save_business_policy({**policy, "maximum_cost": 11})
    with pytest.raises(MetadataConflict):
        async with meta.transaction("access", name="owner", role="ACCOUNTADMIN") as (repo, _):
            async def read_before_the_other_commit():
                return None  # what this editor saw: no saved policy yet (revision 1)

            repo.current_business_policy = read_before_the_other_commit
            await repo.save_business_policy({**policy, "maximum_cost": 12})
    async with meta.transaction("access", workload="agent", name="bob") as (repo, _):
        current = await repo.current_business_policy()
    assert current["revision"] == 2 and current["definition"]["maximum_cost"] == 11


# ── Migration ─────────────────────────────────────────────────────────────


@pytest.mark.parametrize("secret", [
    "hunter2", "aws://", "aws://name with space", "vault://kv/db", "password=hunter2",
])
async def test_sources_refuse_anything_but_a_secret_reference(meta, secret):
    with pytest.raises(MetadataIntegrityViolation):
        async with meta.transaction("migration") as (repo, _):
            await repo.create_source(name="legacy", host="sr.example", port=9030,
                                     username="reader", secret_ref=secret)
    log = await meta.admin("SELECT count(*) AS n FROM nova_meta.audit_log "
                           "WHERE metadata_table='config_migration_sources'")
    assert log[0]["n"] == 0


async def test_sources_keep_references_and_audit_without_them(meta):
    references = ("aws://prod/starrocks", "arn:aws:secretsmanager:eu-west-1:123456789012:secret:sr")
    async with meta.transaction("migration") as (repo, _):
        for index, ref in enumerate(references):
            await repo.create_source(name=f"src-{index}", host="sr.example", port=9030,
                                     username="reader", secret_ref=ref)
        await repo.create_source(name="no-password", host="sr.example", port=9030,
                                 username="reader", secret_ref="")
    with pytest.raises(MetadataConflict):
        async with meta.transaction("migration") as (repo, _):
            await repo.create_source(name="src-0", host="x", port=1, username="u",
                                     secret_ref="")
    async with meta.transaction("migration", workload="ingestion", name="worker",
                                service=True) as (repo, _):
        assert [s["secret_ref"] for s in await repo.get_source("src-0")] == [references[0]]
    audit = await meta.admin(
        "SELECT object_name,metadata_key::text AS key FROM nova_meta.audit_log "
        "WHERE metadata_table='config_migration_sources'")
    assert len(audit) == 3
    assert all("aws" not in a["key"] and "aws" not in a["object_name"] for a in audit)


async def test_migration_jobs_are_owned_and_lease_fenced(meta):
    async def submit():
        async with meta.transaction("migration") as (repo, _):
            return await repo.create_job(job_id="job-1", operation="assess",
                                         session_fingerprint="f" * 64, source="src",
                                         request={"databases": ["sales"]})

    results = await asyncio.gather(*(submit() for _ in range(3)))
    assert sum(created for _, created in results) == 1
    with pytest.raises(MetadataIntegrityViolation):
        async with meta.transaction("migration") as (repo, _):
            await repo.create_job(operation="execute", session_fingerprint="f", source="src",
                                  request={"source": {"Password": "hunter2"}})
    async with meta.transaction("migration", name="bob") as (repo, _):
        assert await repo.get_job("job-1") is None
    async with meta.transaction("migration", workload="ingestion", name="worker",
                                service=True) as (repo, _):
        assert [job["id"] for job in await repo.queued()] == ["job-1"]

    async def claim():
        async with meta.transaction("migration", workload="ingestion", name="worker",
                                    service=True) as (repo, _):
            return await repo.claim("job-1")

    claims = await asyncio.gather(*(claim() for _ in range(3)))
    assert sorted(claims, key=lambda c: c or 0) == [None, None, 1]
    async with meta.transaction("migration", workload="ingestion", name="worker",
                                service=True) as (repo, _):
        assert await repo.heartbeat("job-1", generation=2) is False
        assert await repo.progress("job-1", generation=1, current_database="sales",
                                   result={"tables": 3}) is True
        with pytest.raises(ValueError):
            await repo.finish("job-1", generation=1, status="queued")
        assert await repo.finish("job-1", generation=1, status="succeeded",
                                 result={"tables": 4}) is True
        assert await repo.finish("job-1", generation=1, status="failed") is False
        assert await repo.prune_completed_reads() == 0  # finished less than a day ago
    async with meta.transaction("migration") as (repo, _):
        done = await repo.get_job("job-1")
        assert done["status"] == "succeeded" and done["finished_at"] is not None
        assert done["current_database"] is None
        assert await repo.delete_finished_job("job-1") is True


# ── Usage ─────────────────────────────────────────────────────────────────


async def test_usage_is_append_only_and_read_by_administrators(meta):
    totals = [("summarize", "fast", "model-a", "success", 3, 10, 5, 15, 120)] * 2
    async with meta.transaction("usage", name="gateway", service=True) as (repo, _):
        assert await repo.record(totals) == 2
    async with meta.transaction("usage", name="owner", role="ACCOUNTADMIN") as (repo, _):
        rows = await repo.function_tokens(*await _window(meta))
        assert len(rows) == 2 and rows[0]["record_id"] != rows[1]["record_id"]
        assert {row["provenance"] for row in rows} == {"runtime"}
    async with meta.transaction("usage", name="bob") as (repo, _):
        assert await repo.function_tokens(*await _window(meta)) == []
    for statement in ("UPDATE nova_meta.usage_llm_functions SET request_count=0",
                      "DELETE FROM nova_meta.usage_llm_functions"):
        with pytest.raises(MetadataPermissionDenied):
            async with meta.transaction("usage", name="owner", role="ACCOUNTADMIN") as (_, c):
                await c.execute(statement)
    with pytest.raises(MetadataIntegrityViolation):
        async with meta.transaction("usage", name="gateway", service=True) as (repo, _):
            await repo.record([("summarize", None, None, "success", 0, 0, 0, 0, 0)])


async def _window(meta):
    row = await meta.admin("SELECT now()-interval '1 hour' AS s, now()+interval '1 hour' AS e")
    return row[0]["s"], row[0]["e"]


# ── Workloads, maintenance and import ─────────────────────────────────────

#: workload -> tables it may read (anything else is refused outright). The BI
#: tables are historical: no runtime uses them, but their grants remain.
READS = {
    "web": {"config_assistant_threads", "config_assistant_messages", "config_assistant_ui_state",
            "config_i18n_messages", "config_security_role_projections",
            "config_security_policies", "config_data_scope_assignments",
            "config_business_policies", "config_bi_author_roles", "config_bi_author_role_set",
            "config_dataviz_publications", "config_semantic_bi_datasets",
            "config_migration_sources", "config_migration_jobs", "usage_llm_functions"},
    "agent": {"config_assistant_threads", "config_assistant_messages",
              "config_assistant_ui_state", "config_i18n_messages", "config_business_policies",
              "config_dataviz_publications", "config_semantic_bi_datasets"},
    "task": {"config_assistant_threads", "config_assistant_messages"},
    "ingestion": {"config_migration_sources", "config_migration_jobs"},
}
READS["automation"] = READS["agent"]
TABLES = sorted(READS["web"])


@pytest.mark.parametrize("workload", [role.removeprefix("nova_meta_") for role in WORKLOAD_ROLES])
async def test_workload_privileges(meta, workload):
    allowed = READS.get(workload, set())
    for table in TABLES:
        if table in allowed:
            async with meta.transaction(workload=workload, read_only=True) as (_, conn):
                await conn.execute(f"SELECT count(*) FROM nova_meta.{table}")
        else:
            with pytest.raises(MetadataPermissionDenied):
                async with meta.transaction(workload=workload, read_only=True) as (_, conn):
                    await conn.execute(f"SELECT count(*) FROM nova_meta.{table}")
    if workload not in {"web", "agent", "automation"}:
        with pytest.raises(MetadataPermissionDenied):
            async with meta.transaction(workload=workload) as (repo, _):
                await repo.create_thread(thread_id="t-" + workload)
    if workload != "web":
        with pytest.raises(MetadataPermissionDenied):
            async with meta.transaction("access", workload=workload, name="sec",
                                        role="ACCOUNTADMIN") as (repo, _):
                await repo.put_role_projection("r_" + workload, ProjectionState.PENDING,
                                               expected_revision=None)


async def test_unbound_actor_is_refused(meta):
    async with meta.transaction() as (_, conn):
        await conn.execute("SELECT set_config('nova.service_identity','someone-else',true)")
        cursor = await conn.execute("SELECT count(*) AS n FROM nova_meta.config_i18n_messages")
        assert (await cursor.fetchone())["n"] == 0
    with pytest.raises(MetadataPermissionDenied):
        async with meta.transaction() as (repo, conn):
            await conn.execute("SELECT set_config('nova.principal','bob',true)")
            await repo.list_threads()


async def test_maintenance_blocks_writes_but_not_reads(meta):
    await thread_with_answer(meta)
    await meta.admin("UPDATE nova_meta.deployment_state SET maintenance=true")
    try:
        with pytest.raises(MetadataReadOnlyMaintenance):
            async with meta.transaction() as (repo, _):
                await repo.append_message("t-alice", role="user", content="x")
        async with meta.transaction(read_only=True) as (repo, _):
            assert len(await repo.list_messages("t-alice")) == 2
    finally:
        await meta.admin("UPDATE nova_meta.deployment_state SET maintenance=false")


async def test_import_keeps_legacy_rows_only_under_maintenance(meta):
    env = meta.environment
    async with await psycopg.AsyncConnection.connect(
        env.role_config("nova_meta_migrator").dsn, autocommit=True,
    ) as conn:
        with pytest.raises(psycopg.errors.ObjectNotInPrerequisiteState):
            async with conn.transaction():
                await conn.execute("SET LOCAL ROLE nova_meta_owner")
                await conn.execute(
                    "INSERT INTO nova_meta.config_i18n_messages (language,message_id,version,"
                    "text) VALUES ('id','x',1,'y')")
    async with meta.importer() as conn:
        await conn.execute(
            "INSERT INTO nova_meta.config_assistant_threads (thread_id,user_name,title,"
            "learning_enabled,created_at,updated_at) VALUES ('legacy-t','alice','Old',false,"
            "NULL,NULL)")
        for message_id in ("legacy-1", "legacy-2"):  # a duplicated sequence number is kept
            await conn.execute(
                "INSERT INTO nova_meta.config_assistant_messages (message_id,thread_id,user_name,"
                "seq,role,content,created_at,feedback) VALUES (%s,'legacy-t','alice',0,'user',"
                "'old',NULL,'like')", (message_id,))
        await conn.execute(
            "INSERT INTO nova_meta.config_migration_sources (id,name,host,username,secret_ref) "
            "VALUES ('src-old','old','h','u','legacy/bare-name'),"
            "('src-old-2','old','h','u',NULL)")
        await conn.execute(
            "INSERT INTO nova_meta.config_business_policies (id,revision,definition) VALUES "
            "('default:aaaa',3,'{\"revision\":3}'),('default:bbbb',3,'{\"revision\":3}')")
        await conn.execute(
            "INSERT INTO nova_meta.usage_llm_functions (record_id,usage_id,recorded_at,"
            "function_name,status,request_count) VALUES (gen_random_uuid(),7,now(),'f','ok',1),"
            "(gen_random_uuid(),7,now(),'f','ok',1)")
    async with meta.transaction() as (repo, _):
        assert [m["message_id"] for m in await repo.list_messages("legacy-t")] == [
            "legacy-1", "legacy-2"]
        row, created = await repo.append_message("legacy-t", role="user", content="new")
        assert created and row["seq"] == 1
    async with meta.transaction("migration") as (repo, _):
        assert [s["id"] for s in await repo.get_source("old")] == ["src-old", "src-old-2"]
    with pytest.raises(MetadataConflict):  # an unreconciled source race is not picked
        async with meta.transaction("access", workload="agent") as (repo, _):
            await repo.current_business_policy()
    rows = await meta.admin("SELECT usage_id,provenance FROM nova_meta.usage_llm_functions")
    assert [(r["usage_id"], r["provenance"]) for r in rows] == [(7, "imported")] * 2
    audit = await meta.admin("SELECT count(*) AS n FROM nova_meta.audit_log "
                             "WHERE metadata_table LIKE 'config_%%'")
    assert audit[0]["n"] == 0


@asynccontextmanager
async def caller_runtime(meta, *, name="alice", role="ANALYST"):
    from app.core.metadata_runtime import install_metadata_db, uninstall_metadata_db
    from app.core.metadata_scope import acting_as

    database = MetadataDatabase(meta.environment.role_config("nova_meta_web"))
    await database.open(schema_version=len(load_migrations()), metadata_epoch=meta.epoch)
    install_metadata_db(database)
    user = session(name, active=role)
    try:
        async with acting_as(SecurityContext.from_session(user)):
            yield user
    finally:
        uninstall_metadata_db(database)
        await database.close()


async def test_preview_caller_reads_pg_and_refuses_another_conversation(meta):
    from app.modules.viz.studio_results import Locator, PreviewError, _message

    thread, answer = await thread_with_answer(meta)
    async with caller_runtime(meta) as user:
        steps, context, agent_id = await _message(
            Locator(thread["thread_id"], answer["message_id"], "c1"), user,
        )
        assert steps == [{"kind": "ui", "content_id": "c1"}]
        assert context["principal"] == "alice" and agent_id is None
    async with caller_runtime(meta, name="bob") as user:
        with pytest.raises(PreviewError):
            await _message(Locator(thread["thread_id"], answer["message_id"], "c1"), user)


async def test_query_history_caller_preserves_filters_stats_and_principal(meta):
    from app.modules.query.service import QueryService

    for name in ("alice", "bob"):
        async with meta.transaction(name=name) as (_, conn):
            await conn.execute(
                "INSERT INTO nova_meta.audit_log (event_type,status,sql_text,duration_ms,"
                "file_id,database_name) VALUES "
                "('query','SUCCESS','SELECT known',10,'file','sales'),"
                "('query','ERROR','SELECT broken',30,'file','sales')",
            )
    query = QueryService()
    async with caller_runtime(meta):
        result = await query.get_history(username="alice", file_id="file", limit=1)
        assert result["total"] == 2 and len(result["items"]) == 1
        assert result["items"][0]["user_name"] == "alice"
        assert (await query.get_history(username="bob"))["total"] == 0
        selected = await query.get_history(username="alice", status="success", search="known",
                                           database_name="sales", min_duration_ms=5)
        assert selected["total"] == 1
        stats = await query.get_history_stats(username="alice")
        assert stats == {"total": 2, "avg_duration_ms": 20.0, "error_count": 1,
                         "success_count": 1, "error_rate": 0.5}
        await meta.admin("UPDATE nova_meta.deployment_state SET maintenance=true")
        assert (await query.get_history(username="alice"))["total"] == 2
        await meta.admin("UPDATE nova_meta.deployment_state SET maintenance=false")
    async with caller_runtime(meta, name="admin", role="ACCOUNTADMIN"):
        assert (await query.get_history(username="bob"))["total"] == 2


async def test_task_browser_callers_read_pg_and_keep_bodies_private(meta, monkeypatch):
    from unittest.mock import AsyncMock

    from app.modules.explorer.repository import ExplorerRepository
    from app.modules.objects.service import ObjectService
    from app.modules.task_orchestration.metadata_repository import TaskMetadataRepository
    from tests.integration.test_metadata_tasks import task

    async with meta.transaction() as (repository, connection):
        store = TaskMetadataRepository(connection, repository.actor)
        await store.create_task(task(name="visible", schema_name="public"))
        await store.create_task(task(name="another_schema", schema_name="private"))
        await store.create_task(task(name="another_database", database_name="other"))
    objects = ObjectService()
    monkeypatch.setattr(objects._repo, "list_databases",
                        AsyncMock(return_value=[{"name": "sales"}]))
    async with caller_runtime(meta):
        explorer = await ExplorerRepository().list_tasks("sales")
        assert {row["name"] for row in explorer} == {"visible", "another_schema"}
        rows = await objects._schema_tasks("sales", "public", username="alice",
                                           encrypted_password="unused", role="ANALYST")
        assert [row["name"] for row in rows] == ["visible"]
        assert all("definition" not in row and "handler_config" not in row for row in rows)
        with pytest.raises(MetadataPermissionDenied):
            await objects._schema_tasks("sales", "public", username="bob",
                                         encrypted_password="unused", role="ANALYST")
        assert await objects._schema_tasks("hidden", "public", username="alice",
                                           encrypted_password="unused", role="ANALYST") == []


async def test_user_inventory_reads_last_login_from_pg(meta, monkeypatch):
    from unittest.mock import AsyncMock

    from app.modules.users.service import UserService

    async with meta.transaction(name="alice") as (_, connection):
        await connection.execute("INSERT INTO nova_meta.audit_log (event_type,status) "
                                 "VALUES ('login','SUCCESS')")

    class EngineObservation:
        statements = []

        def cursor(self, *args):
            return self

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def execute(self, sql):
            self.statements.append(sql)

        async def fetchall(self):
            if self.statements[-1] == "SHOW USERS":
                return [{"User": "'alice'@'%'"}]
            return []

        def close(self):
            pass

    engine = EngineObservation()
    users = UserService()
    monkeypatch.setattr(users, "_root_connect", AsyncMock(return_value=engine))
    monkeypatch.setattr(users, "get_user_properties", AsyncMock(return_value={}))
    monkeypatch.setattr(users, "get_user_default_roles",
                        AsyncMock(return_value={"roles": ["ANALYST"], "mode": "explicit"}))
    async with caller_runtime(meta, name="admin", role="ACCOUNTADMIN"):
        rows = await users.list_users()
    assert len(rows) == 1 and rows[0]["username"] == "alice"
    assert rows[0]["last_login"] is not None
    assert not any("AUDIT_LOG" in sql for sql in engine.statements)


def _access_service(meta, monkeypatch, *, refuse=None):
    """The Access Control service on the PG17 access workload, with its
    engine session faked: statements are recorded, and ``refuse`` (a
    substring) makes the engine refuse a statement."""
    from contextlib import asynccontextmanager as context
    from unittest.mock import AsyncMock

    from app.core.exceptions import LakeSpaceException
    from app.modules.access_control import service

    class Database:
        @context
        async def transaction(self, actor, read_only=False):
            async with meta.transaction(
                "access", name=actor.principal, role=actor.active_role,
            ) as pair:
                yield pair[1]

    sent: list[str] = []

    @context
    async def session(actor):
        yield object()

    async def execute(_session, statement):
        if refuse and refuse in statement:
            raise LakeSpaceException("LAKESPACE_PERMISSION_DENIED: refused")
        sent.append(statement)

    monkeypatch.setattr(service, "metadata_db", Database)
    monkeypatch.setattr(service, "_session", session)
    monkeypatch.setattr(service, "_execute", execute)
    monkeypatch.setattr(service, "_rows", AsyncMock(return_value=[]))
    rules = service.AccessControlService()
    monkeypatch.setattr(rules, "_audit_admin", AsyncMock())
    monkeypatch.setattr(rules, "role_inheritance", AsyncMock(return_value={
        "analyst": (), "sales": (), "sales_read": ()}))
    monkeypatch.setattr(rules, "role_privileges", AsyncMock(return_value=[]))
    monkeypatch.setattr(rules, "_columns", AsyncMock(return_value={
        "id": "BIGINT", "region_id": "BIGINT", "email": "VARCHAR"}))
    return rules, sent


async def test_row_conditions_share_one_recorded_policy_per_table(meta, monkeypatch):
    from app.modules.access_control.service import AccessControlError

    actor = SecurityContext.from_session(session("sara", active="SECURITYADMIN"))
    rules, sent = _access_service(meta, monkeypatch)
    target = dict(role="SALES", database="sales_db", table="orders")
    first = await rules.add_row_condition(actor, name="apac", condition="region_id IN (3)",
                                          **target)
    assert first["status"] == "ACTIVE"
    assert sent == [
        'CREATE OR REPLACE ROW ACCESS POLICY "sales_db"."lakespace_rows_orders" ON '
        '("id" BIGINT, "region_id" BIGINT) AS CASE WHEN CURRENT_ROLE() = "sales" THEN '
        '("region_id" IN (3)) ELSE TRUE END',
        'ALTER TABLE "sales_db"."orders" ADD ROW ACCESS POLICY '
        '"sales_db"."lakespace_rows_orders" ON ("id", "region_id")',
    ]
    sent.clear()
    await rules.add_row_condition(actor, name="small", condition="id IN (1, 2)", **target)
    # Attached once: the second condition only replaces the policy body.
    assert len(sent) == 1 and sent[0].startswith("CREATE OR REPLACE ROW ACCESS POLICY")
    assert '("region_id" IN (3)) AND ("id" IN (1, 2))' in sent[0]
    with pytest.raises(AccessControlError, match="already exists"):
        await rules.add_row_condition(actor, name="small", condition="id IN (5)", **target)
    with pytest.raises(AccessControlError, match="whole-number"):
        await rules.add_row_condition(actor, name="mail", condition="email IN (1)", **target)

    listed = await rules.list_rule_definitions(actor)
    assert sorted(rule["name"] for rule in listed if rule["policyType"] == 2) == [
        "apac", "small"]
    assert {rule["metadata_revision"] for rule in listed} == {first["metadata_revision"] + 2}


async def test_a_refused_condition_is_recorded_and_can_be_retried(meta, monkeypatch):
    actor = SecurityContext.from_session(session("sara", active="SECURITYADMIN"))
    rules, sent = _access_service(meta, monkeypatch, refuse="ADD ROW ACCESS POLICY")
    from app.modules.access_control.service import AccessControlError

    with pytest.raises(AccessControlError, match="cannot make"):
        await rules.add_row_condition(actor, name="apac", role="sales", database="sales_db",
                                      table="orders", condition="region_id IN (3)")
    rows = await meta.admin(
        "SELECT state FROM nova_meta.config_security_policies "
        "WHERE policy_name='lakespace/rows/default_catalog.sales_db.orders'")
    assert [row["state"] for row in rows] == ["ERROR"]
    rules, sent = _access_service(meta, monkeypatch)
    retried = await rules.add_row_condition(
        actor, name="apac", role="sales", database="sales_db", table="orders",
        condition="region_id IN (3)")
    assert retried["status"] == "ACTIVE" and len(sent) == 2


async def test_named_mask_preserves_exceptions_and_refuses_stale_edits(meta, monkeypatch):
    from app.modules.access_control import service
    from app.modules.access_control.schemas import NamedMaskRequest

    security = SecurityContext.from_session(session("sara", active="SECURITYADMIN"))
    rules, sent = _access_service(meta, monkeypatch)
    body = NamedMaskRequest(name="orders_email", database="sales_db", table="orders",
                            column="email", roles=["ANALYST", "SALES_READ"],
                            except_roles=["SALES_READ"], mask_type="MASK")
    await rules.save_named_mask(security, body)
    row, = [rule for rule in await rules.list_rule_definitions(security)
            if rule["policyType"] == 1]
    assert row["mask_definition"]["roles"] == ["analyst", "sales_read"]
    assert row["mask_definition"]["except_roles"] == ["sales_read"]
    assert row["dataMaskPolicyItems"][0]["roles"] == ["analyst"]
    assert sent[-1] == ('ALTER TABLE "sales_db"."orders" ALTER COLUMN "email" SET MASKING '
                        'POLICY "sales_db"."lakespace_mask_orders_email"')
    edit = body.model_copy(
        update={"except_roles": [], "expected_revision": row["metadata_revision"]},
    )
    await rules.save_named_mask(security, edit)
    assert 'IN ("analyst", "sales_read") THEN MASK_SHAPE("val")' in sent[-1]
    with pytest.raises(service.AccessControlError, match="changed"):
        await rules.save_named_mask(security, edit)
    assert len(sent) == 3


async def test_migration_cancel_is_role_scoped_audited_and_fences_next_database(meta):
    async with meta.transaction("migration") as (repo, _):
        for key in ("queued-cancel", "running-cancel"):
            await repo.create_job(job_id=key, operation="execute_batch", session_fingerprint="old",
                                  source="source", request={"databases": ["first", "second"]})
    for user, role in [("alice", "OPS_ADMIN"), ("bob", "ANALYST")]:
        async with meta.transaction("migration", name=user, role=role) as (repo, _):
            assert await repo.request_cancel("queued-cancel") is None
    async with meta.transaction("migration") as (repo, _):
        cancelled = await repo.request_cancel("queued-cancel")
        assert cancelled["status"] == "interrupted" and cancelled["error_code"] == "cancelled"
    worker = {"workload": "ingestion", "name": "worker", "service": True}
    async with meta.transaction("migration", **worker) as (repo, _):
        assert await repo.claim("queued-cancel") is None
        assert await repo.claim("running-cancel") == 1
        assert await repo.progress("running-cancel", generation=1, current_database="first",
                                   result={"results": []})
    async with meta.transaction("migration", name="admin", role="ACCOUNTADMIN") as (repo, _):
        running = await repo.request_cancel("running-cancel")
        assert running["status"] == "running" and running["current_database"] == "first"
    outcome = {"results": [{"database": "first", "status": "succeeded"}]}
    async with meta.transaction("migration", **worker) as (repo, _):
        assert await repo.progress("running-cancel", generation=1, current_database=None,
                                   result=outcome)
        assert not await repo.progress("running-cancel", generation=1, current_database="second",
                                       result=outcome)
        assert await repo.finish("running-cancel", generation=1, status="interrupted",
                                 result=outcome, error_code="cancelled")
    audit = await meta.admin(
        "SELECT user_name,active_role FROM nova_meta.audit_log WHERE action='MIGRATION_CANCEL' "
        "ORDER BY object_name",
    )
    assert [(r["user_name"], r["active_role"]) for r in audit] == [
        ("alice", "ANALYST"), ("admin", "ACCOUNTADMIN"),
    ]
