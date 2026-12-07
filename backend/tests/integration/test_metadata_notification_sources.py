"""0092 on the real PG17 fixture: the bell's per-user sources and the sidebar layout key.

Each source is read as the web workload for one person; row security and the
query together pick that person's events, and another person's never appear.
"""

from __future__ import annotations

import re
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import psycopg
import pytest
from psycopg.types.json import Jsonb

from app.common.preferences import PreferenceChange
from app.core.metadata_db import MetadataPermissionDenied
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from app.modules.navigation import service as navigation
from app.modules.notifications import service
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_notification_read_state import files  # noqa: F401
from tests.integration.test_metadata_viz import viz  # noqa: F401
from tests.integration.test_metadata_viz_comments import person, shared
from tests.integration.test_metadata_workspace_people import _Preferences
from tests.integration.test_metadata_workspaces import session

pytestmark = pytest.mark.metadata_pg
BOB = "workspace-bob"
CAROL = "workspace-carol"


@asynccontextmanager
async def importer(files):  # noqa: F811
    """Rows as an import writes them: the schema owner, in maintenance."""
    env = files.environment
    await env.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    try:
        async with await psycopg.AsyncConnection.connect(
            env.role_config("lakespace_meta_migrator").dsn, autocommit=True,
        ) as conn, conn.transaction():
            await conn.execute("SET LOCAL ROLE lakespace_meta_owner")
            yield conn
    finally:
        await env.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=false")


async def rows(files, user, query, params):  # noqa: F811
    async with files.transaction(user, read_only=True) as (_, conn):
        return [dict(row) for row in await (await conn.execute(query, params)).fetchall()]


def alert(alert_id, status="open", title="Refund rate rose in Surabaya"):
    return Jsonb({"id": alert_id, "title": title, "severity": "critical", "status": status})


async def test_alerts_are_the_owners_open_ones_in_the_active_role(files):  # noqa: F811
    now = datetime.now(UTC)
    async with importer(files) as conn:
        for alert_id, revision, owner, role, status, days in [
            ("a-open", 1, BOB, "ANALYST", "open", 1),
            ("a-closed", 1, BOB, "ANALYST", "open", 2),
            ("a-closed", 2, BOB, "ANALYST", "resolved", 1),
            ("a-old", 1, BOB, "ANALYST", "open", 9),
            ("a-finance", 1, BOB, "FINANCE", "open", 1),
            ("a-carol", 1, CAROL, "ANALYST", "open", 1),
        ]:
            await conn.execute(
                "INSERT INTO lakespace_meta.config_intelligence_news (id,revision,operation_id,"
                "principal,active_role,security_context_version,payload,created_at) "
                "VALUES (%s,%s,%s,%s,%s,5,%s,%s)",
                (alert_id, revision, f"op-{alert_id}-{revision}", owner, role,
                 alert(alert_id, status), now - timedelta(days=days)))
    found = await rows(files, session(BOB), service._ALERTS, (BOB, 30))
    assert [row["id"] for row in found] == ["a-open"]
    item = service._alert_item(found[0])
    assert (item.kind, item.title, item.source, item.detail) == (
        "health", "Refund rate rose in Surabaya", "Monitor alerts", "critical")
    # Bob in FINANCE sees the FINANCE alert only; nobody reads Carol's by naming her.
    finance = await rows(files, session(BOB, active="FINANCE"), service._ALERTS, (BOB, 30))
    assert [row["id"] for row in finance] == ["a-finance"]
    assert await rows(files, session(BOB), service._ALERTS, (CAROL, 30)) == []


async def test_access_changes_name_only_their_member(files):  # noqa: F811
    admin = session("sec-admin", active="SECURITY_ADMIN")
    async with files.transaction(admin) as (_, conn):
        for action, member in [("GRANT_ROLE", f"FINANCE:{BOB}"), ("REVOKE_ROLE", f"SALES:{BOB}"),
                               ("GRANT_ROLE", f"FINANCE:{CAROL}"),
                               ("GRANT_ROLE", f"FINANCE:{BOB}by")]:
            await conn.execute(
                "INSERT INTO lakespace_meta.audit_log (event_type,action,object_type,object_name,"
                "status) VALUES ('security_admin',%s,'ROLE_MEMBERSHIP',%s,'SUCCESS')",
                (action, member))
        await conn.execute(
            "INSERT INTO lakespace_meta.audit_log "
            "(event_type,action,object_type,object_name,status) "
            "VALUES ('query','SELECT','TABLE','sales.orders','SUCCESS')")
    found = await rows(files, session(BOB), service._ACCESS, (BOB, BOB, 30))
    titles = sorted(service._access_item(row).title for row in found)
    assert titles == ["sec-admin granted you FINANCE", "sec-admin removed SALES from you"]
    # Bob reads none of the administrator's other audit rows, nor Carol's grant.
    async with files.transaction(session(BOB), read_only=True) as (_, conn):
        cursor = await conn.execute(
            "SELECT object_name FROM lakespace_meta.audit_log WHERE user_name='sec-admin' "
            "ORDER BY object_name")
        assert [row["object_name"] for row in await cursor.fetchall()] == [
            f"FINANCE:{BOB}", f"SALES:{BOB}"]
    assert await rows(files, session(BOB), service._ACCESS, (CAROL, BOB, 30)) == []
    # A change the person made to their own roles is not news to them.
    assert await rows(files, admin, service._ACCESS, ("sec-admin", "sec-admin", 30)) == []


async def test_studio_runs_are_the_starters_long_or_failed_ones(files):  # noqa: F811
    now = datetime.now(UTC)
    async with importer(files) as conn:
        for run_id, owner, role, status, seconds in [
            ("r-long", BOB, "ANALYST", "completed", 300),
            ("r-quick", BOB, "ANALYST", "completed", 10),
            ("r-failed", BOB, "ANALYST", "failed", 5),
            ("r-running", BOB, "ANALYST", "running", 900),
            ("r-other-role", BOB, "FINANCE", "failed", 5),
            ("r-carol", CAROL, "ANALYST", "failed", 5),
        ]:
            start = now - timedelta(hours=2)
            await conn.execute(
                "INSERT INTO lakespace_meta.config_agent_runs "
                "(run_id,owner_name,agent_id,thread_id,"
                "role_name,status,last_sequence,started_at,updated_at) "
                "VALUES (%s,%s,'astro','t-1',%s,%s,0,%s,%s)",
                (run_id, owner, role, status, start, start + timedelta(seconds=seconds)))
    found = await rows(files, session(BOB), service._RUNS, (BOB, ["ANALYST"], 30))
    assert sorted(row["run_id"] for row in found) == ["r-failed", "r-long"]
    titles = sorted(service._run_item(row).title for row in found)
    assert titles == ["Astro could not finish your question", "Astro finished your question"]
    assert await rows(files, session(BOB), service._RUNS, (CAROL, ["ANALYST"], 30)) == []


async def test_mentions_come_from_dashboards_the_reader_may_view(viz):  # noqa: F811
    board = await shared(viz, {"carol": ["view", "comment"], "bob": ["view"]})
    async with viz.transaction(person("carol")) as (repository, _):
        for text in ["@bob can you check the Bandung dip?", "Thanks @bob.", "cc @bobby",
                     "mail bob@example.com", "@carol note to self", "@mallory see this",
                     "@owner please publish"]:
            await repository.add_comment(board, uuid4(), text,
                                         page_id=None, widget_id=None)

    async def mentions(name):
        async with viz.transaction(person(name)) as (_, conn):
            cursor = await conn.execute(
                service._MENTIONS, (name, service.mention_pattern(name), 30))
            return [dict(row) for row in await cursor.fetchall()]

    found = await mentions("bob")
    assert len(found) == 2 and {row["author"] for row in found} == {"carol"}
    item = service._mention_item(found[0])
    # A viewer reads only published revisions; this draft's title stays hidden from Bob.
    assert (item.kind, item.source, item.title) == (
        "mention", "Dashboard", "carol mentioned you on a dashboard")
    [owner] = await mentions("owner")
    assert service._mention_item(owner).title == "carol mentioned you on Weekly sales"
    # Carol's own note is not news to her, and Mallory cannot view the dashboard.
    assert await mentions("carol") == []
    assert await mentions("mallory") == []


async def test_the_migration_reverts_and_reapplies(environment, tmp_path):  # noqa: F811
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
    for version in range(latest, 92, -1):
        await revert(migrator, version=version, directory=tmp_path)
    assert (await revert(migrator, version=92, directory=tmp_path)).schema_version == 91
    policies = "SELECT policyname FROM pg_policies WHERE tablename='audit_log' ORDER BY 1"
    personal = "SELECT lakespace_meta.preference_is_personal('sidebar.layout') AS sidebar"
    assert await (await environment.admin.execute(personal)).fetchall() == [{"sidebar": False}]
    assert "audit_role_member_read" not in [
        row["policyname"] for row in await (await environment.admin.execute(policies)).fetchall()]
    assert (await migrate(migrator, app_version="d" * 40, directory=tmp_path)).applied_versions \
        == tuple(range(92, latest + 1))
    assert "audit_role_member_read" in [
        row["policyname"] for row in await (await environment.admin.execute(policies)).fetchall()]
    assert await (await environment.admin.execute(personal)).fetchall() == [{"sidebar": True}]


async def test_the_sidebar_layout_is_the_callers_own(files):  # noqa: F811
    layout = '{"order":["develop"],"hidden":["ml"],"hidden_pages":["/connections"]}'
    async with files.transaction(session(), repository=_Preferences) as (prefs, _):
        await prefs.change("workspace-alice", {navigation.LAYOUT_KEY: PreferenceChange(0, layout)})
    async with files.transaction(session(BOB), repository=_Preferences) as (prefs, _):
        assert await prefs.read("workspace-alice", [navigation.LAYOUT_KEY]) == {}
    with pytest.raises(MetadataPermissionDenied):
        async with files.transaction(session(BOB), repository=_Preferences) as (prefs, _):
            await prefs.change("workspace-alice",
                               {navigation.LAYOUT_KEY: PreferenceChange(0, "{}")})


def test_the_reversal_restores_the_0075_allowlist():
    [migration] = [m for m in load_migrations() if m.name.startswith("0092_")]
    [previous] = [m for m in load_migrations() if m.name.startswith("0088_")]
    reversal = (MIGRATION_DIRECTORY / "rollback" / migration.name).read_text()

    def allowlist(sql: str) -> str:
        match = re.search(
            r"FUNCTION lakespace_meta\.preference_is_personal\(key text\).*?\$body\$(.*?)\$body\$",
            sql, re.S)
        assert match
        return match[1]

    assert allowlist(reversal) == allowlist(previous.statement)
    assert allowlist(migration.statement) == allowlist(previous.statement).replace(
        "'notifications.read'", "'notifications.read', 'sidebar.layout'")
