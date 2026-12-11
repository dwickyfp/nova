"""Administrator roles in any case on PG17 (0121).

A LakeSpace session carries its active role folded to lower case, so the
access-control administrator checks compare the folded name: a lowercase
``accountadmin`` or ``securityadmin`` session administers access control as
the uppercase spelling does, only ``accountadmin`` is the account
administrator, and any other role stays refused. The migration reverses to
the exact comparison.
"""

from __future__ import annotations

from uuid import uuid4

import pytest

from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY
from app.modules.access_control.security_context import SecurityContext
from tests.integration.test_metadata_bootstrap import (
    bind_earlier_settings,
    environment,  # noqa: F401
)
from tests.integration.test_metadata_policy_roles import person, store  # noqa: F401

pytestmark = pytest.mark.metadata_pg

MIGRATION = 121
CHECKS = ("SELECT lakespace_meta.apb_security_admin() AS security, "
          "lakespace_meta.apb_account_admin() AS account")


async def checks(store, actor):  # noqa: F811
    return dict(await store.call(CHECKS, actor=actor))


async def test_a_lowercase_administrator_passes_the_checks(store):  # noqa: F811
    for role, expected in [
        ("accountadmin", {"security": True, "account": True}),
        ("ACCOUNTADMIN", {"security": True, "account": True}),
        ("securityadmin", {"security": True, "account": False}),
        ("SecurityAdmin", {"security": True, "account": False}),
        ("security_admin", {"security": True, "account": False}),
        ("analyst", {"security": False, "account": False}),
        ("user_admin", {"security": False, "account": False}),
    ]:
        assert await checks(store, person("ana", role)) == expected, role
    # A service principal in an administrator role is not a person.
    service = SecurityContext("lakespace-worker", "accountadmin", principal_type="SERVICE")
    assert await checks(store, service) == {"security": False, "account": False}


def _directory(tmp_path, count):
    (tmp_path / "rollback").mkdir(exist_ok=True)
    for path in sorted(MIGRATION_DIRECTORY.glob("*.sql"))[:count]:
        (tmp_path / path.name).write_bytes(path.read_bytes())
    for path in (MIGRATION_DIRECTORY / "rollback").glob("*.sql"):
        (tmp_path / "rollback" / path.name).write_bytes(path.read_bytes())
    return tmp_path


async def test_the_migration_reverses(environment, tmp_path):  # noqa: F811
    directory = _directory(tmp_path, MIGRATION)
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=directory)
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=false",
        (str(uuid4()),))

    async def lowercase_admin():
        async with environment.actor_transaction(
            "lakespace_meta_web", person("ana", "accountadmin")
        ) as connection:
            # As MetadataDatabase binds it: the login is the service identity.
            await connection.execute(
                "SELECT set_config('lakespace.service_identity', current_user, true)")
            # The store at this migration predates 0132 and reads the earlier names.
            await bind_earlier_settings(connection)
            cursor = await connection.execute(CHECKS)
            return dict(await cursor.fetchone())

    assert await lowercase_admin() == {"security": True, "account": True}
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    assert (await revert(migrator, version=MIGRATION, directory=directory)).schema_version == (
        MIGRATION - 1)
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    assert await lowercase_admin() == {"security": False, "account": False}
