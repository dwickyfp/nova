"""The users' roles for the engine's policy reader (migration 0077) on PG17.

``policy_store_user_roles()`` gives the gateway every user's direct role
grants and whether the user is locked, so it can answer sign-in and
``USE ROLE`` from the user store. Only the policy reader on the engine
login may call it; it returns no password material and moves no revision.
"""

from __future__ import annotations

import pytest

from app.core.metadata_db import MetadataPermissionDenied
from app.modules.access_control.security_context import SecurityContext
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import (  # noqa: F401
    ADMIN,
    READER,
    person,
    store,
)

pytestmark = pytest.mark.metadata_pg

OWNERSHIP = SecurityContext(
    "lakespace-object-ownership", "LAKESPACE_WORKER", principal_type="SERVICE"
)


async def user_roles(fixture, actor=READER, workload="engine"):
    async with fixture.transaction(actor, workload) as connection:
        cursor = await connection.execute("SELECT * FROM lakespace_meta.policy_store_user_roles()")
        return await cursor.fetchall()


async def user(fixture, name, roles, *, locked=False):
    """A user of the user store holding ``roles``; written as a fixture."""
    await fixture.raw(
        "INSERT INTO lakespace_meta.lakespace_users "
        "(user_name,default_role,locked,created_by,updated_by) "
        "VALUES (%s,%s,%s,'t','t')", (name, roles[0], locked))
    for role in roles:
        await fixture.raw(
            "INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name,granted_by) "
            "VALUES (%s,%s,'t')", (name, role))


async def test_the_reader_gets_each_users_roles_and_lock(store) -> None:  # noqa: F811
    for role in ("analyst", "reader"):
        assert await store.create(role) == "created"
    await user(store, "ana", ["analyst", "reader"])
    await user(store, "lee", ["reader"], locked=True)
    revision = await store.revision()

    rows = await user_roles(store)
    assert [(r["user_name"], r["role_name"], r["locked"]) for r in rows] == [
        ("ana", "analyst", False), ("ana", "reader", False), ("lee", "reader", True),
    ]
    assert set(rows[0]) == {"user_name", "role_name", "locked"}
    assert await store.revision() == revision


async def test_only_the_policy_reader_calls_it(store) -> None:  # noqa: F811
    for actor, workload in ((ADMIN, "web"), (person("pat", "analyst"), "web"),
                            (OWNERSHIP, "engine"), (READER, "maintenance")):
        with pytest.raises(MetadataPermissionDenied):
            await user_roles(store, actor, workload)
    rows = await store.inspect(
        "SELECT has_function_privilege('lakespace_meta_web', "
        "'lakespace_meta.policy_store_user_roles()', 'EXECUTE') AS web")
    assert rows[0]["web"] is False
