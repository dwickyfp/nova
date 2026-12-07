"""D10b: a dashboard revision records whether Astro drafted the change."""

from __future__ import annotations

from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.modules.viz import router
from app.modules.viz.contracts.commands import Operation, Rename
from app.modules.viz.contracts.http import RevisionSummary


def _operation(**extra) -> Operation:
    return Operation(operation_id=uuid4(), expected_revision=1,
                     changes=(Rename(title="Retail performance"),), **extra)


def test_a_person_s_operation_is_their_own_by_default() -> None:
    assert _operation().origin == "person"
    assert _operation(origin="astro").origin == "astro"
    with pytest.raises(ValueError):
        _operation(origin="someone")


def test_a_revision_without_a_marker_reads_as_the_person_s() -> None:
    summary = RevisionSummary.model_validate({
        "revision": 1, "schema_version": 3, "digest": "a" * 64, "author_name": "dwicky",
        "created_at": "2026-12-06T08:00:00Z",
    })
    assert summary.author_kind == "person"


@pytest.mark.asyncio
async def test_the_http_route_refuses_a_change_marked_as_astro(monkeypatch) -> None:
    called = False

    async def apply(*_args, **_kwargs):
        nonlocal called
        called = True

    monkeypatch.setattr(router.service, "apply", apply)
    body = _operation(origin="astro")
    with pytest.raises(HTTPException) as refused:
        await router.apply_operation(uuid4(), body, {"username": "dwicky"}, body.operation_id, 1)
    assert refused.value.status_code == 422
    assert not called
