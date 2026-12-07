"""Home figures, activity, pins and layout.

Every read runs as the caller. Query and token figures count the caller's own
statements and messages; audit row-level security already limits activity to
what the caller's active role may see (an administration role sees every
event, anyone else their own). Pins and the layout are the caller's own
preferences: a pin is only a pointer, so the page resolves each one through
its owner and shows only what the caller can open now.
"""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import ValidationError

from app.common.metadata_audit import AuditReader, audit_filter
from app.common.preference_store import read_value, write_values
from app.core.exceptions import LakeSpaceException
from app.core.metadata_scope import actor_for, metadata_transaction

from .schemas import (
    ActivityItem,
    ActivityResponse,
    Compare,
    Figure,
    HomeLayout,
    HomeSummary,
    Period,
    Pins,
)

log = logging.getLogger(__name__)

PINS_KEY = "home.pins"
LAYOUT_KEY = "home.layout"

#: Audit event kinds the Activity card describes.
ACTIVITY_EVENTS = ("security_admin", "ml", "task_graph_run")
_ADMIN_ROLES = frozenset({"ACCOUNTADMIN", "SECURITYADMIN", "user_admin", "security_admin"})


class HomePreferencesUnavailable(LakeSpaceException):
    """The preference store refused a Home key (its access rule is not installed)."""

    def __init__(self) -> None:
        super().__init__(
            "Home preferences cannot be saved yet. An administrator must apply the "
            "pending metadata update.",
            status_code=503,
        )


def _zone(name: str | None) -> ZoneInfo:
    try:
        return ZoneInfo(name or "UTC")
    except (ZoneInfoNotFoundError, ValueError):
        raise LakeSpaceException("Unknown time zone", status_code=422) from None


def windows(
    period: Period, now: datetime, tz: ZoneInfo, compare: Compare = "previous"
) -> tuple[tuple[datetime, datetime], tuple[datetime, datetime]]:
    """The current window and the one it is compared with, both ``[start, end)``.

    Today runs from local midnight to now; it compares with the same stretch of
    yesterday, or of the same day last week. 7 and 30 days compare with the
    window just before, or with the same window a week earlier.
    """
    local = now.astimezone(tz)
    if period == "today":
        start = local.replace(hour=0, minute=0, second=0, microsecond=0)
    else:
        start = local - timedelta(days=7 if period == "7d" else 30)
    back = timedelta(days=7) if compare == "last_week" else local - start
    if period == "today" and compare == "previous":
        back = timedelta(days=1)
    return (start, local), (start - back, local - back)


async def _query_count(
    reader: AuditReader, principal: str, window: tuple[datetime, datetime]
) -> int:
    selection = audit_filter(
        event_type="query", user_name=principal, since=window[0], until=window[1]
    )
    summary = await reader.summary(selection)
    return int(summary["total"] or 0)


async def _rows_scanned(user: dict, window: tuple[datetime, datetime]) -> int | None:
    """Rows the caller's statements scanned in ``window``, or None when unknown.

    Only the LakeSpace engine records rows scanned per statement (its per-query
    statistics, ``rows_scanned``); the audit log and the StarRocks SQL protocol
    carry rows returned, which is a different measure, so it is never shown
    under this label. This build has no reader for those statistics, so the
    figure is unknown and Home shows a dash.
    """
    del user, window
    return None


async def _tokens(connection: Any, principal: str, window: tuple[datetime, datetime]) -> int:
    cursor = await connection.execute(
        "SELECT coalesce(sum(total_tokens),0)::bigint AS tokens "
        "FROM nova_meta.config_assistant_messages "
        "WHERE user_name=%s AND role='assistant' AND created_at>=%s AND created_at<%s",
        (principal, window[0], window[1]),
    )
    row = await cursor.fetchone()
    return int((row or {}).get("tokens") or 0)


async def summary(
    user: dict,
    period: Period,
    tz_name: str | None,
    now: datetime | None = None,
    compare: Compare = "previous",
) -> HomeSummary:
    tz = _zone(tz_name)
    current, previous = windows(period, now or datetime.now(UTC), tz, compare)
    actor = actor_for(user)
    async with metadata_transaction(actor, read_only=True) as scope:
        reader = AuditReader(scope.connection)
        queries = await _query_count(reader, actor.principal, current)
        queries_before = await _query_count(reader, actor.principal, previous)
        try:
            tokens: int | None = await _tokens(scope.connection, actor.principal, current)
            tokens_before: int | None = await _tokens(scope.connection, actor.principal, previous)
        except Exception:  # noqa: BLE001 - one unavailable figure must not blank the page
            log.warning("Home: assistant usage unavailable", exc_info=True)
            tokens = tokens_before = None
    from app.modules.task_orchestration.router import failed_graph_runs

    try:
        failed: int | None = await failed_graph_runs(user, *current)
        failed_before: int | None = await failed_graph_runs(user, *previous)
    except Exception:  # noqa: BLE001
        log.warning("Home: task runs unavailable", exc_info=True)
        failed = failed_before = None
    rows = await _rows_scanned(user, current)
    rows_before = await _rows_scanned(user, previous) if rows is not None else None
    return HomeSummary(
        period=period,
        compare=compare,
        window_start=current[0],
        window_end=current[1],
        queries=Figure(value=queries, previous=queries_before),
        rows=Figure(value=rows, previous=rows_before),
        failed_tasks=Figure(value=failed, previous=failed_before),
        ai_tokens=Figure(value=tokens, previous=tokens_before),
    )


def _activity_text(event: dict[str, Any]) -> str | None:
    action = str(event.get("action") or "").upper()
    name = str(event.get("object_name") or "")
    left, _, right = name.partition(":")
    if event.get("event_type") == "security_admin":
        texts = {
            "GRANT_ROLE": f"granted {left} to {right}",
            "REVOKE_ROLE": f"revoked {left} from {right}",
            "GRANT_ROLE_TO_ROLE": f"granted {left} to role {right}",
            "REVOKE_ROLE_FROM_ROLE": f"revoked {left} from role {right}",
            "CREATE_ROLE": f"created role {name}",
            "DROP_ROLE": f"dropped role {name}",
            "GRANT_ACCESS": f"changed access rule {name}",
            "REVOKE_ACCESS": f"removed access rule {name}",
            "PUT_DATA_SCOPE": f"changed row filter {name}",
            "PUT_MASK": f"changed mask {name}",
        }
        return texts.get(action)
    if event.get("event_type") == "ml":
        if action == "TRAIN":
            return f"trained {name}"
        if action == "QUEUE_TRAINING":
            return f"queued training {name}"
        if action == "MATERIALIZE_PREDICTION":
            return f"wrote predictions with {name}"
        return None
    if event.get("event_type") == "task_graph_run":
        graph = str(event.get("database_name") or name)
        task = graph.rpartition(".")[2]
        if action == "GRAPH_RUN_SUCCESS":
            return f"{task} finished"
        if action == "GRAPH_RUN_FAILED":
            return f"{task} failed"
        if action == "GRAPH_RUN_CANCELLED":
            return f"{task} was cancelled"
    return None


async def activity(user: dict, limit: int = 6) -> ActivityResponse:
    actor = actor_for(user)
    items: list[ActivityItem] = []
    async with metadata_transaction(actor, read_only=True) as scope:
        reader = AuditReader(scope.connection)
        for event_type in ACTIVITY_EVENTS:
            rows = await reader.events(
                audit_filter(event_type=event_type),
                (
                    "record_id",
                    "event_type",
                    "event_time",
                    "user_name",
                    "action",
                    "object_name",
                    "database_name",
                ),
                limit=limit * 3,
            )
            for row in rows:
                text = _activity_text(row)
                if text:
                    items.append(
                        ActivityItem(
                            id=str(row["record_id"]),
                            user_name=None
                            if row["event_type"] == "task_graph_run"
                            else row.get("user_name"),
                            text=text,
                            kind=str(row["event_type"]),
                            event_time=row["event_time"],
                        )
                    )
    items.sort(key=lambda item: item.event_time, reverse=True)
    return ActivityResponse(
        items=items[:limit], scope="all" if actor.active_role in _ADMIN_ROLES else "own"
    )


# ── Pins and layout (the caller's own preferences) ─────────────────────


async def _read(user: dict, key: str) -> str | None:
    actor = actor_for(user)
    try:
        return await read_value(actor, actor.principal, key)
    except Exception:  # noqa: BLE001 - defaults are safe for a missing or refused key
        log.warning("Home: could not read %s", key)
        return None


async def _write(user: dict, key: str, value: str) -> None:
    actor = actor_for(user)
    from app.core.metadata_db import MetadataConflict, MetadataPermissionDenied

    try:
        await write_values(actor, actor.principal, {key: value})
    except MetadataConflict:
        raise
    except MetadataPermissionDenied:
        raise HomePreferencesUnavailable() from None


async def get_pins(user: dict) -> Pins:
    stored = await _read(user, PINS_KEY)
    if not stored:
        return Pins()
    try:
        return Pins.model_validate(json.loads(stored))
    except (ValueError, ValidationError):
        return Pins()


async def put_pins(user: dict, pins: Pins) -> Pins:
    await _write(user, PINS_KEY, pins.model_dump_json())
    return pins


async def get_layout(user: dict) -> HomeLayout:
    stored = await _read(user, LAYOUT_KEY)
    if not stored:
        return HomeLayout()
    try:
        return HomeLayout.model_validate(json.loads(stored))
    except (ValueError, ValidationError):
        return HomeLayout()


async def put_layout(user: dict, layout: HomeLayout) -> HomeLayout:
    await _write(user, LAYOUT_KEY, layout.model_dump_json())
    return layout
