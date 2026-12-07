"""SSE event contract for the assistant stream (frozen in spec §4).

The event names and payload shapes are the contract Stage D consumes. They are
centralised here so the backend and its tests use one spelling and the frontend
has a single source to mirror.

Wire format: ``event: <name>\\ndata: <json>\\n\\n``. Payloads are JSON objects.

 * ``text_delta``  — ``{"text": "..."}``
 * ``thinking``    — ``{"phase", "text", "status"}`` live agentic step
 * ``plan``        — ``{"steps": [{"id", "text", "status"}]}`` the task plan
 * ``model_reasoning`` — ``{"text", "status"}`` a fragment of the provider's
   reasoning summary for the current model call, redacted; ``status:"done"``
   closes it. Providers that send no reasoning produce none.
 * ``narration``   — ``{"text"}`` what the model said before it called a tool,
   redacted and without figures (those are only stated in a verified answer)
 * ``tool_call``   — a ``ToolCallView`` with ``status:"pending"``
 * ``tool_progress`` — a live, redacted stage inside one tool execution
 * ``tool_status`` — ``{"tool_call_id", "status", "reason"?}`` (reason: failed only)
 * ``dashboard_changed`` — ``{"tool_call_id", "dashboard_id", "revision"}``
 * ``studio_artifact`` — a Studio artifact made or changed by a tool (see
   :data:`EVENT_STUDIO_ARTIFACT`)
   after a tool committed a native Dataviz dashboard revision
 * ``content_block_done`` — closes one ordered response content block
 * ``done``        — ``{"message_id", "finish_reason"}``
 * ``error``       — ``{"code", "message"}`` (message already redacted)
 * ``ping``        — ``{}``

``thinking`` and ``plan`` make the agentic work transparent: the client shows the
plan the assistant adopted, then a running commentary of the steps it takes
(loading a skill, running a query). They carry only LakeSpace's own phase labels and
short, redacted status lines. ``model_reasoning`` carries the reasoning summary
a provider chooses to stream, passed through the same credential screen as the
answer; it is shown as activity, is never evidence, and is never sent back to
the model.

Consent is **not** carried on this stream: the client resolves a pending call
with a separate HTTP request, and the server then emits ``tool_status`` on the
still-open stream. That keeps the approval half-duplex out of SSE.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from contextvars import ContextVar
from datetime import date, datetime
from decimal import Decimal
from typing import Any

from app.modules.assistant.schemas import ToolCallView

#: Event names — the contract.
EVENT_TEXT_DELTA = "text_delta"
EVENT_THINKING = "thinking"
EVENT_PLAN = "plan"
EVENT_TOOL_CALL = "tool_call"
EVENT_TOOL_PROGRESS = "tool_progress"
EVENT_TOOL_STATUS = "tool_status"
EVENT_CONTENT_BLOCK_DONE = "content_block_done"
EVENT_DONE = "done"
EVENT_ERROR = "error"
EVENT_PING = "ping"
EVENT_CLIENT_ACTION = "client_action"
#: Agent Studio additions (Phase 12): structured content blocks a business answer
#: can carry (a result grid, a chart, a source citation), rendered by the chat.
EVENT_TABLE = "table"
EVENT_CHART = "chart"
EVENT_CITATION = "citation"
#: A visible tool result summary, sent after success. Skill bodies stay in the
#: model's tool result and are not emitted on this stream.
EVENT_TOOL_DETAIL = "tool_detail"
#: A Dataviz dashboard committed a new revision through a tool: the page
#: reloads that dashboard. ``{"tool_call_id", "dashboard_id", "revision"}``.
EVENT_DASHBOARD_CHANGED = "dashboard_changed"
#: A native dashboard change Astro proposes, before it is approved and saved:
#: the page points at what it targets. ``{"tool_call_id", "dashboard_id",
#: "action", "widget_ids", "page_id"}``. Whether it was saved comes from
#: ``tool_status`` and ``dashboard_changed`` for the same call.
EVENT_DASHBOARD_ACTIVITY = "dashboard_activity"
#: A Studio artifact (sheet, doc, deck) was made or got changes waiting for
#: review through a tool: the transcript shows its card and an open artifact
#: reloads. ``{"tool_call_id", "artifact_id", "kind", "title", "revision",
#: "pending_changes", "action": "created"|"proposed", "run_id"?}``.
EVENT_STUDIO_ARTIFACT = "studio_artifact"
#: Human in the loop: the turn waits for its user. ``input_required`` carries
#: ``{"request_id", "kind", "request", "expires_at", "tool_call_id"?}``;
#: ``input_resolved`` carries ``{"request_id", "status", "summary", "answer"?}``.
#: An approval's request id is its tool call id.
EVENT_INPUT_REQUIRED = "input_required"
EVENT_INPUT_RESOLVED = "input_resolved"
#: A call ran again after the same tool failed in this turn (A3b): the failed
#: card says the step was retried. ``{"failed_tool_call_id", "tool_call_id",
#: "purpose"?}``; ``purpose`` is the new call's redacted, bounded reason.
EVENT_TOOL_RETRY = "tool_retry"
#: The conversation got its summary title while the turn ran (A2).
#: ``{"thread_id", "title"}``.
EVENT_THREAD_TITLE = "thread_title"

#: Media type the route must set on the response.
SSE_MEDIA_TYPE = "text/event-stream"

_run_id: ContextVar[str | None] = ContextVar("assistant_run_id", default=None)
_sequence: ContextVar[int] = ContextVar("assistant_event_sequence", default=0)


def begin_run(run_id: str) -> None:
    """Start a request-local event envelope for one agent turn."""
    _run_id.set(run_id)
    _sequence.set(0)


def format_sse(event: str, data: dict[str, Any]) -> str:
    """Serialise one SSE frame.

    ``data`` is JSON-encoded on one line. Values are already safe by the time
    they reach here (redacted SQL, generic errors); this function does not
    redact.

    Engine values are not natively JSON-serialisable: a ``DECIMAL`` column
    arrives as :class:`decimal.Decimal` and a date column as
    :class:`datetime.date`. A structured content block (a result grid, a chart)
    carries exactly those, so they are coerced here rather than at each tool.
    ``Decimal`` becomes a string to preserve exact precision (a float would lose
    it on a money column); dates and datetimes use ISO 8601.
    """
    payload = dict(data)
    current_run = _run_id.get()
    if current_run is not None:
        sequence = _sequence.get()
        payload.setdefault("run_id", current_run)
        payload.setdefault("sequence", sequence)
        _sequence.set(sequence + 1)
    return (
        f"event: {event}\ndata: "
        f"{json.dumps(payload, separators=(',', ':'), default=_json_default)}\n\n"
    )


def _json_default(value: Any) -> Any:
    """JSON fallback for engine-native types in structured content blocks."""
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, datetime | date):
        return value.isoformat()
    if isinstance(value, bytes | bytearray):
        return value.decode("utf-8", errors="replace")
    raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")


def text_delta(
    text: str,
    *,
    content_index: int | None = None,
    content_id: str | None = None,
    verification: str | None = None,
) -> str:
    """A text fragment in the ordered response stream.

    ``verification`` is ``"verified"`` when every figure in the answer was
    checked against the turn's results, or ``"adjusted"`` when unsupported
    figures were removed or replaced before the text was sent.

    ``content_index`` is the authored position in the final response, not the
    time at which the bytes became available.  Older callers may omit the
    ordering fields; clients retain a compatibility path for those frames.
    """
    payload: dict[str, Any] = {"text": text}
    _with_content_position(payload, content_index, content_id)
    if verification is not None:
        payload["verification"] = verification
    return format_sse(EVENT_TEXT_DELTA, payload)


#: Phases a ``thinking`` frame can carry, in the order they occur in a turn.
PHASES = ("plan", "skill", "act", "observe", "answer")


def thinking(phase: str, text: str, status: str = "running") -> str:
    """One transparent agentic step.

    ``phase`` is one of ``PHASES``; ``status`` is ``running`` or ``done``. The
    text is a short, redacted status line LakeSpace owns — never model chain-of-
    thought.
    """
    return format_sse(EVENT_THINKING, {"phase": phase, "text": text, "status": status})


EVENT_MODEL_REASONING = "model_reasoning"
EVENT_NARRATION = "narration"


def model_reasoning(text: str, status: str = "running") -> str:
    """A redacted fragment of the provider's reasoning summary, or its end."""
    return format_sse(EVENT_MODEL_REASONING, {"text": text, "status": status})


def narration(text: str) -> str:
    """What the model said before calling a tool, redacted and without figures."""
    return format_sse(EVENT_NARRATION, {"text": text})


def plan(steps: list[dict[str, Any]]) -> str:
    """The task plan the assistant adopted.

    Each step is ``{"id": str, "text": str, "status": "pending"|"running"|"done"}``.
    """
    return format_sse(EVENT_PLAN, {"steps": steps})


def tool_call(view: ToolCallView) -> str:
    return format_sse(EVENT_TOOL_CALL, view.model_dump(mode="json"))


def tool_status(
    tool_call_id: str, status: str, *, reason: str | None = None,
    access_denied: dict[str, Any] | None = None,
) -> str:
    """A tool call's state. ``reason`` is a short, redacted line for a failure.

    ``access_denied`` names the table the active role could not read and the
    caller's own roles that can (frame L9's access card).
    """
    payload: dict[str, Any] = {"tool_call_id": tool_call_id, "status": status}
    if reason:
        payload["reason"] = reason
    if access_denied:
        payload["access_denied"] = access_denied
    return format_sse(EVENT_TOOL_STATUS, payload)


def input_required(
    request_id: str,
    request: dict[str, Any],
    *,
    expires_at: str,
    tool_call_id: str | None = None,
) -> str:
    """The turn pauses for its user; ``request`` is already bounded and redacted."""
    payload: dict[str, Any] = {
        "request_id": request_id,
        "kind": request.get("kind"),
        "request": request,
        "expires_at": expires_at,
    }
    if tool_call_id:
        payload["tool_call_id"] = tool_call_id
    return format_sse(EVENT_INPUT_REQUIRED, payload)


def input_resolved(
    request_id: str,
    status: str,
    summary: str,
    *,
    answer: dict[str, Any] | None = None,
) -> str:
    """How a human-input request settled, as the journal replays it."""
    payload: dict[str, Any] = {"request_id": request_id, "status": status, "summary": summary}
    if answer:
        payload["answer"] = answer
    return format_sse(EVENT_INPUT_RESOLVED, payload)


def client_action(action: dict[str, Any]) -> str:
    """Request one typed action on the active LakeSpace surface."""
    return format_sse(EVENT_CLIENT_ACTION, action)


def tool_progress(
    tool_call_id: str,
    *,
    stage: str,
    text: str,
    sql_preview: str | None = None,
) -> str:
    """A factual progress update emitted while a tool is still running.

    This is deliberately not model chain-of-thought.  It reports observable
    lifecycle states such as SQL generation, validation, and execution.  SQL
    must already be credential-redacted by the tool boundary.
    """
    payload: dict[str, Any] = {
        "tool_call_id": tool_call_id,
        "stage": stage,
        "text": text,
    }
    if sql_preview is not None:
        payload["sql_preview"] = sql_preview
    return format_sse(EVENT_TOOL_PROGRESS, payload)


def table(
    payload: dict[str, Any],
    *,
    content_index: int | None = None,
    content_id: str | None = None,
    tool_call_id: str | None = None,
) -> str:
    """A result grid: ``{"title", "columns", "rows"}``. Rows are already redacted."""
    ordered = dict(payload)
    _with_content_position(ordered, content_index, content_id)
    if tool_call_id is not None:
        ordered["tool_call_id"] = tool_call_id
    return format_sse(EVENT_TABLE, ordered)


EVENT_COMPONENT = "component"
#: A chart draft in the answer, and the turn's one suggestion to save it.
EVENT_ARTIFACT_DRAFT = "artifact_draft"
EVENT_SAVE_SUGGESTED = "save_suggested"


def component(
    name: str,
    version: int,
    props: dict[str, Any],
    *,
    content_index: int | None = None,
    content_id: str | None = None,
) -> str:
    """A Studio registry component (``ui_components.json``) with validated props."""
    payload: dict[str, Any] = {"component": name, "version": version, "props": props}
    _with_content_position(payload, content_index, content_id)
    return format_sse(EVENT_COMPONENT, payload)


def chart(
    tool_call_id: str,
    chart_spec: str,
    *,
    viz_spec: dict[str, Any] | None = None,
    presmodel: dict[str, Any] | None = None,
    source_tool_call_id: str | None = None,
    content_index: int | None = None,
    content_id: str | None = None,
) -> str:
    """A chart: ``chart_spec`` is a Vega-Lite v5 JSON string.

    ``viz_spec``/``presmodel`` carry the viz-core worksheet and its computed
    presentation model; a client that understands them renders those and keeps
    the Vega mirror for replay paths that do not. ``source_tool_call_id`` names
    the query call whose result a separate chart tool drew.

    The shape mirrors Snowflake Cortex Agents' ``response.chart`` so a client
    that understands one understands the other.
    """
    payload: dict[str, Any] = {
        "tool_call_id": tool_call_id,
        "chart_spec": chart_spec,
    }
    if viz_spec is not None:
        payload["viz_spec"] = viz_spec
    if presmodel is not None:
        payload["presmodel"] = presmodel
    if source_tool_call_id:
        payload["source_tool_call_id"] = source_tool_call_id
    _with_content_position(payload, content_index, content_id)
    return format_sse(EVENT_CHART, payload)


def citation(
    payload: dict[str, Any],
    *,
    content_index: int | None = None,
    content_id: str | None = None,
) -> str:
    """A source reference: ``{"title", "source", "snippet"}``."""
    ordered = dict(payload)
    _with_content_position(ordered, content_index, content_id)
    return format_sse(EVENT_CITATION, ordered)


def content_block_done(content_index: int, content_id: str) -> str:
    """Seal an ordered block so a later block may become visible.

    Clients render a block immediately, but hold every higher index until all
    preceding blocks are sealed.  A table at index 1 therefore cannot jump
    ahead of streaming text at index 0, while a table authored at index 0 is
    free to appear before later prose.
    """
    return format_sse(
        EVENT_CONTENT_BLOCK_DONE,
        {"content_index": content_index, "content_id": content_id},
    )


def studio_artifact(tool_call_id: str, change: dict[str, Any]) -> str:
    """A saved Studio artifact revision, as the transcript card shows it."""
    payload: dict[str, Any] = {
        "tool_call_id": tool_call_id,
        "artifact_id": str(change["artifact_id"]),
        "kind": str(change["kind"]),
        "title": str(change["title"])[:200],
        "revision": int(change["revision"]),
        "pending_changes": int(change.get("pending_changes") or 0),
        "action": "created" if change.get("action") == "created" else "proposed",
    }
    if change.get("run_id"):
        payload["run_id"] = str(change["run_id"])[:128]
    return format_sse(EVENT_STUDIO_ARTIFACT, payload)


def dashboard_changed(tool_call_id: str, change: dict[str, Any]) -> str:
    """A committed native dashboard revision, confirmed by its operation receipt."""
    payload: dict[str, Any] = {
        "tool_call_id": tool_call_id,
        "dashboard_id": str(change["dashboard_id"]),
        "revision": int(change["revision"]),
    }
    for flag in ("created", "published"):
        if change.get(flag):
            payload[flag] = True
    return format_sse(EVENT_DASHBOARD_CHANGED, payload)


DASHBOARD_ACTIONS = frozenset({"add", "change", "move", "remove", "arrange", "filter",
                               "data", "publish"})


def dashboard_activity(tool_call_id: str, target: dict[str, Any]) -> str | None:
    """What a proposed native dashboard change targets; ``None`` when it is unclear."""
    action = target.get("action")
    dashboard_id = target.get("dashboard_id")
    if action not in DASHBOARD_ACTIONS or not dashboard_id:
        return None
    widgets = [str(item) for item in (target.get("widget_ids") or [])][:12]
    payload: dict[str, Any] = {"tool_call_id": tool_call_id, "dashboard_id": str(dashboard_id),
                               "action": action, "widget_ids": widgets}
    if target.get("page_id"):
        payload["page_id"] = str(target["page_id"])
    return format_sse(EVENT_DASHBOARD_ACTIVITY, payload)


def tool_retry(failed_tool_call_id: str, tool_call_id: str, purpose: str | None = None) -> str:
    """The failed call ``failed_tool_call_id`` was retried as ``tool_call_id``."""
    payload: dict[str, Any] = {
        "failed_tool_call_id": failed_tool_call_id,
        "tool_call_id": tool_call_id,
    }
    if purpose:
        payload["purpose"] = purpose
    return format_sse(EVENT_TOOL_RETRY, payload)


def thread_title(thread_id: str, title: str) -> str:
    """The conversation's summary title, written while the turn ran."""
    return format_sse(EVENT_THREAD_TITLE, {"thread_id": thread_id, "title": title})


def tool_detail(tool_call_id: str, text: str) -> str:
    """What a tool did, so an opened step has something to show.

    ``text`` is the tool's own already-redacted output: a loaded skill's body,
    or a short result summary. Sent once per successful call, and recorded on
    the trace so a reopened conversation shows the same thing.
    """
    return format_sse(EVENT_TOOL_DETAIL, {"tool_call_id": tool_call_id, "text": text})


def done(
    message_id: str,
    finish_reason: str = "stop",
    *,
    usage: dict[str, Any] | None = None,
    source: dict[str, Any] | None = None,
) -> str:
    """The terminal frame.

    ``usage`` is the provider's token report for the whole turn, summed across
    its model calls. It rides the terminal frame so a live turn can show its
    cost without a second request, and it matches what is stored for a reload.
    Omitted when the provider reported nothing, never sent as zero.
    """
    payload: dict[str, Any] = {
        "message_id": message_id,
        "finish_reason": finish_reason,
    }
    if usage:
        payload["usage"] = usage
    if source:
        # Where the answer came from; stored with the message for a reload.
        payload["source"] = source
    return format_sse(EVENT_DONE, payload)


def error(code: str, message: str) -> str:
    return format_sse(EVENT_ERROR, {"code": code, "message": message})


def suggestions(items: list[str]) -> str:
    """Follow-up questions the panel can offer after an answer."""
    return format_sse("suggestions", {"suggestions": list(items)[:5]})


def ping() -> str:
    return format_sse(EVENT_PING, {})


def _with_content_position(
    payload: dict[str, Any], content_index: int | None, content_id: str | None
) -> None:
    if content_index is not None:
        payload["content_index"] = content_index
    if content_id is not None:
        payload["content_id"] = content_id


async def stream_from_events(events: AsyncIterator[str]) -> AsyncIterator[str]:
    """Pass-through helper so the route can compose event generators uniformly.

    Present so tests can drive the route with a plain async iterator of frames
    without re-implementing the SSE encoding.
    """
    async for frame in events:
        yield frame
