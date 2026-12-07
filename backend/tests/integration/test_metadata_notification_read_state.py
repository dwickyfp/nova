"""0088: the bell's read state and its feed queries, on the real PG17 fixture."""

from __future__ import annotations

import re
from uuid import uuid4

import pytest
import pytest_asyncio

from app.common.preferences import PreferenceChange
from app.core.metadata_db import MetadataPermissionDenied
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from app.modules.notifications import service
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_workspace_files import Files
from tests.integration.test_metadata_workspace_people import _Preferences, workspace
from tests.integration.test_metadata_workspaces import session

pytestmark = pytest.mark.metadata_pg
READ = '{"through":null,"ids":["share:1"]}'


@pytest_asyncio.fixture
async def files(environment):  # noqa: F811
    await environment.bootstrap()
    await migrate(environment.role_config("lakespace_meta_migrator"), app_version="d" * 40)
    epoch = str(uuid4())
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=false", (epoch,),
    )
    return Files(environment, epoch)


async def test_the_read_state_is_the_callers_own(files):
    async with files.transaction(session(), repository=_Preferences) as (prefs, _):
        await prefs.change("workspace-alice", {service.READ_KEY: PreferenceChange(0, READ)})
        assert (await prefs.read("workspace-alice", [service.READ_KEY]))[service.READ_KEY].value \
            == READ
    bob = session("workspace-bob")
    async with files.transaction(bob, repository=_Preferences) as (prefs, _):
        assert await prefs.read("workspace-alice", [service.READ_KEY]) == {}
    with pytest.raises(MetadataPermissionDenied):
        async with files.transaction(bob, repository=_Preferences) as (prefs, _):
            await prefs.change("workspace-alice", {service.READ_KEY: PreferenceChange(0, "{}")})


async def test_the_feed_reads_only_what_the_caller_may_see(files):
    """Both feed queries run as the web workload; row security picks the rows."""
    space = await workspace(files, users={"workspace-bob": "edit"})
    bob = session("workspace-bob")
    async with files.transaction(bob, read_only=True) as (_, conn):
        rows = await (await conn.execute(
            service._SHARES, ("workspace-bob", "workspace-bob", 30))).fetchall()
        tasks = await (await conn.execute(service._TASKS, (["ANALYST"], 30))).fetchall()
    assert tasks == []
    [share] = [service._share_item(dict(row)) for row in rows]
    assert share.title == "workspace-alice shared Team files with you. You can edit."
    assert share.detail is None
    assert share.target_id == space
    # A share the caller made is not news to them, and a non-member reads no event.
    async with files.transaction(session(), read_only=True) as (_, conn):
        assert await (await conn.execute(
            service._SHARES, ("workspace-bob", "workspace-alice", 30))).fetchall() == []
    async with files.transaction(session("workspace-carol"), read_only=True) as (_, conn):
        assert await (await conn.execute(
            service._SHARES, ("workspace-bob", "workspace-carol", 30))).fetchall() == []


async def test_the_migration_reverts_in_maintenance_keeping_rows_and_reapplies(
    environment, tmp_path,  # noqa: F811
):
    (tmp_path / "rollback").mkdir()
    for path in sorted(MIGRATION_DIRECTORY.glob("*.sql")):
        (tmp_path / path.name).write_bytes(path.read_bytes())
    for path in (MIGRATION_DIRECTORY / "rollback").glob("*.sql"):
        (tmp_path / "rollback" / path.name).write_bytes(path.read_bytes())
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=tmp_path)
    epoch = str(uuid4())
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=false", (epoch,))
    fixture = Files(environment, epoch)
    async with fixture.transaction(session(), repository=_Preferences) as (prefs, _):
        await prefs.change("workspace-alice", {service.READ_KEY: PreferenceChange(0, READ)})

    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    latest = len(load_migrations(tmp_path))
    for version in range(latest, 88, -1):
        await revert(migrator, version=version, directory=tmp_path)
    assert (await revert(migrator, version=88, directory=tmp_path)).schema_version == 87
    cursor = await environment.admin.execute(
        "SELECT lakespace_meta.preference_is_personal('notifications.read') AS read,"
        "lakespace_meta.preference_is_personal('home.pins') AS pins")
    assert await cursor.fetchall() == [{"read": False, "pins": True}]
    cursor = await environment.admin.execute(
        "SELECT pref_value FROM lakespace_meta.config_user_preferences "
        "WHERE user_name='workspace-alice' AND pref_key=%s", (service.READ_KEY,))
    assert await cursor.fetchall() == [{"pref_value": READ}]
    assert (await migrate(migrator, app_version="d" * 40, directory=tmp_path)).applied_versions \
        == tuple(range(88, latest + 1))
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    async with fixture.transaction(session(), repository=_Preferences) as (prefs, _):
        assert (await prefs.read("workspace-alice", [service.READ_KEY]))[service.READ_KEY].value \
            == READ


def test_the_reversal_restores_the_0070_allowlist():
    [migration] = [m for m in load_migrations() if m.name.startswith("0088_")]
    [previous] = [m for m in load_migrations() if m.name.startswith("0083_")]
    reversal = (MIGRATION_DIRECTORY / "rollback" / migration.name).read_text()

    def allowlist(sql: str) -> str:
        match = re.search(
            r"FUNCTION lakespace_meta\.preference_is_personal\(key text\).*?\$body\$(.*?)\$body\$",
            sql, re.S)
        assert match
        return match[1]

    assert allowlist(reversal) == allowlist(previous.statement)
    assert "'notifications.read'" in allowlist(migration.statement)
