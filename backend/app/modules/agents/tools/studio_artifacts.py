"""Astro's Studio artifact tools: read an artifact, propose changes, make a new one.

The chat beside an open artifact (frames L10, AR2–AR9e, AR10b) works through
these tools. Each call goes through
:class:`app.modules.viz.studio_documents.StudioArtifactService` as the signed-in
caller, exactly as the artifact page does:

- ``studio_artifact_read`` returns the artifact the caller can open, as a
  bounded outline (no data rows: governed numbers stay data bindings that are
  read with the viewer's role when the artifact is drawn).
- ``studio_artifact_propose`` records Astro's changes as one revision whose
  changes are *pending*; the person accepts or rejects each one in the review
  bar (group 16). A marked area limits the changes to that area. A revision
  conflict is returned for the loop to read again; it is never replayed.
- ``studio_artifact_create`` makes a new doc or sheet owned by the caller.

Every effect is reported with ``metadata["studio_artifact_change"]``, which the
loop turns into the ``studio_artifact`` stream event the transcript draws as
an artifact card. Studio agents act without asking first (owner decision);
nothing here widens data access.
"""

from __future__ import annotations

import json
import re
from typing import Any
from uuid import NAMESPACE_URL, UUID, uuid5

from app.modules.assistant.schemas import ToolClassification
from app.modules.assistant.tools import ToolInvocation, ToolOutcome

KINDS = ("sheet", "doc", "slides", "canvas", "whiteboard", "chart")
KIND_WORDS = {"sheet": "sheet", "doc": "doc", "slides": "deck", "canvas": "canvas",
              "whiteboard": "whiteboard", "chart": "chart"}
TOOL_NAMES = ("studio_artifact_read", "studio_artifact_propose", "studio_artifact_create")
_MAX_OUTLINE_CHARS = 12_000
_MAX_CELLS = 400
_CELL = re.compile(r"^([A-Z]{1,3})([1-9][0-9]{0,5})$")

PROMPT = """## Artifacts (sheets, docs and decks the person keeps)
- Read an artifact with studio_artifact_read before you describe or change it.
- Change an artifact only with studio_artifact_propose. Put every change of this
  request in one call. Your changes wait for the person to accept or reject them;
  say what you changed in one or two plain sentences and do not repeat the content.
- Make a new doc or sheet with studio_artifact_create when the person asks for one.
- Never mention tool names, ids, paths or revisions to the person."""


class Refusal(Exception):
    """A refusal the model can act on, worded for the person."""


def _service() -> Any:
    from app.modules.viz.studio_documents_store import studio_artifact_service

    return studio_artifact_service


def _user(context: Any) -> dict[str, Any] | None:
    user = getattr(context, "user", None)
    return user if isinstance(user, dict) else None


def _open(context: Any) -> dict[str, Any]:
    opened = getattr(context, "studio_artifact", None)
    return opened if isinstance(opened, dict) else {}


def _fail(message: str, *, recoverable: bool = True) -> ToolOutcome:
    return ToolOutcome(
        ok=False, summary="", error=message, safe_detail=message,
        error_class="INVALID_REQUEST" if recoverable else None, recoverable=recoverable,
    )


def _artifact_id(invocation: ToolInvocation, context: Any) -> str:
    raw = invocation.arguments.get("artifact_id") or _open(context).get("artifact_id")
    try:
        return str(UUID(str(raw)))
    except (TypeError, ValueError):
        raise Refusal("No artifact is open. Ask the person which artifact they mean.") from None


def _key(invocation: ToolInvocation, step: str) -> str:
    """Idempotency key for one call: a retried call finds its own receipt."""
    seed = invocation.tool_call_id or json.dumps(invocation.arguments, sort_keys=True)
    return f"astro-{step}-{uuid5(NAMESPACE_URL, seed).hex[:24]}"


def _explain(error: Exception) -> str:
    code = getattr(error, "code", "")
    if code == "REVISION_CONFLICT":
        return ("The artifact changed since it was read. Read it again, then propose the "
                "changes on the new version.")
    if code in {"BAD_PATH", "KIND_MISMATCH"}:
        return "A change points at a place the artifact does not have. Read it again and retry."
    message = getattr(error, "message", None) or str(error)
    return str(message)[:300]


def change_of(detail: dict[str, Any], action: str, run_id: str | None = None) -> dict[str, Any]:
    """The card the transcript draws for this artifact."""
    return {
        "artifact_id": detail["artifact_id"],
        "kind": detail["kind"],
        "title": detail["title"],
        "revision": int(detail["revision"]),
        "pending_changes": int(detail.get("pending_changes") or 0),
        "action": action,
        **({"run_id": run_id} if run_id else {}),
    }


def _outcome(summary: str, data: dict[str, Any], change: dict[str, Any]) -> ToolOutcome:
    return ToolOutcome(
        ok=True, summary=summary, data=data,
        metadata={"studio_artifact_change": change},
        trace_detail={"studio_artifact_change": change},
    )


# ── Reading ──────────────────────────────────────────────────────────


def _text(spans: Any) -> str:
    if not isinstance(spans, list):
        return ""
    return "".join(str(span.get("text", "")) for span in spans if isinstance(span, dict))


def _cell_value(cell: Any) -> Any:
    if isinstance(cell, dict):
        if cell.get("formula"):
            return cell["formula"]
        return cell.get("value")
    return cell


def outline(content: dict[str, Any]) -> dict[str, Any]:
    """What the model reads: structure and text, bounded, never data rows."""
    kind = content.get("kind")
    body = content.get("body") or {}
    if kind == "doc":
        blocks = []
        for block in body.get("blocks") or []:
            if not isinstance(block, dict):
                continue
            item: dict[str, Any] = {"block_id": block.get("block_id"), "type": block.get("type")}
            if block.get("type") == "chart":
                item["chart"] = "a chart drawn from governed data"
            elif block.get("type") == "table":
                item["rows"] = (block.get("rows") or [])[:20]
            else:
                item["text"] = _text(block.get("spans"))
            blocks.append(item)
        result: dict[str, Any] = {"blocks": blocks}
    elif kind == "sheet":
        sheets = []
        for sheet in body.get("sheets") or []:
            if not isinstance(sheet, dict):
                continue
            cells = sheet.get("cells") or {}
            shown = dict(list(cells.items())[:_MAX_CELLS])
            sheets.append({
                "name": sheet.get("name"),
                "cells": {address: _cell_value(cell) for address, cell in shown.items()},
                "cells_not_shown": max(0, len(cells) - len(shown)),
                "ranges_from_data": [r.get("range") for r in sheet.get("ranges") or []
                                     if isinstance(r, dict)],
            })
        result = {"sheets": sheets, "unit": body.get("unit")}
    elif kind == "slides":
        slides = []
        for slide in body.get("slides") or []:
            if not isinstance(slide, dict):
                continue
            texts = [
                {"element": index, "role": element.get("role"), "text": element.get("text")}
                for index, element in enumerate(slide.get("elements") or [])
                if isinstance(element, dict) and element.get("type") == "text"
            ]
            slides.append({"slide_id": slide.get("slide_id"), "layout": slide.get("layout"),
                           "texts": texts, "notes": slide.get("notes")})
        result = {"slides": slides}
    else:
        result = {"body": body}
    text = json.dumps(result, ensure_ascii=False, default=str)
    if len(text) > _MAX_OUTLINE_CHARS:
        return {"note": "Only the start of this artifact is shown.",
                "start": text[:_MAX_OUTLINE_CHARS]}
    return result


class StudioArtifactReadTool:
    name = "studio_artifact_read"
    description = (
        "Read a Studio artifact (sheet, doc, deck, canvas, whiteboard or chart) the person "
        "can open: its title, type, version, whether the person may change it, an outline "
        "of its content and how many of your earlier changes still wait for review. Leave "
        "artifact_id empty to read the artifact open beside the chat."
    )
    parameters = {
        "type": "object",
        "properties": {"artifact_id": {"type": "string", "maxLength": 64}},
        "additionalProperties": False,
    }
    classification: ToolClassification = "read_only"
    requires_consent = False

    def preview(self, invocation: ToolInvocation) -> str:
        return "Read the artifact"

    async def run(self, invocation: ToolInvocation, context: Any) -> ToolOutcome:
        from app.modules.viz.studio_documents import ArtifactError

        user = _user(context)
        if not user:
            return _fail("Nobody is signed in.", recoverable=False)
        try:
            artifact_id = _artifact_id(invocation, context)
            detail = await _service().get(user, artifact_id)
        except Refusal as refusal:
            return _fail(str(refusal))
        except ArtifactError as error:
            return _fail(_explain(error))
        data = {
            "artifact_id": detail["artifact_id"],
            "kind": detail["kind"],
            "title": detail["title"],
            "revision": detail["revision"],
            "can_change": detail.get("access") in {"owner", "edit"},
            "pending_changes": detail.get("pending_changes", 0),
            "content": outline(detail["content"]),
        }
        region = _open(context).get("region")
        if isinstance(region, dict) and region.get("anchor"):
            data["marked_area"] = region
        return ToolOutcome(ok=True, summary=f"Read the {KIND_WORDS[detail['kind']]}", data=data)


# ── Proposing ────────────────────────────────────────────────────────


def _escape(part: str) -> str:
    return part.replace("~", "~0").replace("/", "~1")


def _sheet_index(body: dict[str, Any], name: str | None) -> int:
    sheets = body.get("sheets") or []
    if not sheets:
        raise Refusal("This sheet has no tabs to change.")
    if name:
        for index, sheet in enumerate(sheets):
            if isinstance(sheet, dict) and sheet.get("name") == name:
                return index
        raise Refusal(f"This sheet has no tab named {name!r}.")
    return 0


def _in_range(address: str, area: str) -> bool:
    def split(ref: str) -> tuple[int, int]:
        match = _CELL.match(ref)
        if not match:
            raise Refusal(f"{ref!r} is not a cell like B7.")
        column = 0
        for char in match.group(1):
            column = column * 26 + ord(char) - 64
        return column, int(match.group(2))

    first, _, last = area.partition(":")
    c0, r0 = split(first)
    c1, r1 = split(last or first)
    c, r = split(address)
    return min(c0, c1) <= c <= max(c0, c1) and min(r0, r1) <= r <= max(r0, r1)


def _runs(before: str, after: str) -> list[dict[str, Any]]:
    runs = []
    if before:
        runs.append({"text": before[:4000], "mark": "delete"})
    if after:
        runs.append({"text": after[:4000], "mark": "insert"})
    return runs or [{"text": "", "mark": "plain"}]


def _sheet_change(body: dict[str, Any], change: dict[str, Any], region: dict[str, Any] | None
                  ) -> dict[str, Any]:
    index = _sheet_index(body, change.get("sheet"))
    sheet = body["sheets"][index]
    cells = change.get("cells")
    if not isinstance(cells, dict) or not cells:
        raise Refusal("A sheet change needs cells, like {\"G2\": \"=E2/C2\"}.")
    area = region.get("range") if region and region.get("type") == "cells" else None
    patches, before, after = [], [], []
    for address, value in list(cells.items())[:200]:
        address = str(address).upper()
        if not _CELL.match(address):
            raise Refusal(f"{address!r} is not a cell like B7.")
        if area and not _in_range(address, area):
            raise Refusal(f"{address} is outside the marked area {area}. Change only that area.")
        old = (sheet.get("cells") or {}).get(address)
        new: dict[str, Any] = dict(old) if isinstance(old, dict) else {}
        new.pop("formula", None)
        new.pop("value", None)
        text = "" if value is None else str(value)
        if text.startswith("="):
            new["formula"] = text
        elif isinstance(value, int | float) and not isinstance(value, bool):
            new["value"] = value
        else:
            new["value"] = text
        if "cells" not in sheet:
            patches.append({"op": "set", "path": f"/sheets/{index}/cells", "value": {}})
            sheet["cells"] = {}
        patches.append({"op": "set", "path": f"/sheets/{index}/cells/{address}", "value": new})
        before.append(f"{address} {_cell_value(old) if old is not None else ''}".strip())
        after.append(f"{address} {text}")
    addresses = list(cells)
    span = addresses[0] if len(addresses) == 1 else f"{addresses[0]}:{addresses[-1]}"
    return {
        "location": str(change.get("location") or span)[:256],
        "runs": _runs("; ".join(before), "; ".join(after)),
        "operations": [{"op": "sheet.patch", "target": span, "args": {"patches": patches}}],
        "anchor": {"type": "cells", "sheet": sheet.get("sheet_id") or sheet.get("name") or "",
                   "range": span},
    }


def _doc_change(body: dict[str, Any], change: dict[str, Any], region: dict[str, Any] | None
                ) -> dict[str, Any]:
    blocks = body.get("blocks") or []
    ids = [block.get("block_id") for block in blocks if isinstance(block, dict)]
    marked = region if region and region.get("type") == "text" else None
    allowed = set(marked.get("block_ids") or []) if marked else None
    block_id = change.get("block_id")
    text = str(change.get("text") or "")
    if change.get("remove"):
        if block_id not in ids:
            raise Refusal("That paragraph is not in the doc. Read it again.")
        if allowed is not None and block_id not in allowed:
            raise Refusal("That paragraph is outside the marked text. Change only that text.")
        index = ids.index(block_id)
        old = _text(blocks[index].get("spans"))
        return {"location": str(change.get("location") or "Removed paragraph")[:256],
                "runs": _runs(old, ""),
                "operations": [{"op": "doc.patch", "target": block_id,
                                "args": {"patches": [
                                    {"op": "remove", "path": f"/blocks/{index}"}]}}],
                "anchor": {"type": "text", "block_ids": [block_id]}}
    if block_id:
        if block_id not in ids:
            raise Refusal("That paragraph is not in the doc. Read it again.")
        if allowed is not None and block_id not in allowed:
            raise Refusal("That paragraph is outside the marked text. Change only that text.")
        index = ids.index(block_id)
        old = _text(blocks[index].get("spans"))
        return {"location": str(change.get("location") or "Paragraph")[:256],
                "runs": _runs(old, text),
                "operations": [{"op": "doc.patch", "target": block_id, "args": {"patches": [
                    {"op": "set", "path": f"/blocks/{index}/spans", "value": [{"text": text}]}]}}],
                "anchor": {"type": "text", "block_ids": [block_id]}}
    after = change.get("after_block_id")
    if allowed is not None:
        raise Refusal("Text is marked: change that text instead of adding new paragraphs.")
    position = ids.index(after) + 1 if after in ids else len(blocks)
    kind = change.get("type") if change.get("type") in {
        "heading", "paragraph", "bullet", "numbered", "quote"} else "paragraph"
    new_id = f"b-{uuid5(NAMESPACE_URL, json.dumps(change, sort_keys=True)).hex[:8]}"
    return {"location": str(change.get("location") or "New paragraph")[:256],
            "runs": _runs("", text),
            "operations": [{"op": "doc.patch", "target": new_id, "args": {"patches": [
                {"op": "insert", "path": f"/blocks/{position}",
                 "value": {"block_id": new_id, "type": kind, "spans": [{"text": text}]}}]}}],
            "anchor": {"type": "text", "block_ids": [new_id]}}


def _slides_change(body: dict[str, Any], change: dict[str, Any], region: dict[str, Any] | None
                   ) -> dict[str, Any]:
    slides = body.get("slides") or []
    ids = [slide.get("slide_id") for slide in slides if isinstance(slide, dict)]
    slide_id = change.get("slide_id")
    if slide_id not in ids:
        raise Refusal("That slide is not in the deck. Read it again.")
    if region and region.get("container") not in (None, slide_id):
        raise Refusal("That slide is outside the marked area. Change only that area.")
    index = ids.index(slide_id)
    elements = slides[index].get("elements") or []
    element = change.get("element")
    if not isinstance(element, int) or not 0 <= element < len(elements) \
            or elements[element].get("type") != "text":
        raise Refusal("Point at a text element of the slide, as the outline numbers them.")
    old = str(elements[element].get("text") or "")
    text = str(change.get("text") or "")
    return {"location": str(change.get("location") or f"Slide {index + 1}")[:256],
            "runs": _runs(old, text),
            "operations": [{"op": "slides.patch", "target": slide_id, "args": {"patches": [
                {"op": "set", "path": f"/slides/{index}/elements/{element}/text",
                 "value": text}]}}],
            "anchor": {"type": "elements", "container": slide_id,
                       "element_ids": [str(elements[element].get("element_id") or element)]}}


BUILDERS = {"sheet": _sheet_change, "doc": _doc_change, "slides": _slides_change}


class StudioArtifactProposeTool:
    name = "studio_artifact_propose"
    description = (
        "Propose changes to a Studio artifact the person can change. They wait for the "
        "person to accept or reject. Use the version studio_artifact_read returned as "
        "base_revision. Each change has a short location (\"G2:G13\", \"Intro\", \"Slide 3\") "
        "and a reason, plus, by type: a sheet change sets cells "
        "({\"cells\": {\"G2\": \"=E2/C2\"}, \"sheet\": optional tab name}); a doc change sets a "
        "paragraph's text ({\"block_id\", \"text\"}), removes one "
        "({\"block_id\", \"remove\": true}) or adds one "
        "({\"after_block_id\", \"type\", \"text\"}); a deck change sets a text element "
        "({\"slide_id\", \"element\", \"text\"}). When the person marked an area, change only it."
    )
    parameters = {
        "type": "object",
        "properties": {
            "artifact_id": {"type": "string", "maxLength": 64},
            "base_revision": {"type": "integer", "minimum": 1},
            "summary": {"type": "string", "minLength": 1, "maxLength": 300},
            "changes": {
                "type": "array", "minItems": 1, "maxItems": 50,
                "items": {
                    "type": "object",
                    "properties": {
                        "location": {"type": "string", "maxLength": 256},
                        "reason": {"type": "string", "maxLength": 1000},
                        "sheet": {"type": "string", "maxLength": 128},
                        "cells": {"type": "object"},
                        "block_id": {"type": "string", "maxLength": 128},
                        "after_block_id": {"type": "string", "maxLength": 128},
                        "type": {"type": "string", "maxLength": 20},
                        "remove": {"type": "boolean"},
                        "slide_id": {"type": "string", "maxLength": 128},
                        "element": {"type": "integer", "minimum": 0},
                        "text": {"type": "string", "maxLength": 4000},
                    },
                    "required": ["reason"],
                    "additionalProperties": False,
                },
            },
        },
        "required": ["base_revision", "summary", "changes"],
        "additionalProperties": False,
    }
    classification: ToolClassification = "session_change"
    #: Changes stay pending until the person accepts them (owner decision:
    #: Studio agents act without asking first).
    requires_consent = False

    def preview(self, invocation: ToolInvocation) -> str:
        return str(invocation.arguments.get("summary") or "Propose changes")[:120]

    async def run(self, invocation: ToolInvocation, context: Any) -> ToolOutcome:
        from app.modules.viz.studio_documents import (
            ArtifactError,
            Operation,
            RunRequest,
            apply_operations,
        )

        user = _user(context)
        if not user:
            return _fail("Nobody is signed in.", recoverable=False)
        args = invocation.arguments
        try:
            artifact_id = _artifact_id(invocation, context)
            detail = await _service().get(user, artifact_id)
            if detail.get("access") not in {"owner", "edit"}:
                raise Refusal("The person can view this artifact but not change it. Say so; "
                              "they can ask the owner for edit access.")
            build = BUILDERS.get(detail["kind"])
            if build is None:
                raise Refusal(f"Changes to a {KIND_WORDS[detail['kind']]} are made in its "
                              "editor. Tell the person what to change instead.")
            base = int(args.get("base_revision") or 0)
            if base != detail["revision"]:
                raise Refusal("The artifact changed since it was read. Read it again, then "
                              "propose the changes on the new version.")
            opened = _open(context)
            region = None
            if opened.get("artifact_id") == artifact_id and isinstance(opened.get("region"), dict):
                anchor = opened["region"].get("anchor")
                region = anchor if isinstance(anchor, dict) else None
            # Each change is built on the content as the earlier ones leave it,
            # so an added paragraph shifts the places of those after it.
            content = detail["content"]
            changes = []
            for change in args.get("changes") or []:
                built = build(json.loads(json.dumps(content["body"])), change, region)
                built["reason"] = str(change.get("reason") or "")[:1000]
                content, _ = apply_operations(
                    content, [Operation.model_validate(o) for o in built["operations"]])
                changes.append(built)
            run_id = str(getattr(context, "run_id", None) or invocation.tool_call_id or "run")
            run_id = re.sub(r"[^A-Za-z0-9_.:\-]", "-", run_id)[:120]
            request = RunRequest.model_validate({
                "base_revision": base,
                "run_id": f"{run_id}.{(invocation.tool_call_id or 'c')[-6:]}"[:128],
                "summary": str(args.get("summary"))[:300],
                "changes": changes,
                "idempotency_key": _key(invocation, "run"),
            })
            saved = await _service().record_run(user, artifact_id, request)
        except Refusal as refusal:
            return _fail(str(refusal))
        except ArtifactError as error:
            return _fail(_explain(error))
        except ValueError as error:  # a request the contract refuses
            return _fail(f"The changes could not be recorded: {str(error)[:200]}")
        change = change_of(saved, "proposed", request.run_id)
        count = len(changes)
        return _outcome(
            f"Proposed {count} change{'s' if count != 1 else ''} to {saved['title']}",
            {"title": saved["title"], "revision": saved["revision"],
             "pending_changes": saved.get("pending_changes", count)},
            change,
        )


# ── Creating ─────────────────────────────────────────────────────────


def _column(index: int) -> str:
    letters = ""
    index += 1
    while index:
        index, rest = divmod(index - 1, 26)
        letters = chr(65 + rest) + letters
    return letters


def new_content(kind: str, args: dict[str, Any]) -> dict[str, Any]:
    if kind == "doc":
        blocks: list[dict[str, Any]] = [{"block_id": "b-title", "type": "title",
                   "spans": [{"text": str(args.get("title"))[:200]}]}]
        for index, block in enumerate(args.get("blocks") or []):
            if not isinstance(block, dict):
                continue
            kind_of = block.get("type") if block.get("type") in {
                "heading", "paragraph", "bullet", "numbered", "quote"} else "paragraph"
            blocks.append({"block_id": f"b-{index + 1:03d}", "type": kind_of,
                           "spans": [{"text": str(block.get("text") or "")[:4000]}]})
        return {"kind": "doc", "schema": "doc/1", "body": {"blocks": blocks}, "bindings": []}
    rows = [row for row in args.get("rows") or [] if isinstance(row, list)][:500]
    width = max([len(row) for row in rows] + [1])
    cells: dict[str, Any] = {}
    for r, row in enumerate(rows):
        for c, value in enumerate(row[:52]):
            if value is None or value == "":
                continue
            text = str(value)
            cell: dict[str, Any] = ({"formula": text} if text.startswith("=") else
                                    {"value": value if isinstance(value, int | float)
                                     and not isinstance(value, bool) else text[:1000]})
            if r == 0:
                cell["bold"] = True
            cells[f"{_column(c)}{r + 1}"] = cell
    sheet = {"sheet_id": "sheet-1", "name": str(args.get("sheet_name") or "Sheet 1")[:60],
             "columns": [120] + [92] * (max(width, 6) - 1), "row_count": max(len(rows) + 10, 40),
             "header_rows": [1] if rows else [], "total_rows": [], "cells": cells,
             "ranges": [], "rules": [], "comments": []}
    return {"kind": "sheet", "schema": "sheet/1",
            "body": {"sheets": [sheet], "unit": str(args.get("unit") or "")[:40], "decimals": 1},
            "bindings": []}


class StudioArtifactCreateTool:
    name = "studio_artifact_create"
    description = (
        "Make a new doc or sheet for the person, kept in their Artifacts and linked to this "
        "chat. A doc takes blocks ({\"type\": heading|paragraph|bullet|numbered|quote, "
        "\"text\"}); a sheet takes rows of values, the first row as headers, and may use "
        "formulas such as \"=B2/C2\". Write only figures you already have from a query."
    )
    parameters = {
        "type": "object",
        "properties": {
            "kind": {"type": "string", "enum": ["doc", "sheet"]},
            "title": {"type": "string", "minLength": 1, "maxLength": 200},
            "subtitle": {"type": "string", "maxLength": 200},
            "blocks": {"type": "array", "maxItems": 200, "items": {
                "type": "object",
                "properties": {"type": {"type": "string", "maxLength": 20},
                               "text": {"type": "string", "maxLength": 4000}},
                "required": ["text"], "additionalProperties": False}},
            "rows": {"type": "array", "maxItems": 500,
                     "items": {"type": "array", "maxItems": 52}},
            "sheet_name": {"type": "string", "maxLength": 60},
            "unit": {"type": "string", "maxLength": 40},
        },
        "required": ["kind", "title"],
        "additionalProperties": False,
    }
    classification: ToolClassification = "session_change"
    requires_consent = False

    def preview(self, invocation: ToolInvocation) -> str:
        return str(invocation.arguments.get("title") or "New artifact")[:120]

    async def run(self, invocation: ToolInvocation, context: Any) -> ToolOutcome:
        from app.modules.viz.studio_documents import ArtifactError, CreateRequest

        user = _user(context)
        if not user:
            return _fail("Nobody is signed in.", recoverable=False)
        args = invocation.arguments
        kind = args.get("kind")
        if kind not in {"doc", "sheet"}:
            return _fail("Make a doc or a sheet.")
        thread_id = getattr(context, "thread_id", None)
        try:
            request = CreateRequest.model_validate({
                "kind": kind,
                "title": str(args.get("title") or "").strip()[:200] or "Untitled",
                "subtitle": (str(args["subtitle"])[:200] if args.get("subtitle") else None),
                "content": new_content(kind, args),
                "thread_id": thread_id if isinstance(thread_id, str) and re.fullmatch(
                    r"[A-Za-z0-9_.:\-]{1,128}", thread_id) else None,
                "idempotency_key": _key(invocation, "create"),
            })
            created = await _service().create(user, request)
        except ArtifactError as error:
            return _fail(_explain(error))
        except ValueError as error:
            return _fail(f"The artifact could not be made: {str(error)[:200]}")
        change = change_of(created, "created")
        return _outcome(
            f"Created {created['title']}",
            {"title": created["title"], "kind": kind, "revision": created["revision"],
             "artifact_id": created["artifact_id"]},
            change,
        )


TOOLS = (StudioArtifactReadTool(), StudioArtifactProposeTool(), StudioArtifactCreateTool())


def register(registry: Any) -> None:
    for tool in TOOLS:
        if registry.get(tool.name) is None:
            registry.register(tool)


async def brief(user: dict[str, Any], opened: dict[str, Any]) -> str:
    """The artifact on screen, for the turn's prompt; empty when it cannot be read."""
    from app.modules.viz.studio_documents import ArtifactError

    try:
        detail = await _service().get(user, str(UUID(str(opened.get("artifact_id")))))
    except (ArtifactError, TypeError, ValueError):
        return ""
    lines = [
        "\n\n## The artifact open beside the chat",
        f"\"This {KIND_WORDS[detail['kind']]}\" means {json.dumps(detail['title'])} "
        f"(a {KIND_WORDS[detail['kind']]}, version {detail['revision']}). "
        "Read it with studio_artifact_read before you change it.",
    ]
    if detail.get("access") not in {"owner", "edit"}:
        lines.append("The person can only view it: explain changes, do not propose them.")
    region = opened.get("region")
    if isinstance(region, dict) and region.get("label"):
        lines.append(f"The person marked {json.dumps(str(region['label'])[:80])}: change only "
                     "that area.")
    return "\n".join(lines)
