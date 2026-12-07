"""0083: Home pins and layout are personal preferences, on the real PG17 fixture."""

from __future__ import annotations

import re
from uuid import uuid4

import pytest
import pytest_asyncio

from app.common.preferences import PreferenceChange
from app.core.metadata_db import MetadataPermissionDenied, MetadataSchemaMismatch
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_workspace_files import Files
from tests.integration.test_metadata_workspace_people import _Preferences
from tests.integration.test_metadata_workspaces import session

pytestmark = pytest.mark.metadata_pg
HOME_KEYS = ("home.pins", "home.layout")
PINS = '{"items":[{"kind":"dashboard","id":"d1"}]}'


@pytest_asyncio.fixture
async def files(environment):  # noqa: F811
    await environment.bootstrap()
    await migrate(environment.role_config("lakespace_meta_migrator"), app_version="d" * 40)
    epoch = str(uuid4())
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=false", (epoch,),
    )
    return Files(environment, epoch)


async def test_home_keys_are_the_callers_own(files):
    async with files.transaction(session(), repository=_Preferences) as (prefs, _):
        await prefs.change("workspace-alice", {
            key: PreferenceChange(0, PINS) for key in HOME_KEYS})
        stored = await prefs.read("workspace-alice", list(HOME_KEYS))
        assert {key: stored[key].value for key in HOME_KEYS} == dict.fromkeys(HOME_KEYS, PINS)
    # Another person reads nothing and cannot write the first person's rows.
    bob = session("workspace-bob")
    async with files.transaction(bob, repository=_Preferences) as (prefs, _):
        assert await prefs.read("workspace-alice", list(HOME_KEYS)) == {}
    with pytest.raises(MetadataPermissionDenied):
        async with files.transaction(bob, repository=_Preferences) as (prefs, _):
            await prefs.change("workspace-alice", {"home.pins": PreferenceChange(0, "{}")})


async def test_only_the_web_workload_writes_home_keys(files):
    with pytest.raises(MetadataPermissionDenied):
        async with files.transaction(session(), workload="query",
                                     repository=_Preferences) as (prefs, _):
            await prefs.change("workspace-alice", {"home.layout": PreferenceChange(0, "{}")})


async def test_an_unreviewed_home_key_stays_refused(files):
    with pytest.raises(MetadataPermissionDenied):
        async with files.transaction(session(), repository=_Preferences) as (prefs, _):
            await prefs.change("workspace-alice", {"home.other": PreferenceChange(0, "{}")})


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
        await prefs.change("workspace-alice", {"home.pins": PreferenceChange(0, PINS)})

    async def inspect(sql, params=()):
        cursor = await environment.admin.execute(sql, params)
        return await cursor.fetchall()

    with pytest.raises(MetadataSchemaMismatch):
        await revert(migrator, version=83, directory=tmp_path)  # not in maintenance
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    latest = len(load_migrations(tmp_path))
    for version in range(latest, 83, -1):
        assert (await revert(migrator, version=version, directory=tmp_path)).schema_version \
            == version - 1
    assert (await revert(migrator, version=83, directory=tmp_path)).schema_version == 82
    assert await inspect(
        "SELECT lakespace_meta.preference_is_personal('home.pins') AS pins,"
        "lakespace_meta.preference_is_personal('home.layout') AS layout,"
        "lakespace_meta.preference_is_personal('workspace.pinned_tabs') AS tabs") == [
        {"pins": False, "layout": False, "tabs": True}]
    # The stored pin is kept, out of reach of runtime identities until reapplied.
    assert await inspect(
        "SELECT pref_value FROM lakespace_meta.config_user_preferences "
        "WHERE user_name='workspace-alice' AND pref_key='home.pins'") == [{"pref_value": PINS}]
    assert (await migrate(migrator, app_version="d" * 40, directory=tmp_path)).applied_versions \
        == tuple(range(83, latest + 1))
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    async with fixture.transaction(session(), repository=_Preferences) as (prefs, _):
        assert (await prefs.read("workspace-alice", ["home.pins"]))["home.pins"].value == PINS


def test_the_reversal_restores_the_0068_allowlist():
    [migration] = [m for m in load_migrations() if m.name.startswith("0083_")]
    [previous] = [m for m in load_migrations() if m.name.startswith("0081_")]
    reversal = (MIGRATION_DIRECTORY / "rollback" / migration.name).read_text()

    def allowlist(sql: str) -> str:
        match = re.search(
            r"FUNCTION lakespace_meta\.preference_is_personal\(key text\).*?\$body\$(.*?)\$body\$",
            sql, re.S)
        assert match
        return match[1]

    assert allowlist(reversal) == allowlist(previous.statement)
    assert all(f"'{key}'" in allowlist(migration.statement) for key in HOME_KEYS)
