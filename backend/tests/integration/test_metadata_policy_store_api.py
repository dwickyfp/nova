"""The app's policy store API (``LakeSpacePolicyRepository``) on PG17.

The repository calls the store's fixed functions (0068-0070) in the caller's
actor-bound transaction. These tests drive it as the users and roles
administration and the user import do: roles and the hierarchy with their
revisions, grants by name and by object, impersonation, and the store's
refusals reaching the caller as metadata errors.
"""

from __future__ import annotations

from uuid import uuid4

import pytest

from app.core.metadata_db import (
    MetadataConflict,
    MetadataIntegrityViolation,
    MetadataPermissionDenied,
)
from app.modules.access_control.policy_store import LakeSpacePolicyRepository
from app.modules.auth.user_store import LakeSpaceUserRepository
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import (  # noqa: F401
    ADMIN,
    SECURITY,
    person,
    store,
)

pytestmark = pytest.mark.metadata_pg


class _Use:
    """``async with use(store) as policy`` for one transaction."""

    def __init__(self, fixture, actor=ADMIN):
        self._fixture, self._actor = fixture, actor

    async def __aenter__(self) -> LakeSpacePolicyRepository:
        self._context = self._fixture.transaction(self._actor)
        connection = await self._context.__aenter__()
        return LakeSpacePolicyRepository(connection, self._actor)

    async def __aexit__(self, *exc):
        return await self._context.__aexit__(*exc)


async def test_roles_and_the_hierarchy_round_trip_with_revisions(store) -> None:  # noqa: F811
    async with _Use(store) as policy:
        assert await policy.create_role("Analyst", "reads sales") is True
        assert await policy.create_role("analyst") is False  # names fold to lowercase
        assert await policy.create_role("senior") is True
        assert await policy.grant_role("analyst", "senior") is True
        assert await policy.grant_role("analyst", "senior") is False
    async with _Use(store) as policy:
        snapshot = await policy.roles()
    roles = {role.name: role for role in snapshot.roles}
    assert roles["accountadmin"].built_in
    assert (roles["analyst"].comment, roles["senior"].inherits) == ("reads sales", ("analyst",))
    assert snapshot.revision > 0

    async with _Use(store) as policy:
        revision = await policy.set_role_comment(
            "analyst", "reads all sales", expected_revision=roles["analyst"].revision
        )
    assert revision == roles["analyst"].revision + 1
    with pytest.raises(MetadataConflict):  # the revision read before the change
        async with _Use(store) as policy:
            await policy.set_role_comment(
                "analyst", "stale", expected_revision=roles["analyst"].revision
            )
    with pytest.raises(MetadataIntegrityViolation):  # a cycle
        async with _Use(store) as policy:
            await policy.grant_role("senior", "analyst")

    async with _Use(store) as policy:
        assert await policy.revoke_role("analyst", "senior") is True
        assert await policy.revoke_role("analyst", "senior") is False
        current = {r.name: r for r in (await policy.roles()).roles}["senior"]
        await policy.drop_role("senior", expected_revision=current.revision)
        assert "senior" not in {r.name for r in (await policy.roles()).roles}


async def test_a_role_a_user_holds_is_not_dropped(store) -> None:  # noqa: F811
    async with _Use(store) as policy:
        await policy.create_role("loader")
    async with store.transaction(ADMIN) as connection:
        await LakeSpaceUserRepository(connection, ADMIN).create_user(
            "lee", roles=["loader"], default_role="loader"
        )
    async with _Use(store) as policy:
        revision = {r.name: r for r in (await policy.roles()).roles}["loader"].revision
    with pytest.raises(MetadataIntegrityViolation):
        async with _Use(store) as policy:
            await policy.drop_role("loader", expected_revision=revision)


async def test_grants_by_name_and_by_object(store) -> None:  # noqa: F811
    async with _Use(store) as policy:
        await policy.create_role("analyst")
        assert await policy.grant_by_name("database", "USAGE", "analyst", database="sales")
        assert await policy.grant_by_name(
            "future", "SELECT", "analyst", database="sales", schema="public", kind="table"
        )
        assert not await policy.grant_by_name("database", "usage", "analyst", database="sales")
        grants = (await policy.grants()).grants
    assert {(g.scope, g.privilege, g.database, g.schema, g.grantee_role) for g in grants} >= {
        ("database", "USAGE", "sales", None, "analyst"),
        ("future", "SELECT", "sales", "public", "analyst"),
    }
    async with _Use(store) as policy:
        assert await policy.revoke_by_name(
            "database", "USAGE", "analyst", database="sales"
        ) is True

    table = uuid4()
    async with _Use(store) as policy:
        assert await policy.grant_on_object(table, "table", "SELECT", "analyst") is True
        on_object = [g for g in (await policy.grants()).grants if g.object_id == table]
        assert [(g.scope, g.object_kind, g.privilege) for g in on_object] == [
            ("object", "table", "SELECT")
        ]
        assert await policy.revoke_on_object(table, "SELECT", "analyst") is True


async def test_impersonation_names_one_role_and_one_user(store) -> None:  # noqa: F811
    async with _Use(store) as policy:
        await policy.create_role("task_runner")
    async with store.transaction(ADMIN) as connection:
        await LakeSpaceUserRepository(connection, ADMIN).create_user(
            "owner", roles=["task_runner"], default_role="task_runner"
        )
    async with _Use(store) as policy:
        assert await policy.grant_impersonation("owner", "task_runner") is True
        assert ("task_runner", "owner") in (await policy.impersonations()).impersonations
        assert await policy.revoke_impersonation("owner", "task_runner") is True
        assert await policy.revoke_impersonation("owner", "task_runner") is False


async def test_only_administrators_change_roles(store) -> None:  # noqa: F811
    async with _Use(store, SECURITY) as policy:
        assert await policy.create_role("by_security") is True
    with pytest.raises(MetadataPermissionDenied):
        async with _Use(store, person("pat", "analyst")) as policy:
            await policy.create_role("not_allowed")
