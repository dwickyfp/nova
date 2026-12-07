"""Stream conditions of the tasks the app scheduler keeps, on the LakeSpace engine (W5 R7).

What: on LakeSpace a stream is the gateway's object, named
``database.schema.stream``. A task the app scheduler keeps (a Python task, or
a task after one) may still wait for one: ``WHEN STREAM s HAS DATA``. This
module answers the three questions the scheduler asks about such a stream
from the gateway's own ``SHOW STREAMS``, never from the app's stream registry,
which only knows streams captured from StarRocks:

* ``bind``: at ``CREATE TASK``, in the creator's own gateway session, the
  stream exists and the creator's role may read it. The task is bound to that
  stream object: its identity carries the stream's creation time, so a stream
  dropped and created again under the same name is a different stream and the
  task refuses to run against it until it is created again.
* ``trigger_state``: each scheduler tick, in the scheduler's stream trigger
  check session (the task's owner under the task's role, confined by the
  gateway to ``SHOW STREAMS``), whether the stream has commits after its
  offset, and the observed offsets that make a run's identity.
* ``has_data``: the same, in the worker's check before a run, in the same
  confined session.

The gateway decides who sees a stream: a stream the role holds no grant on is
not listed, and reads exactly as a missing one.
"""

from __future__ import annotations

import re
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager
from datetime import datetime
from typing import Any

from app.modules.streams.schemas import StreamError

#: An unquoted gateway identifier. Names outside it are refused at
#: ``CREATE TASK`` rather than quoted, so the name the task stores is the
#: name ``SHOW STREAMS`` lists.
_IDENTIFIER = re.compile(r"[A-Za-z_][A-Za-z0-9_$]*")
#: A task whose ``WHEN`` is bound to something other than a gateway stream
#: (one created against the retired StarRocks stream registry).
NOT_A_LAKESPACE_STREAM = (
    "the task's WHEN names a stream from before LakeSpace streams; create the task again"
)
#: The prefix of a gateway stream's bound identity in a task's ``WHEN``.
IDENTITY_PREFIX = "lakespace:"


def stream_parts(text: str) -> tuple[str, str, str]:
    """``database.schema.stream`` as its three lower-case parts."""
    parts = tuple(part.lower() for part in text.split("."))
    if len(parts) != 3 or not all(_IDENTIFIER.fullmatch(part) for part in parts):
        raise StreamError(
            "STREAM_DEPENDENCY_INVALID",
            f"{text}: a stream condition names database.schema.stream with plain names",
        )
    return parts  # type: ignore[return-value]


def _row(columns: list[str], values: list[Any] | tuple[Any, ...]) -> dict[str, Any]:
    return dict(zip(columns, values, strict=False))


async def _listed(session: Any, role: str, text: str) -> dict[str, Any]:
    """The stream's ``SHOW STREAMS`` row, as ``role`` sees it."""
    database, schema, name = stream_parts(text)
    try:
        result = await session.execute(
            f"SHOW STREAMS IN SCHEMA {database}.{schema}", role=role, max_rows=10_000,
        )
    except Exception:  # noqa: BLE001 - an engine error names no data; doubt is not "no data"
        raise StreamError(
            "STREAM_UNAVAILABLE", f"stream {text} could not be checked on LakeSpace"
        ) from None
    if getattr(result, "error", None):
        raise StreamError("STREAM_ACCESS_DENIED", f"stream {text}: {result.error}")
    columns = list(result.columns or [])
    for values in result.rows or []:
        row = _row(columns, values)
        if str(row.get("name") or "").lower() == name:
            return row
    raise StreamError("STREAM_NOT_FOUND", f"stream {text} does not exist or is not accessible")


def _identity(text: str, row: Mapping[str, Any]) -> str:
    created: Any = row.get("created_at")
    stamp = created.isoformat() if isinstance(created, datetime) else str(created or "")
    return f"{IDENTITY_PREFIX}{'.'.join(stream_parts(text))}@{stamp}"


async def bind(session: Any, role: str, text: str) -> str:
    """The identity of the stream ``text`` names, read in the creator's session."""
    return _identity(text, await _listed(session, role, text))


async def trigger_state(
    session: Any, role: str, bound: str, text: str
) -> tuple[bool, list[Any]]:
    """Whether the bound stream has data now, and the offsets that were observed.

    A stream created again under the same name is refused (``STREAM_STALE``),
    and so is a stream the gateway reports stale or with its source gone.
    """
    row = await _listed(session, role, text)
    if _identity(text, row) != bound:
        raise StreamError(
            "STREAM_STALE",
            f"stream {text} was dropped and created again; create the task again",
        )
    state = str(row.get("state") or "").upper()
    if state != "ACTIVE":
        raise StreamError(
            "STREAM_STALE", f"stream {text} is {state.lower() or 'unavailable'}"
        )
    pending = int(row.get("pending_commits") or 0)
    observed = [row.get("offset_snapshot_id"), row.get("current_snapshot_id")]
    return pending > 0, observed


async def has_data(session: Any, role: str, bound: str, text: str) -> bool:
    """Whether the bound stream has commits after its offset."""
    pending, _ = await trigger_state(session, role, bound, text)
    return pending


def is_gateway_binding(bound: Mapping[str, str]) -> bool:
    """Whether a task's ``WHEN`` is bound to gateway streams."""
    return any(value.startswith(IDENTITY_PREFIX) for value in bound.values())


@asynccontextmanager
async def trigger_check_session(task: Mapping[str, Any]) -> AsyncIterator[Any]:
    """The scheduler's (and the worker's) stream trigger check for ``task``.

    The task worker's account acts as the task's owner under the task's role
    for ``task:<id>``, with the stream trigger check in its ``act`` claim. The
    gateway confines the session to ``SHOW STREAMS`` and audits it under the
    owner and the task. A missing account or a refused sign-in is an error,
    never "no data".
    """
    from app.core.config import settings
    from app.sql_frontend.engine import current_engine
    from app.sql_frontend.engine.assertion import TASK_WORKER_IMPERSONATION
    from app.sql_frontend.engine.port import ActingAs

    service, service_role = (
        settings.WORKER_IMPERSONATION_USER, settings.WORKER_IMPERSONATION_ROLE,
    )
    owner, role = task.get("created_by"), task.get("owner_role")
    if not service or not service_role:
        raise StreamError(
            "STREAM_ACCESS_DENIED", "no task worker account is configured to check streams"
        )
    if not owner or not role or not task.get("id"):
        raise StreamError("STREAM_ACCESS_DENIED", "the task records no owner and role")
    try:
        acting = ActingAs(
            str(owner), str(role), f"task:{task['id']}", stream_trigger_check=True,
        )
        opened = current_engine().connect_as_service_principal(
            service, settings.WORKER_IMPERSONATION_PASSWORD,
            purpose=TASK_WORKER_IMPERSONATION, role=service_role, acting_as=acting,
        )
        session = await opened.__aenter__()
    except Exception:  # noqa: BLE001 - connector errors may carry parameters
        raise StreamError(
            "STREAM_ACCESS_DENIED", "the stream trigger check could not sign in as the owner"
        ) from None
    try:
        yield session
    finally:
        await opened.__aexit__(None, None, None)
