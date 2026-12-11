"""The app's service roles in the policy store on PG17 (0118, W5 R2):
syntax_analysis and ai_search exist and are built in on a fresh install and
after an upgrade, where a role of either name an administrator made first
keeps its inheritance; nobody drops or comments on them; the migration bumps
the store revision and writes no audit event; and its reversal leaves them as
ordinary roles an administrator may drop, then reapplies."""

from __future__ import annotations

from uuid import uuid4

import psycopg
import pytest

from app.core.metadata_db import MetadataPermissionDenied
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import ADMIN, SECURITY, store  # noqa: F401

pytestmark = pytest.mark.metadata_pg
# The prefix the policy store's objects had before migration 0130.
EARLIER = "nova_"  # rebrand-r8f: keep, rebrand-r8a: keep, rebrand-r8: keep

MIGRATION = 118
SERVICE_ROLES = ("ai_search", "syntax_analysis")


async def test_a_fresh_install_has_the_service_roles_built_in(store):  # noqa: F811
    roles = await store.roles()
    for name in SERVICE_ROLES:
        assert roles[name]["built_in"] and roles[name]["inherits"] == []
    assert await store.inspect(
        "SELECT count(*) AS events FROM lakespace_meta.audit_log "
        "WHERE object_type='lakespace_role' AND object_name IN ('ai_search','syntax_analysis')"
    ) == [{"events": 0}]


async def test_nobody_drops_or_comments_on_a_service_role(store):  # noqa: F811
    for name in SERVICE_ROLES:
        revision = (await store.roles())[name]["role_revision"]
        for actor in (ADMIN, SECURITY):
            with pytest.raises(MetadataPermissionDenied):
                await store.drop(name, revision, actor=actor)
            with pytest.raises(MetadataPermissionDenied):
                await store.call("SELECT lakespace_meta.set_role_comment(%s,'x',%s)",
                                 (name, revision), actor=actor)
    # Granted and inheriting like any role.
    await store.create("analyst")
    assert await store.grant("analyst", "ai_search") == "granted"
    assert (await store.roles())["ai_search"]["inherits"] == ["analyst"]


def _directory(tmp_path, count):
    """The first ``count`` migrations and every reviewed reversal."""
    (tmp_path / "rollback").mkdir(exist_ok=True)
    for path in sorted(MIGRATION_DIRECTORY.glob("*.sql"))[:count]:
        (tmp_path / path.name).write_bytes(path.read_bytes())
    for path in (MIGRATION_DIRECTORY / "rollback").glob("*.sql"):
        (tmp_path / "rollback" / path.name).write_bytes(path.read_bytes())
    return tmp_path


async def test_an_upgrade_builds_in_existing_roles_and_reverts(environment, tmp_path):  # noqa: F811
    directory = _directory(tmp_path, MIGRATION - 1)
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=directory)
    epoch = str(uuid4())
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=false", (epoch,))

    async def web(sql, params=()):
        async with environment.actor_transaction("lakespace_meta_web", ADMIN) as connection:
            cursor = await connection.execute(sql, params)
            return await cursor.fetchall()

    async def inspect(sql, params=()):
        cursor = await environment.admin.execute(sql, params)
        return await cursor.fetchall()

    async def state():
        return {row["role_name"]: (row["built_in"], row["inherits"]) for row in await web(
            "SELECT role_name, built_in, inherits FROM lakespace_meta.policy_store_roles() "
            "WHERE role_name IN ('ai_search','syntax_analysis')")}

    async def revision():
        return (await inspect(
            f"SELECT revision FROM lakespace_meta.{EARLIER}policy_revision"))[0]["revision"]

    async def events():
        return (await inspect(
            "SELECT count(*) AS n FROM lakespace_meta.audit_log WHERE "
            f"object_type='{EARLIER}role'"))[0]["n"]

    # Before the upgrade an administrator made ai_search, inheriting analyst.
    await web("SELECT lakespace_meta.create_role('ai_search',NULL)")
    await web("SELECT lakespace_meta.create_role('analyst',NULL)")
    await web("SELECT lakespace_meta.grant_role_to_role('analyst','ai_search')")
    assert await state() == {"ai_search": (False, ["analyst"])}
    before, audited = await revision(), await events()

    (directory / f"{MIGRATION:04d}_policy_store_service_roles.sql").write_bytes(
        (MIGRATION_DIRECTORY / f"{MIGRATION:04d}_policy_store_service_roles.sql").read_bytes())
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    upgraded = await migrate(migrator, app_version="d" * 40, directory=directory)
    assert upgraded.applied_versions == (MIGRATION,)
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    assert await state() == {"ai_search": (True, ["analyst"]), "syntax_analysis": (True, [])}
    assert await revision() == before + 1
    assert await events() == audited  # the seed is not a governed action

    current = (await web("SELECT role_revision FROM lakespace_meta.policy_store_roles() "
                         "WHERE role_name='ai_search'"))[0]["role_revision"]
    # The raw connection, not the store's mapping: a protected role (42501).
    with pytest.raises(psycopg.errors.InsufficientPrivilege, match="protected role"):
        await web("SELECT lakespace_meta.drop_role('ai_search',%s)", (current,))

    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    reverted = await revert(migrator, version=MIGRATION, directory=directory)
    assert reverted.schema_version == MIGRATION - 1
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    assert await state() == {"ai_search": (False, ["analyst"]), "syntax_analysis": (False, [])}
    assert await revision() == before + 2
    assert await events() == audited

    # Ordinary again: an administrator may drop one.
    current = (await web("SELECT role_revision FROM lakespace_meta.policy_store_roles() "
                         "WHERE role_name='syntax_analysis'"))[0]["role_revision"]
    await web("SELECT lakespace_meta.drop_role('syntax_analysis',%s)", (current,))

    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    reapplied = await migrate(migrator, app_version="d" * 40, directory=directory)
    assert reapplied.applied_versions == (MIGRATION,)
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    assert await state() == {"ai_search": (True, ["analyst"]), "syntax_analysis": (True, [])}
