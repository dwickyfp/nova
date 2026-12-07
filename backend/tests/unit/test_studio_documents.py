"""Studio artifacts: revisions, Astro runs, review, restore, sharing and access."""

from __future__ import annotations

import copy
from typing import Any

import pytest

from app.modules.viz.studio_documents import (
    AccessRequest,
    ArtifactError,
    CreateRequest,
    FavoriteRequest,
    Operation,
    RestoreRequest,
    ReviewRequest,
    ReviseRequest,
    RunRequest,
    SharingRequest,
    Stored,
    StudioArtifactService,
    access_of,
    apply_operations,
)

OWNER = {"username": "dwicky", "display_name": "Dwicky F.", "active_role": "FINANCE"}
SARA = {"username": "sara", "display_name": "Sara M.", "active_role": "FINANCE"}
JON = {"username": "jon", "display_name": "Jon A.", "active_role": "SALES_READ"}


class MemoryRepository:
    """The repository contract with CAS, as the workspace store keeps it."""

    def __init__(self) -> None:
        self.rows: dict[str, tuple[dict[str, Any], int]] = {}
        self.versions: dict[str, list[dict[str, Any]]] = {}
        self.writes = 0

    async def list_owned(self, user):
        return [Stored(copy.deepcopy(e), r) for e, r in self.rows.values()
                if e["owner"]["principal"] == user["username"]]

    async def get(self, user, artifact_id):
        row = self.rows.get(artifact_id)
        return Stored(copy.deepcopy(row[0]), row[1]) if row else None

    async def create(self, user, envelope):
        self.rows[envelope["artifact_id"]] = (copy.deepcopy(envelope), 1)
        return Stored(envelope, 1)

    async def save(self, user, envelope, *, expected):
        current, revision = self.rows[envelope["artifact_id"]]
        if revision != expected:
            raise ArtifactError("changed", code="REVISION_CONFLICT", status_code=409)
        self.versions.setdefault(envelope["artifact_id"], []).insert(0, current)
        self.rows[envelope["artifact_id"]] = (copy.deepcopy(envelope), revision + 1)
        self.writes += 1
        return Stored(envelope, revision + 1)

    async def history(self, user, artifact_id):
        return copy.deepcopy(self.versions.get(artifact_id, []))

    async def delete(self, user, artifact_id):
        self.rows.pop(artifact_id, None)


def sheet(cells: dict[str, Any] | None = None) -> dict[str, Any]:
    return {"kind": "sheet", "schema": "sheet/1",
            "body": {"sheets": [{"name": "Q4 by store", "cells": cells or {"A1": "City"}}]},
            "bindings": []}


async def make(repo: MemoryRepository | None = None):
    repo = repo or MemoryRepository()
    svc = StudioArtifactService(repo)
    art = await svc.create(OWNER, CreateRequest.model_validate({
        "kind": "sheet", "title": "Q4 store P&L, East Java", "subtitle": "Rp million",
        "content": sheet(), "idempotency_key": "create-0001"}))
    return svc, repo, art


def patch(path: str, value: Any) -> dict[str, Any]:
    return {"op": "sheet.patch", "target": "G9",
            "args": {"patches": [{"op": "set", "path": path, "value": value}]}}


@pytest.mark.asyncio
async def test_create_and_revise_with_cas_and_receipt():
    svc, repo, art = await make()
    assert art["revision"] == 1 and art["access"] == "owner"
    body = ReviseRequest.model_validate({
        "base_revision": 1, "summary": "Sara edited G9",
        "operations": [patch("/sheets/0/cells/G9", "29.0%")], "idempotency_key": "rev-00001"})
    done = await svc.revise(OWNER, art["artifact_id"], body)
    assert done["revision"] == 2
    assert done["content"]["body"]["sheets"][0]["cells"]["G9"] == "29.0%"
    # A retry after an unknown outcome is answered from the receipt, not applied again.
    again = await svc.revise(OWNER, art["artifact_id"], body)
    assert again["revision"] == 2 and repo.writes == 1
    stale = ReviseRequest.model_validate({**body.model_dump(), "idempotency_key": "rev-00002"})
    with pytest.raises(ArtifactError) as err:
        await svc.revise(OWNER, art["artifact_id"], stale)
    assert err.value.code == "REVISION_CONFLICT"


@pytest.mark.asyncio
async def test_astro_run_is_pending_then_reject_undoes_and_accept_keeps():
    svc, _, art = await make()
    run = RunRequest.model_validate({
        "base_revision": 1, "run_id": "run-1", "summary": "2 changes by Astro",
        "idempotency_key": "run-000001",
        "changes": [
            {"location": "G2", "runs": [{"text": "30.0%", "mark": "insert"}], "reason": "Margin",
             "operations": [patch("/sheets/0/cells/G2", "30.0%")], "anchor": {"type": "cells"}},
            {"location": "A1", "runs": [{"text": "Town", "mark": "insert"}], "reason": "Rename",
             "operations": [patch("/sheets/0/cells/A1", "Town")], "anchor": {"type": "cells"}},
        ]})
    ran = await svc.record_run(OWNER, art["artifact_id"], run)
    assert ran["pending_changes"] == 2 and ran["updated_by"]["type"] == "astro"
    rejected = await svc.review(OWNER, art["artifact_id"], ReviewRequest.model_validate({
        "base_revision": ran["revision"], "decision": "reject", "change_ids": ["run-1:2"],
        "idempotency_key": "review-0001"}))
    cells = rejected["content"]["body"]["sheets"][0]["cells"]
    assert cells["A1"] == "City" and cells["G2"] == "30.0%"
    accepted = await svc.review(OWNER, art["artifact_id"], ReviewRequest.model_validate({
        "base_revision": rejected["revision"], "decision": "accept",
        "idempotency_key": "review-0002"}))
    assert accepted["pending_changes"] == 0
    assert [c["status"] for c in accepted["changes"]] == ["accepted", "rejected"]


@pytest.mark.asyncio
async def test_reject_of_new_key_removes_it():
    operation = Operation.model_validate(patch("/sheets/0/cells/B2", 1))
    content, inverse = apply_operations(sheet(), [operation])
    back, _ = apply_operations(content, [Operation.model_validate(o) for o in inverse])
    assert back == sheet()


@pytest.mark.asyncio
async def test_restore_writes_a_new_revision_and_keeps_history():
    svc, _, art = await make()
    r2 = await svc.revise(OWNER, art["artifact_id"], ReviseRequest.model_validate({
        "base_revision": 1, "summary": "Edit", "operations": [patch("/sheets/0/cells/A1", "X")],
        "idempotency_key": "rev-00003"}))
    old = await svc.revision(OWNER, art["artifact_id"], 1)
    assert old["content"]["body"]["sheets"][0]["cells"]["A1"] == "City"
    restored = await svc.restore(OWNER, art["artifact_id"], RestoreRequest.model_validate({
        "base_revision": r2["revision"], "revision": 1, "idempotency_key": "restore-001"}))
    assert restored["revision"] == 3
    assert restored["content"]["body"]["sheets"][0]["cells"]["A1"] == "City"
    assert [e["revision"] for e in restored["log"]] == [3, 2, 1]


@pytest.mark.asyncio
async def test_sharing_grants_open_but_never_more_than_given():
    svc, repo, art = await make()
    aid = art["artifact_id"]
    with pytest.raises(ArtifactError) as err:
        await svc.get(JON, aid)
    assert err.value.code == "NOT_FOUND"
    shared = await svc.set_sharing(OWNER, aid, SharingRequest.model_validate({
        "base_revision": 1, "sharing": {"grants": [
            {"type": "person", "name": "sara", "access": "edit"},
            {"type": "person", "name": "jon", "access": "view"},
            {"type": "role", "name": "FINANCE", "access": "view"},
            {"type": "person", "name": "dwicky", "access": "view"}]}}))
    assert len(shared["sharing"]["grants"]) == 3  # the owner is never a grantee
    env = repo.rows[aid][0]
    assert access_of(SARA, env) == "edit"
    assert access_of(JON, env) == "view"
    # A role grant counts only for the caller's active role.
    assert access_of({"username": "zed", "active_role": "OPS"}, env) is None
    assert access_of({"username": "zed", "active_role": "FINANCE"}, env) == "view"
    viewer = await svc.get(JON, aid)
    assert viewer["access"] == "view" and "sharing" not in viewer
    with pytest.raises(ArtifactError) as err:
        await svc.revise(JON, aid, ReviseRequest.model_validate({
            "base_revision": 1, "summary": "x", "operations": [patch("/sheets/0/cells/A1", "y")],
            "idempotency_key": "rev-00009"}))
    assert err.value.code == "ACCESS_DENIED"
    with pytest.raises(ArtifactError):
        await svc.set_sharing(SARA, aid, SharingRequest.model_validate({
            "base_revision": 1, "sharing": {"grants": []}}))
    assert (await svc.request_edit(JON, aid, AccessRequest()))["status"] == "requested"
    owner_view = await svc.get(OWNER, aid)
    assert owner_view["access_requests"][0]["principal"] == "jon"


@pytest.mark.asyncio
async def test_organization_link_and_favorite():
    svc, _, art = await make()
    aid = art["artifact_id"]
    await svc.set_sharing(OWNER, aid, SharingRequest.model_validate({
        "base_revision": 1, "sharing": {"general": "organization", "general_access": "view"}}))
    assert (await svc.get(JON, aid))["access"] == "view"
    fav = await svc.set_favorite(JON, aid, FavoriteRequest(favorite=True))
    assert fav["favorite"] is True
    assert (await svc.get(OWNER, aid))["favorite"] is False


@pytest.mark.asyncio
async def test_bad_pointer_and_kind_are_refused():
    svc, _, art = await make()
    with pytest.raises(ArtifactError) as err:
        await svc.revise(OWNER, art["artifact_id"], ReviseRequest.model_validate({
            "base_revision": 1, "summary": "x",
            "operations": [patch("/missing/0/cells/A1", "y")], "idempotency_key": "rev-00010"}))
    assert err.value.code == "BAD_PATH"
    with pytest.raises(ArtifactError) as err:
        await svc.revise(OWNER, art["artifact_id"], ReviseRequest.model_validate({
            "base_revision": 1, "summary": "x",
            "operations": [{"op": "doc.replace", "target": None, "args": {"body": {}}}],
            "idempotency_key": "rev-00011"}))
    assert err.value.code == "KIND_MISMATCH"
    with pytest.raises(ArtifactError):
        await svc.get(OWNER, "not-a-uuid")
