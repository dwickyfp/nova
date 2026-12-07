"""0081: workspace shares with people, version editors and pinned tabs on the real PG fixture."""

from __future__ import annotations

import re
from contextlib import asynccontextmanager
from uuid import uuid4

import pytest
import pytest_asyncio

from app.common.preferences import PreferenceChange, PreferenceRepository
from app.core.metadata_db import (
    MetadataIntegrityViolation,
    MetadataPermissionDenied,
    MetadataSchemaMismatch,
)
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from app.modules.workspaces.metadata_sharing import WorkspaceSharingRepository
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_workspace_files import Files, create_file, key
from tests.integration.test_metadata_workspaces import session

pytestmark = pytest.mark.metadata_pg
SHA = "a" * 64


@pytest_asyncio.fixture
async def files(environment):  # noqa: F811
    await environment.bootstrap()
    await migrate(environment.role_config("lakespace_meta_migrator"), app_version="d" * 40)
    epoch = str(uuid4())
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=false", (epoch,),
    )
    return Files(environment, epoch)


def sharing(files, user=None):
    return files.transaction(user, repository=WorkspaceSharingRepository)


async def workspace(files, roles=None, users=None):
    async with sharing(files) as (repo, _):
        space = await repo.create("Team files")
        await repo.replace_shares(space["id"], roles or {}, users=users or {},
                                  expected_revision=1)
    return space["id"]


async def test_a_person_share_follows_the_principal_not_their_roles(files):
    space = await workspace(files, roles={"TEAM": "view"}, users={"workspace-bob": "edit"})
    # Bob sees it through his user share whichever role is active, and edits.
    for active in ("OTHER", "TEAM"):
        bob = session("workspace-bob", active=active)
        async with sharing(files, bob) as (repo, _):
            assert (await repo.get(space))["permission"] == "edit"
            shares = await repo.shares(space)
    assert [(s["kind"], s["role"], s["user"], s["permission"]) for s in shares] == [
        ("role", "TEAM", None, "view"), ("user", None, "workspace-bob", "edit")]
    # Carol with TEAM gets the role's view; Dave without a share gets nothing.
    async with sharing(files, session("workspace-carol", active="TEAM")) as (repo, _):
        assert (await repo.get(space))["permission"] == "view"
    async with sharing(files, session("workspace-dave", active="TEAM2")) as (repo, _):
        assert await repo.get(space) is None
        assert await repo.shares(space) == []
    # A user share does not apply to a role that happens to carry the same name.
    async with sharing(files, session("workspace-erin", active="workspace-bob")) as (repo, _):
        assert await repo.get(space) is None


async def test_a_user_share_opens_the_workspace_files_to_that_person_only(files):
    space = await workspace(files, users={"workspace-bob": "view"})
    namespace = "~ws/" + space
    entry = await create_file(files, namespace=namespace)
    async with files.transaction(session("workspace-bob", active="OTHER")) as (repo, _):
        assert [e["id"] for e in await repo.list_entries(namespace)] == [entry["id"]]
        with pytest.raises(MetadataPermissionDenied):
            await repo.update_file(namespace, entry["id"], expected_revision=1,
                                   object_key=key("y"), size_bytes=1, etag="e2",
                                   content_sha256=SHA)
    async with files.transaction(session("workspace-carol", active="OTHER")) as (repo, _):
        assert await repo.list_entries(namespace) == []


async def test_people_and_roles_are_replaced_together_with_tombstones_and_audit(files):
    space = await workspace(files, roles={"TEAM": "view"}, users={"workspace-bob": "edit"})
    async with sharing(files) as (repo, _):
        await repo.replace_shares(space, {"TEAM": "edit"}, users={"workspace-carol": "view"},
                                  expected_revision=2)
    rows = await files.admin(
        "SELECT principal_kind,role_name,permission,is_deleted,metadata_revision,granted_by "
        "FROM lakespace_meta.config_workspace_shares WHERE workspace_id=%s "
        "ORDER BY principal_kind,role_name", (space,))
    assert [tuple(r.values()) for r in rows] == [
        ("role", "TEAM", "edit", False, 2, "workspace-alice"),
        ("user", "workspace-bob", "edit", True, 2, "workspace-alice"),
        ("user", "workspace-carol", "view", False, 1, "workspace-alice")]
    events = await files.admin(
        "SELECT object_name,metadata_key,action FROM lakespace_meta.audit_log "
        "WHERE metadata_table='config_workspace_shares' ORDER BY log_id")
    assert [(e["object_name"], e["action"]) for e in events] == [
        (f"{space}/TEAM", "CREATE"), (f"{space}/user:workspace-bob", "CREATE"),
        (f"{space}/user:workspace-bob", "DELETE"), (f"{space}/TEAM", "UPDATE"),
        (f"{space}/user:workspace-carol", "CREATE")]
    assert events[1]["metadata_key"] == {
        "workspace_id": space, "principal_kind": "user", "role_name": "workspace-bob"}
    # Bob's access ends with the tombstone.
    async with sharing(files, session("workspace-bob", active="OTHER")) as (repo, _):
        assert await repo.get(space) is None


async def test_the_owner_and_malformed_people_are_refused(files):
    space = await workspace(files)
    async with sharing(files) as (repo, _):
        for users in ({"workspace-alice": "view"}, {" bob": "view"}, {"bob": "admin"}):
            with pytest.raises(ValueError):
                await repo.replace_shares(space, {}, users=users, expected_revision=2)
        assert (await repo.get(space))["metadata_revision"] == 2
    # The database refuses an owner share and a kind change even from a raw statement.
    with pytest.raises(MetadataIntegrityViolation):
        async with sharing(files) as (_, conn):
            await conn.execute(
                "INSERT INTO lakespace_meta.config_workspace_shares "
                "(workspace_id,principal_kind,role_name,permission) "
                "VALUES (%s,'user','workspace-alice','view')", (space,))
    with pytest.raises(MetadataIntegrityViolation):
        async with sharing(files) as (_, conn):
            await conn.execute(
                "INSERT INTO lakespace_meta.config_workspace_shares "
                "(workspace_id,principal_kind,role_name,permission) "
                "VALUES (%s,'group','team','view')", (space,))
    space = await workspace(files, users={"workspace-bob": "view"})
    with pytest.raises(MetadataPermissionDenied):
        async with sharing(files) as (_, conn):
            await conn.execute(
                "UPDATE lakespace_meta.config_workspace_shares SET principal_kind='role',"
                "metadata_revision=metadata_revision+1 WHERE workspace_id=%s", (space,))
    # Someone with edit through a user share cannot change who it is shared with.
    with pytest.raises(MetadataPermissionDenied):
        async with sharing(files, session("workspace-bob", active="OTHER")) as (repo, _):
            await repo.replace_shares(space, {}, users={"workspace-carol": "edit"},
                                      expected_revision=2)


async def test_a_version_records_the_editor_and_role_from_the_actor_context(files):
    space = await workspace(files, users={"workspace-bob": "edit"})
    namespace = "~ws/" + space
    entry = await create_file(files, namespace=namespace)
    bob = session("workspace-bob", active="SALES_READ")
    async with files.transaction(bob) as (repo, _):
        reserved = await repo.reserve_version(namespace, entry["id"],
                                              object_key_for=lambda n: key(f"v{n}"))
        published = await repo.publish_version(namespace, reserved["id"], size_bytes=3,
                                               etag="e1", content_sha256=SHA)
    assert (reserved["edited_by"], reserved["edited_role"]) == ("workspace-bob", "SALES_READ")
    assert (published["edited_by"], published["edited_role"]) == ("workspace-bob", "SALES_READ")
    async with files.transaction() as (repo, _):
        [listed] = await repo.list_versions(namespace, entry["id"])
        assert listed["edited_by"] == "workspace-bob"
    # A caller can neither claim another editor nor rewrite a recorded one.
    with pytest.raises(MetadataPermissionDenied):
        async with files.transaction(bob) as (_, conn):
            await conn.execute(
                "INSERT INTO lakespace_meta.config_workspace_file_versions "
                "(id,entry_id,user_name,version,object_key,edited_by) "
                "VALUES (%s,%s,%s,2,'k','workspace-alice')",
                (str(uuid4()), entry["id"], namespace))
    with pytest.raises(MetadataPermissionDenied):
        async with files.transaction(bob) as (_, conn):
            await conn.execute(
                "UPDATE lakespace_meta.config_workspace_file_versions SET edited_by='x' "
                "WHERE id=%s", (reserved["id"],))


async def test_pinned_tabs_are_a_personal_preference(files):
    alice = session()
    async with files.transaction(alice, repository=_Preferences) as (prefs, _):
        await prefs.change("workspace-alice", {
            "workspace.pinned_tabs": PreferenceChange(0, '["a","b"]')})
        stored = await prefs.read("workspace-alice", ["workspace.pinned_tabs"])
        assert stored["workspace.pinned_tabs"].value == '["a","b"]'
    async with files.transaction(session("workspace-bob"), repository=_Preferences) as (prefs, _):
        assert await prefs.read("workspace-alice", ["workspace.pinned_tabs"]) == {}


async def set_preferred_name(files, name, value):
    async with files.transaction(session(name), repository=_Preferences) as (prefs, _):
        await prefs.change(name, {"studio.preferred_name": PreferenceChange(0, value)})


async def test_members_see_each_others_preferred_names_and_no_one_else_does(files):
    await set_preferred_name(files, "workspace-alice", "Alice A.")
    await set_preferred_name(files, "workspace-bob", "Bob B.")
    await set_preferred_name(files, "workspace-carol", "Carol C.")
    await set_preferred_name(files, "workspace-dave", "Dave D.")
    space = await workspace(files, roles={"TEAM": "edit"}, users={"workspace-bob": "view"})
    namespace = "~ws/" + space
    # Dave edits through the TEAM role, so he appears in the workspace history.
    entry = await create_file(files, namespace=namespace)
    dave = session("workspace-dave", active="TEAM")
    async with files.transaction(dave) as (repo, _):
        await repo.reserve_version(namespace, entry["id"], object_key_for=lambda n: key(f"d{n}"))
    expected = {"workspace-alice": "Alice A.", "workspace-bob": "Bob B.",
                "workspace-dave": "Dave D."}
    for member in (session(), session("workspace-bob", active="OTHER"), dave):
        async with sharing(files, member) as (repo, _):
            assert await repo.member_names(space) == expected
    # Carol is not a member: no names, and Carol's own name is never listed.
    async with sharing(files, session("workspace-carol", active="OTHER")) as (repo, conn):
        assert await repo.member_names(space) == {}
        # Nor can she, or a member, read another person's preferences directly.
        cursor = await conn.execute(
            "SELECT user_name FROM lakespace_meta.config_user_preferences "
            "WHERE pref_key='studio.preferred_name' AND user_name<>'workspace-carol'")
        assert await cursor.fetchall() == []
    async with sharing(files) as (_, conn):
        cursor = await conn.execute(
            "SELECT user_name FROM lakespace_meta.config_user_preferences WHERE user_name<>%s",
            ("workspace-alice",))
        assert await cursor.fetchall() == []
    # Other workloads cannot call the function at all.
    with pytest.raises(MetadataPermissionDenied):
        async with files.transaction(session(), workload="query") as (_, conn):
            await conn.execute("SELECT * FROM lakespace_meta.workspace_member_names(%s)", (space,))


async def test_the_event_feed_records_renames_and_access_changes_for_members_only(files):
    space = await workspace(files, roles={"FINANCE": "edit"})
    namespace = "~ws/" + space
    entry = await create_file(files, namespace=namespace, name="q3_margin.sql")
    async with files.transaction(session("workspace-bob", active="FINANCE")) as (repo, _):
        await repo.move(namespace, entry["id"], expected_revision=1, new_parent_path="",
                        new_name="margin_by_plan.sql")
    async with sharing(files) as (repo, _):
        await repo.replace_shares(space, {"FINANCE": "view"}, expected_revision=2)
    async with files.transaction(session("workspace-bob", active="FINANCE")) as (repo, _):
        events = await repo.events(namespace)
        only_file = await repo.events(namespace, entry_id=entry["id"])
    assert [(e["event_type"], e["actor"], e["actor_role"]) for e in events] == [
        ("access", "workspace-alice", "ANALYST"), ("renamed", "workspace-bob", "FINANCE"),
        ("created", "workspace-alice", "ANALYST"), ("shared", "workspace-alice", "ANALYST")]
    assert events[0]["detail"] == {"kind": "role", "principal": "FINANCE",
                                   "permission": "view", "from": "edit"}
    assert events[1]["detail"]["from"] == "q3_margin.sql"
    assert events[1]["detail"]["name"] == "margin_by_plan.sql"
    assert [e["event_type"] for e in only_file] == ["renamed", "created"]
    # A non-member reads nothing, and nobody writes or rewrites the feed directly.
    async with files.transaction(session("workspace-carol", active="OTHER")) as (repo, _):
        assert await repo.events(namespace) == []
    for statement in (
        "INSERT INTO lakespace_meta.config_workspace_events (namespace,event_type,actor) "
        "VALUES ('~ws/" + space + "','renamed','workspace-alice')",
        "UPDATE lakespace_meta.config_workspace_events SET actor='x'",
        "DELETE FROM lakespace_meta.config_workspace_events",
    ):
        with pytest.raises(MetadataPermissionDenied):
            async with files.transaction() as (_, conn):
                await conn.execute(statement)
    with pytest.raises(MetadataPermissionDenied):
        async with files.transaction(session(), workload="query") as (_, conn):
            await conn.execute("SELECT * FROM lakespace_meta.config_workspace_events")


async def test_a_version_records_an_accepted_astro_edit(files):
    entry = await create_file(files)
    async with files.transaction() as (repo, _):
        await repo.mark_astro_edit()
        astro = await repo.reserve_version(ALICE_NS, entry["id"],
                                           object_key_for=lambda n: key(f"a{n}"))
    async with files.transaction() as (repo, _):
        person = await repo.reserve_version(ALICE_NS, entry["id"],
                                            object_key_for=lambda n: key(f"p{n}"))
    assert (astro["edit_source"], person["edit_source"]) == ("astro", "person")
    assert astro["edited_by"] == "workspace-alice"
    with pytest.raises(MetadataPermissionDenied):
        async with files.transaction() as (_, conn):
            await conn.execute(
                "UPDATE lakespace_meta.config_workspace_file_versions SET edit_source='person',"
                "metadata_revision=metadata_revision+1 WHERE id=%s", (astro["id"],))


ALICE_NS = "workspace-alice"


class _Preferences:
    """Binds the preference repository like the workspace repositories in Files."""

    @staticmethod
    def bind(connection, _user):
        @asynccontextmanager
        async def bound():
            yield PreferenceRepository(connection)

        return bound()


async def test_the_migration_reverts_in_maintenance_and_reapplies(environment, tmp_path):  # noqa: F811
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
    space = await workspace(fixture, roles={"TEAM": "view"}, users={"workspace-bob": "edit"})

    async def inspect(sql, params=()):
        cursor = await environment.admin.execute(sql, params)
        return await cursor.fetchall()

    with pytest.raises(MetadataSchemaMismatch):
        await revert(migrator, version=81, directory=tmp_path)  # not in maintenance
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    # Later migrations revert first: only the latest applied one can be reverted.
    latest = len(load_migrations(tmp_path))
    for version in range(latest, 81, -1):
        assert (await revert(migrator, version=version, directory=tmp_path)).schema_version \
            == version - 1
    assert (await revert(migrator, version=81, directory=tmp_path)).schema_version == 80
    assert await inspect(
        "SELECT role_name,permission FROM lakespace_meta.config_workspace_shares "
        "WHERE workspace_id=%s", (space,)) == [{"role_name": "TEAM", "permission": "view"}]
    assert await inspect(
        "SELECT count(*) AS n FROM information_schema.columns WHERE table_schema='lakespace_meta' "
        "AND column_name IN ('principal_kind','edited_by','edited_role','edit_source')") == [
        {"n": 0}]
    assert await inspect(
        "SELECT to_regclass('lakespace_meta.config_workspace_events') AS events,"
        "to_regprocedure('lakespace_meta.workspace_member_names(text)') AS names") == [
        {"events": None, "names": None}]
    assert await inspect(
        "SELECT lakespace_meta.preference_is_personal('workspace.pinned_tabs') AS pinned") == [
        {"pinned": False}]
    # The grant and revocation history of the removed person share stays.
    assert await inspect(
        "SELECT count(*) AS n FROM lakespace_meta.audit_log WHERE object_name=%s",
        (f"{space}/user:workspace-bob",)) == [{"n": 1}]
    assert (await migrate(migrator, app_version="d" * 40, directory=tmp_path)).applied_versions \
        == tuple(range(81, latest + 1))
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    async with sharing(fixture, session("workspace-carol", active="TEAM")) as (repo, _):
        assert (await repo.get(space))["permission"] == "view"


def test_the_reversal_restores_every_function_the_migration_replaces():
    [migration] = [m for m in load_migrations() if m.name.startswith("0081_")]
    reversal = (MIGRATION_DIRECTORY / "rollback" / migration.name).read_text()
    replaced = set(re.findall(
        r"CREATE OR REPLACE FUNCTION (lakespace_meta\.[a-z_]+)", migration.statement))
    restored = set(re.findall(
        r"CREATE OR REPLACE FUNCTION (lakespace_meta\.[a-z_]+)", reversal))
    assert replaced and replaced == restored
