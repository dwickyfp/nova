from contextlib import asynccontextmanager
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.modules.access_control.security_context import SecurityContext
from app.modules.intelligence import search, stage_search
from app.modules.task_orchestration.delegation import DelegationError

ACTOR = SecurityContext("index-owner", "DOCS_READ")
SOURCE = {"stage_id": "docs", "execution_role": "DOCS_READ", "prefix": "hr", "file_types": ["md"]}


@pytest.mark.parametrize("role", ["", "ALL", "DEFAULT", "NONE", "a,b"])
async def test_delegate_never_selects_a_default(role):
    with pytest.raises(DelegationError):
        async with stage_search.owner_session(ACTOR.principal, role):
            pytest.fail("Missing or ambiguous role opened a connection")


async def test_stage_creation_requires_an_assigned_role():
    request = stage_search.StageSearchCreate(name="docs", stage_source=SOURCE)
    with pytest.raises(HTTPException) as exc:
        await stage_search.create_definition(request, ACTOR, ["OTHER"])
    assert exc.value.status_code == 403


async def test_source_scope_excludes_adjacent_prefix_and_unsupported_files(monkeypatch):
    config = stage_search.StageSearchSource.model_validate(SOURCE)
    get = AsyncMock(return_value={"name": "docs"})
    scan = AsyncMock(
        return_value=([{"name": p} for p in ("hr/a.md", "hr2/b.md", "hr/c.csv")], False)
    )
    read = AsyncMock(return_value=b"Benefits")
    monkeypatch.setattr(stage_search.stage_service, "get_stage", get)
    monkeypatch.setattr(stage_search.stage_service, "scan_files", scan)
    monkeypatch.setattr(stage_search.stage_service, "read_range", read)
    progress = stage_search.FileProgress()
    assert [batch async for batch in stage_search.batches(config, ACTOR, 32, progress)] == [
        [("hr/a.md", 0, "a.md", "Benefits")]
    ]
    assert get.await_args.args == ("docs", ACTOR)
    assert read.await_count == 1
    assert progress.percent == 100


@pytest.mark.parametrize(
    "denial,code",
    [
        ("role", "StageRoleUnavailable"),
        ("stage", "StageAccessUnavailable"),
        ("provider", "StageProviderUnavailable"),
    ],
)
async def test_background_refusals_pause_before_payload_or_provider(monkeypatch, denial, code):
    from types import SimpleNamespace

    service = search.SearchService()
    finish = AsyncMock(return_value=True)
    drop = AsyncMock()
    embed = AsyncMock()
    audit = AsyncMock()

    @asynccontextmanager
    async def delegate(owner, role):
        assert (owner, role) == (ACTOR.principal, ACTOR.active_role)
        if denial == "role":
            raise DelegationError("Role revoked")
        yield object()

    monkeypatch.setattr(search, "owner_session", delegate)
    monkeypatch.setattr(search, "write_audit_log", audit)
    monkeypatch.setattr(service, "_finish", finish)
    monkeypatch.setattr(search.vector_backend, "drop_index", drop)
    monkeypatch.setattr(search.embedding_service, "embed_batch", embed)
    monkeypatch.setattr(
        search.embedding_service,
        "resolve_model",
        AsyncMock(return_value=SimpleNamespace(provider_id="p1")),
    )
    monkeypatch.setattr(
        stage_search.stage_service,
        "get_stage",
        AsyncMock(return_value=None if denial == "stage" else {"name": "docs"}),
    )
    monkeypatch.setattr(stage_search, "allowed_roles", AsyncMock(return_value=[]))
    built = await service._build_claimed(
        {"id": "0" * 32, "name": "policies", "owner_name": ACTOR.principal, "stage_source": SOURCE},
        {
            "version": 1,
            "dimensions": 2,
            "model_id": "m1",
            "model_revision": "r1",
            "metric": "cosine",
        },
        1,
        None,
    )
    assert built is False
    finish.assert_awaited_once_with("policies", 1, 1, failure_code=code)
    drop.assert_not_awaited()
    embed.assert_not_awaited()
    assert audit.await_args.kwargs["object_name"] == "policies/v1/p1"
    assert audit.await_args.kwargs["active_role"] == ACTOR.active_role


@pytest.mark.parametrize("access", ["allowed", "unassigned", "stage_denied"])
async def test_estimate_lists_as_active_role_without_reading_payload(monkeypatch, access):
    role = "INDEX_RUNNER"
    request = stage_search.StageSourceRequest(stage_source={**SOURCE, "execution_role": role})
    monkeypatch.setattr(search, "user_actor", lambda _: ACTOR)
    stage = {"name": "docs"}
    get = AsyncMock(return_value=None if access == "stage_denied" else stage)
    scan = AsyncMock(return_value=([{"name": "hr/a.md"}, {"name": "hr/a.txt"}], False))
    read = AsyncMock()
    monkeypatch.setattr(stage_search.stage_service, "get_stage", get)
    monkeypatch.setattr(stage_search.stage_service, "scan_files", scan)
    monkeypatch.setattr(stage_search.stage_service, "read_range", read)
    repo = AsyncMock()
    repo.stage_build_seconds.return_value = 1200

    @asynccontextmanager
    async def metadata(actor, *, read_only):
        assert actor == ACTOR and read_only
        yield repo

    monkeypatch.setattr(search, "intelligence_metadata", metadata)
    user = {"assigned_roles": [] if access == "unassigned" else [role], "roles": [role]}
    if access == "allowed":
        result = await search.estimate_stage_index(request, user)
        assert result == {"files": 1, "previous_build_seconds": 1200}
        get.assert_awaited_once_with("docs", ACTOR, action="read")
        scan.assert_awaited_once_with(stage, stage_search.MAX_FILES, prefix="hr")
    else:
        with pytest.raises(HTTPException) as exc:
            await search.estimate_stage_index(request, user)
        assert exc.value.status_code == 403
        scan.assert_not_awaited()
        repo.stage_build_seconds.assert_not_awaited()
    read.assert_not_awaited()
