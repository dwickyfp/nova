"""Astro's Studio artifact tools: read, propose for review, create; as the caller."""

from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any

import pytest

from app.modules.agents.tools import studio_artifacts
from app.modules.assistant import events
from app.modules.assistant.plain_language import find_technical_leaks
from app.modules.assistant.schemas import AgentMessageRequest
from app.modules.assistant.tools import ToolInvocation, ToolRegistry
from app.modules.viz.studio_documents import (
    CreateRequest,
    ReviewRequest,
    SharingRequest,
    StudioArtifactService,
)
from tests.unit.test_studio_documents import JON, OWNER, SARA, MemoryRepository

DOC = {"kind": "doc", "schema": "doc/1", "body": {"blocks": [
    {"block_id": "b-title", "type": "title", "spans": [{"text": "Q4 review"}]},
    {"block_id": "b-1", "type": "paragraph", "spans": [{"text": "Revenue rose 4%."}]},
    {"block_id": "b-2", "type": "paragraph", "spans": [{"text": "Margins held."}]},
]}, "bindings": []}

SHEET = {"kind": "sheet", "schema": "sheet/1", "body": {"sheets": [{
    "sheet_id": "s1", "name": "Q4 by store",
    "cells": {"A1": {"value": "City"}, "B1": {"value": "Revenue"}, "C1": {"value": "Cost"},
              "B2": {"value": 120}, "C2": {"value": 80}},
}], "unit": "Rp million", "decimals": 1}, "bindings": []}


@pytest.fixture
def service(monkeypatch) -> StudioArtifactService:
    svc = StudioArtifactService(MemoryRepository())
    monkeypatch.setattr(studio_artifacts, "_service", lambda: svc)
    return svc


async def _make(svc: StudioArtifactService, content: dict[str, Any], key: str = "make-0001"):
    return await svc.create(OWNER, CreateRequest.model_validate({
        "kind": content["kind"], "title": "Q4 review", "content": content,
        "idempotency_key": key}))


def _ctx(user=OWNER, opened: dict[str, Any] | None = None, **extra):
    return SimpleNamespace(user=user, studio_artifact=opened, thread_id="t-1", run_id="run-9",
                           **extra)


def _call(name: str, args: dict[str, Any], call_id: str = "call_000001") -> ToolInvocation:
    return ToolInvocation(tool_call_id=call_id, tool_name=name, arguments=args)


READ, PROPOSE, CREATE = studio_artifacts.TOOLS


async def test_read_returns_an_outline_of_the_open_artifact(service):
    art = await _make(service, DOC)
    outcome = await READ.run(_call("studio_artifact_read", {}),
                             _ctx(opened={"artifact_id": art["artifact_id"]}))
    assert outcome.ok
    assert outcome.data["can_change"] is True
    assert outcome.data["revision"] == 1
    texts = [b.get("text") for b in outcome.data["content"]["blocks"]]
    assert texts == ["Q4 review", "Revenue rose 4%.", "Margins held."]
    assert not outcome.metadata  # reading changes nothing


async def test_read_refuses_an_artifact_the_caller_cannot_open(service):
    art = await _make(service, DOC)
    outcome = await READ.run(_call("studio_artifact_read", {"artifact_id": art["artifact_id"]}),
                             _ctx(user=JON))
    assert not outcome.ok
    assert "not shared with you" in outcome.error


async def test_read_without_an_open_artifact_asks_which_one(service):
    outcome = await READ.run(_call("studio_artifact_read", {}), _ctx())
    assert not outcome.ok and outcome.recoverable
    assert "Ask the person" in outcome.error


async def test_propose_sets_sheet_cells_as_pending_changes(service):
    art = await _make(service, SHEET)
    outcome = await PROPOSE.run(_call("studio_artifact_propose", {
        "base_revision": 1, "summary": "Added margin",
        "changes": [{"location": "D1:D2", "reason": "Margin per store",
                     "cells": {"D1": "Margin", "D2": "=(B2-C2)/B2"}}]}),
        _ctx(opened={"artifact_id": art["artifact_id"]}))
    assert outcome.ok, outcome.error
    change = outcome.metadata["studio_artifact_change"]
    assert change["action"] == "proposed" and change["pending_changes"] == 1
    saved = await service.get(OWNER, art["artifact_id"])
    cells = saved["content"]["body"]["sheets"][0]["cells"]
    assert cells["D2"] == {"formula": "=(B2-C2)/B2"}
    [pending] = saved["changes"]
    assert pending["status"] == "pending"
    assert pending["anchor"] == {"type": "cells", "sheet": "s1", "range": "D1:D2"}
    assert {r["mark"] for r in pending["runs"]} == {"insert", "delete"}
    assert saved["log"][0]["actor"]["type"] == "astro"


async def test_rejecting_a_proposal_restores_the_artifact(service):
    art = await _make(service, SHEET)
    await PROPOSE.run(_call("studio_artifact_propose", {
        "base_revision": 1, "summary": "Changed revenue",
        "changes": [{"reason": "Typo", "cells": {"B2": 125}}]}),
        _ctx(opened={"artifact_id": art["artifact_id"]}))
    saved = await service.get(OWNER, art["artifact_id"])
    after = await service.review(OWNER, art["artifact_id"], ReviewRequest.model_validate({
        "base_revision": saved["revision"], "decision": "reject",
        "idempotency_key": "review-0001"}))
    assert after["content"]["body"]["sheets"][0]["cells"]["B2"] == {"value": 120}


async def test_doc_changes_build_on_each_other(service):
    art = await _make(service, DOC)
    outcome = await PROPOSE.run(_call("studio_artifact_propose", {
        "base_revision": 1, "summary": "Tightened the intro",
        "changes": [
            {"reason": "Context", "after_block_id": "b-title", "type": "paragraph",
             "text": "Prepared for the board."},
            {"reason": "Precise", "block_id": "b-1", "text": "Revenue rose 4.2%."},
            {"reason": "Redundant", "block_id": "b-2", "remove": True},
        ]}), _ctx(opened={"artifact_id": art["artifact_id"]}))
    assert outcome.ok, outcome.error
    blocks = (await service.get(OWNER, art["artifact_id"]))["content"]["body"]["blocks"]
    assert [studio_artifacts._text(b["spans"]) for b in blocks] == [
        "Q4 review", "Prepared for the board.", "Revenue rose 4.2%."]


async def test_marked_area_limits_the_changes(service):
    art = await _make(service, SHEET)
    opened = {"artifact_id": art["artifact_id"],
              "region": {"label": "B2:C2", "anchor": {"type": "cells", "sheet": "s1",
                                                      "range": "B2:C2"}}}
    outcome = await PROPOSE.run(_call("studio_artifact_propose", {
        "base_revision": 1, "summary": "x",
        "changes": [{"reason": "r", "cells": {"D9": 1}}]}), _ctx(opened=opened))
    assert not outcome.ok and outcome.recoverable
    assert "outside the marked area" in outcome.error
    assert (await service.get(OWNER, art["artifact_id"]))["revision"] == 1


async def test_a_stale_version_is_returned_not_replayed(service):
    art = await _make(service, SHEET)
    outcome = await PROPOSE.run(_call("studio_artifact_propose", {
        "base_revision": 7, "summary": "x",
        "changes": [{"reason": "r", "cells": {"B2": 1}}]}),
        _ctx(opened={"artifact_id": art["artifact_id"]}))
    assert not outcome.ok and outcome.recoverable
    assert "Read it again" in outcome.error
    assert (await service.get(OWNER, art["artifact_id"]))["revision"] == 1


async def test_a_viewer_cannot_propose(service):
    art = await _make(service, SHEET)
    await service.set_sharing(OWNER, art["artifact_id"], SharingRequest.model_validate({
        "base_revision": 1,
        "sharing": {"grants": [{"type": "person", "name": "sara", "access": "view"}]}}))
    outcome = await PROPOSE.run(_call("studio_artifact_propose", {
        "base_revision": 2, "summary": "x", "changes": [{"reason": "r", "cells": {"B2": 1}}]}),
        _ctx(user=SARA, opened={"artifact_id": art["artifact_id"]}))
    assert not outcome.ok
    assert "not change it" in outcome.error


async def test_a_retried_call_records_once(service):
    art = await _make(service, SHEET)
    args = {"base_revision": 1, "summary": "x", "changes": [{"reason": "r", "cells": {"B2": 1}}]}
    ctx = _ctx(opened={"artifact_id": art["artifact_id"]})
    first = await PROPOSE.run(_call("studio_artifact_propose", args), ctx)
    assert first.ok
    # Same call id after the revision moved: the stale base is refused before
    # any write, so nothing is applied twice.
    second = await PROPOSE.run(_call("studio_artifact_propose", args), ctx)
    assert not second.ok
    assert (await service.get(OWNER, art["artifact_id"]))["revision"] == 2


async def test_create_makes_a_sheet_linked_to_the_chat(service):
    outcome = await CREATE.run(_call("studio_artifact_create", {
        "kind": "sheet", "title": "Store margins",
        "rows": [["City", "Revenue", "Cost", "Margin"], ["Surabaya", 120, 80, "=(B2-C2)/B2"]]}),
        _ctx())
    assert outcome.ok, outcome.error
    change = outcome.metadata["studio_artifact_change"]
    assert change["action"] == "created" and change["kind"] == "sheet"
    saved = await service.get(OWNER, change["artifact_id"])
    assert saved["thread_id"] == "t-1"
    cells = saved["content"]["body"]["sheets"][0]["cells"]
    assert cells["A1"] == {"value": "City", "bold": True}
    assert cells["D2"] == {"formula": "=(B2-C2)/B2"}


async def test_create_makes_a_doc_with_a_title_block(service):
    outcome = await CREATE.run(_call("studio_artifact_create", {
        "kind": "doc", "title": "Notes",
        "blocks": [{"type": "heading", "text": "Why"}, {"text": "Hello"}]}), _ctx())
    assert outcome.ok, outcome.error
    saved = await service.get(OWNER, outcome.data["artifact_id"])
    blocks = saved["content"]["body"]["blocks"]
    assert [(b["type"], studio_artifacts._text(b["spans"])) for b in blocks] == [
        ("title", "Notes"), ("heading", "Why"), ("paragraph", "Hello")]


async def test_create_refuses_other_kinds(service):
    outcome = await CREATE.run(_call("studio_artifact_create", {"kind": "slides", "title": "x"}),
                               _ctx())
    assert not outcome.ok
    assert await service.list_artifacts(OWNER) == []


async def test_brief_names_the_open_artifact_and_marked_area(service):
    art = await _make(service, SHEET)
    text = await studio_artifacts.brief(OWNER, {
        "artifact_id": art["artifact_id"],
        "region": {"label": "B2:C2", "anchor": {"type": "cells", "range": "B2:C2"}}})
    assert "\"Q4 review\"" in text and "\"B2:C2\"" in text
    assert await studio_artifacts.brief(JON, {"artifact_id": art["artifact_id"]}) == ""


def test_event_carries_the_card_and_nothing_else():
    frame = events.studio_artifact("call_1", {
        "artifact_id": "a", "kind": "doc", "title": "T", "revision": 2,
        "pending_changes": 3, "action": "proposed", "run_id": "r", "content": {"secret": 1}})
    payload = json.loads(frame.split("data: ", 1)[1])
    assert payload == {"tool_call_id": "call_1", "artifact_id": "a", "kind": "doc",
                       "title": "T", "revision": 2, "pending_changes": 3,
                       "action": "proposed", "run_id": "r"}


def test_register_is_idempotent_and_prompt_has_no_internal_names():
    registry = ToolRegistry()
    studio_artifacts.register(registry)
    studio_artifacts.register(registry)
    assert all(registry.get(name) for name in studio_artifacts.TOOL_NAMES)
    # Tool names appear in the model-facing prompt but every refusal the
    # person may read stays plain.
    for message in ("No artifact is open. Ask the person which artifact they mean.",
                    studio_artifacts._explain(type("E", (), {"code": "REVISION_CONFLICT"})())):
        assert not find_technical_leaks(message)


def test_turn_input_accepts_an_artifact_and_bounds_the_region():
    body = AgentMessageRequest.model_validate({
        "content": "Add a margin column",
        "artifact": {"artifact_id": "3f1c2a3e-0000-4000-8000-000000000001", "revision": 2,
                     "region": {"label": "G2:G13",
                                "anchor": {"type": "cells", "sheet": "s1", "range": "G2:G13"}}}})
    assert body.artifact is not None
    assert body.artifact.turn_hints()["region"]["label"] == "G2:G13"
    with pytest.raises(ValueError):
        AgentMessageRequest.model_validate({
            "content": "x", "artifact": {"artifact_id": "3f1c2a3e-0000-4000-8000-000000000001",
                                         "region": {"label": "x", "anchor": {"type": "rows"}}}})
