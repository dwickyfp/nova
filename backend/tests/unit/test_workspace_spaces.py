"""Shared workspaces: who may open, change and manage them."""

from __future__ import annotations

from contextlib import asynccontextmanager
from uuid import uuid4

import pytest

from app.core.exceptions import StorageError
from app.core.metadata_scope import current_scope
from app.modules.workspaces import spaces
from app.modules.workspaces.spaces import SpaceService

SPACE = "a" * 32
OWNER = {
    "username": "owner",
    "assigned_roles": ["analyst"],
    "session_id": "s0",
    "active_role": "analyst",
}
EDITOR = {
    "username": "eve",
    "assigned_roles": ["finance", "sales"],
    "session_id": "s1",
    "active_role": "finance",
}
VIEWER = {
    "username": "vic",
    "assigned_roles": ["sales"],
    "session_id": "s2",
    "active_role": "sales",
}
STRANGER = {
    "username": "sam",
    "assigned_roles": ["support"],
    "session_id": "s3",
    "active_role": "support",
}


class FakeRepo:
    def __init__(self):
        self.rows = {
            SPACE: {"id": SPACE, "name": "Revenue", "owner": "owner", "metadata_revision": 1}
        }
        self.share_rows = {SPACE: {"finance": "edit", "sales": "view"}}
        self.user_rows: dict[str, dict[str, str]] = {}
        self.names = {"owner": "Olive O.", "sam": "Sam S."}

    def bound(self, user):
        store = self

        class Bound:
            async def get(self, space_id):
                row = store.rows.get(space_id)
                if row is None:
                    return None
                assigned = user["assigned_roles"]
                granted = [
                    permission
                    for role, permission in store.share_rows.get(space_id, {}).items()
                    if role in assigned
                ] + [
                    permission
                    for name, permission in store.user_rows.get(space_id, {}).items()
                    if name == user["username"]
                ]
                permission = (
                    "owner"
                    if row["owner"] == user["username"]
                    else "edit"
                    if "edit" in granted
                    else "view"
                    if "view" in granted
                    else None
                )
                return {**row, "permission": permission} if permission else None

            async def visible(self):
                return [row for key in store.rows if (row := await self.get(key))]

            async def create(self, name):
                key = uuid4().hex
                store.rows[key] = {
                    "id": key,
                    "name": name,
                    "owner": user["username"],
                    "metadata_revision": 1,
                }
                return await self.get(key)

            async def shares(self, space_id):
                return [
                    {"role": role, "permission": permission}
                    for role, permission in store.share_rows.get(space_id, {}).items()
                ] + [
                    {"user": name, "permission": permission}
                    for name, permission in store.user_rows.get(space_id, {}).items()
                ]

            async def member_names(self, space_id):
                # Like workspace_member_names(): members only, owner and people.
                if await self.get(space_id) is None:
                    return {}
                people = [store.rows[space_id]["owner"], *store.user_rows.get(space_id, {})]
                return {name: store.names[name] for name in people if name in store.names}

            async def replace_shares(self, space_id, shares, *, expected_revision, users=None):
                row = store.rows[space_id]
                assert row["owner"] == user["username"]
                assert row["metadata_revision"] == expected_revision
                store.share_rows[space_id] = shares
                store.user_rows[space_id] = dict(users or {})
                row["metadata_revision"] += 1

        return Bound()


@pytest.fixture
def service(monkeypatch, fake_metadata_db):
    audits: list[dict] = []

    async def audit(**kwargs):
        audits.append(kwargs)

    async def roles():
        return [{"name": name} for name in ("analyst", "finance", "sales", "support")]

    from app.modules.users.service import user_service

    monkeypatch.setattr(spaces, "write_audit_log", audit)
    async def users():
        return [{"username": name, "host": "%"} for name in ("owner", "eve", "vic", "sam")]

    async def role_members(role):
        return {"users": [{"username": f"{role}-{n}"} for n in range(len(role))]}

    monkeypatch.setattr(user_service, "get_role_members", role_members)
    monkeypatch.setattr(user_service, "list_roles", roles)
    monkeypatch.setattr(user_service, "list_users", users)
    repository = FakeRepo()

    @asynccontextmanager
    async def bind(connection, user):
        assert current_scope().actor.principal == user["username"]
        yield repository.bound(user)

    monkeypatch.setattr(spaces.WorkspaceSharingRepository, "bind", bind)
    svc = SpaceService()
    svc.audits = audits  # type: ignore[attr-defined]
    return svc


async def test_the_owner_manages_and_role_members_get_their_permission(service):
    assert (await service.resolve(OWNER, SPACE)).permission == "owner"
    assert (await service.resolve(EDITOR, SPACE)).permission == "edit"  # edit wins
    viewer = await service.resolve(VIEWER, SPACE)
    assert viewer.permission == "view" and not viewer.can_edit
    assert viewer.namespace == f"~ws/{SPACE}"


async def test_without_a_matching_role_the_workspace_does_not_exist(service):
    with pytest.raises(StorageError) as missing:
        await service.resolve(STRANGER, SPACE)
    assert missing.value.status_code == 404
    with pytest.raises(StorageError) as odd:
        await service.resolve(OWNER, "../../etc")
    assert odd.value.status_code == 404


async def test_a_viewer_cannot_change_files(service):
    with pytest.raises(StorageError) as refused:
        await service.resolve(VIEWER, SPACE, edit=True)
    assert refused.value.status_code == 403


async def test_the_personal_workspace_is_the_persons_own(service):
    mine = await service.resolve(EDITOR, None)
    assert mine.namespace == "eve" and mine.can_manage
    assert (await service.for_namespace(EDITOR, "eve")).kind == "personal"
    with pytest.raises(StorageError) as other:
        await service.for_namespace(EDITOR, "owner")  # someone else's personal files
    assert other.value.status_code == 404


async def test_only_the_owner_shares_and_only_with_existing_roles(service):
    with pytest.raises(StorageError) as not_owner:
        await service.set_shares(EDITOR, SPACE, [{"role": "support", "permission": "edit"}])
    assert not_owner.value.status_code == 403
    with pytest.raises(StorageError, match="does not exist"):
        await service.set_shares(OWNER, SPACE, [{"role": "nobody", "permission": "view"}])
    with pytest.raises(StorageError, match="view or edit"):
        await service.set_shares(OWNER, SPACE, [{"role": "sales", "permission": "admin"}])
    shares = await service.set_shares(OWNER, SPACE, [{"role": "support", "permission": "view"}])
    assert shares == [{"role": "support", "permission": "view", "member_count": 7}]
    assert (await service.resolve(STRANGER, SPACE)).permission == "view"
    with pytest.raises(StorageError):
        await service.resolve(VIEWER, SPACE)  # sales no longer has it
    assert service.audits[-1]["action"] == "share_workspace"
    assert service.audits[-1]["user_name"] == "owner"


async def test_the_owner_shares_with_existing_people_who_then_get_their_permission(service):
    with pytest.raises(StorageError, match="No user is named"):
        await service.set_shares(OWNER, SPACE, [{"user": "nobody", "permission": "view"}])
    with pytest.raises(StorageError, match="already own"):
        await service.set_shares(OWNER, SPACE, [{"user": "owner", "permission": "edit"}])
    with pytest.raises(StorageError, match="one role or one person"):
        await service.set_shares(OWNER, SPACE, [{"role": "sales", "user": "sam"}])
    with pytest.raises(StorageError, match="one role or one person"):
        await service.set_shares(OWNER, SPACE, [{"permission": "view"}])
    shares = await service.set_shares(OWNER, SPACE, [
        {"role": "sales", "permission": "view"}, {"user": "sam", "permission": "edit"}])
    assert shares == [{"role": "sales", "permission": "view", "member_count": 5},
                      {"user": "sam", "permission": "edit", "display_name": "Sam S."}]
    # Sam holds no shared role; the person share alone gives edit.
    assert (await service.resolve(STRANGER, SPACE)).permission == "edit"
    assert (await service.resolve(VIEWER, SPACE)).permission == "view"
    assert service.audits[-1]["object_name"].endswith("sales:view, user sam:edit")


def test_a_share_names_exactly_one_role_or_person():
    from pydantic import ValidationError

    from app.modules.workspaces.schemas import WorkspaceShare

    assert WorkspaceShare(user="sam").model_dump() == {
        "role": None, "user": "sam", "permission": "view"}
    for body in ({}, {"role": "sales", "user": "sam"}, {"role": ""}):
        with pytest.raises(ValidationError):
            WorkspaceShare(**body)


async def test_listing_shows_the_personal_workspace_then_shared_ones(service):
    names = [(s.kind, s.permission) for s in await service.visible(VIEWER)]
    assert names == [("personal", "owner"), ("shared", "view")]
    assert [s.kind for s in await service.visible(STRANGER)] == ["personal"]


async def test_creating_a_workspace_makes_the_creator_owner(service):
    space = await service.create(EDITOR, "  Board   pack ")
    assert space.name == "Board pack" and space.permission == "owner"
    with pytest.raises(StorageError):
        await service.create(EDITOR, "a/b")


async def test_a_file_is_opened_through_its_workspace(service, monkeypatch):
    async def namespace_of(entry_id):
        return {"shared-file": f"~ws/{SPACE}", "mine": "vic", "theirs": "owner"}.get(entry_id)

    from app.modules.workspaces.service import workspace_service

    monkeypatch.setattr(workspace_service, "namespace_of", namespace_of)
    assert (await service.for_entry(VIEWER, "shared-file")).kind == "shared"
    assert (await service.for_entry(VIEWER, "mine")).kind == "personal"
    for entry in ("theirs", "missing"):
        with pytest.raises(StorageError) as hidden:
            await service.for_entry(VIEWER, entry)
        assert hidden.value.status_code == 404
    with pytest.raises(StorageError) as refused:
        await service.for_entry(VIEWER, "shared-file", edit=True)
    assert refused.value.status_code == 403


async def test_members_get_names_and_role_counts_and_others_get_nothing(service):
    await service.set_shares(OWNER, SPACE, [
        {"role": "sales", "permission": "view"}, {"user": "sam", "permission": "edit"}])
    # A member through a role sees the people's preferred names and role counts.
    shares = await service.shares(VIEWER, SPACE)
    assert {"role": "sales", "permission": "view", "member_count": 5} in shares
    assert {"user": "sam", "permission": "edit", "display_name": "Sam S."} in shares
    space = await service.resolve(VIEWER, SPACE)
    assert await service.member_names(VIEWER, space) == {"owner": "Olive O.", "sam": "Sam S."}
    # Someone without access gets no workspace at all, so no names or counts.
    outsider = {**STRANGER, "username": "zed"}
    with pytest.raises(StorageError):
        await service.shares(outsider, SPACE)


async def test_role_counts_for_a_new_workspace_cover_only_the_callers_roles(service):
    counts = await service.role_member_counts(EDITOR, ["finance", "support", "finance"])
    assert counts == {"finance": 7}
