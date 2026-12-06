"""Owner-scoped Studio usage and conversation traces from PostgreSQL."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from typing import Any

from app.core.metadata_actor import current_actor, metadata_transaction
from app.core.metadata_db import MetadataPermissionDenied
from app.modules.assistant.metadata_repository import AssistantMetadataRepository


@asynccontextmanager
async def _store(owner_name: str) -> AsyncIterator[AssistantMetadataRepository]:
    actor = current_actor()
    if actor.principal != owner_name:
        raise MetadataPermissionDenied()
    async with metadata_transaction(actor, read_only=True) as (connection, bound):
        yield AssistantMetadataRepository(connection, bound)


async def usage_summary(
    *,
    owner_name: str,
    agent_id: str | None = None,
    days: int = 7,
) -> dict[str, Any]:
    if type(days) is not int or not 1 <= days <= 90:
        raise ValueError("Usage window must be between one and 90 days")
    since = (datetime.now(UTC) - timedelta(days=days - 1)).replace(
        hour=0,
        minute=0,
        second=0,
        microsecond=0,
    )
    async with _store(owner_name) as store:
        totals, daily = await store.usage_rollup(since, agent_id)
    by_day = {str(row["day"]): row for row in daily}
    series = []
    for offset in range(days):
        day = (since + timedelta(days=offset)).date().isoformat()
        row = by_day.get(day, {})
        series.append(
            {
                "date": day,
                "sessions": int(row.get("sessions") or 0),
                "tokens": int(row.get("tokens") or 0),
            }
        )
    return {
        "total_sessions": int(totals["sessions"]),
        "total_tokens": int(totals["tokens"]),
        "total_active_users": int(totals["users"]),
        "series": series,
    }


# Security administrators read other people's conversations (decision B, 0092).
AUDITOR_ROLES = frozenset({"ACCOUNTADMIN", "SECURITYADMIN", "security_admin"})


async def list_sessions(
    *,
    owner_name: str,
    agent_id: str,
    limit: int = 100,
) -> list[dict[str, Any]]:
    """Conversations with the agent: the caller's own, or everyone's for an auditor."""
    async with _store(owner_name) as store:
        rows = await store.agent_conversations(agent_id, limit=limit)
    return [
        {
            **row,
            "message_count": int(row["message_count"]),
            "turns": int(row["turns"]),
            "tool_calls": int(row["tool_calls"]),
            "total_tokens": int(row["total_tokens"]),
            "attachments": int(row["attachments"]),
            "duration_ms": None if row["duration_ms"] is None else int(row["duration_ms"]),
        }
        for row in rows
    ]


async def thread_trace(
    *,
    owner_name: str,
    agent_id: str,
    thread_id: str,
    audit: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
) -> dict[str, Any] | None:
    """One conversation with its turns.

    Another person's conversation is returned only after ``audit`` has recorded
    the open; if the audit fails, nothing is returned.
    """
    async with _store(owner_name) as store:
        rows = await store.agent_conversation(thread_id)
    if not rows or rows[0]["agent_id"] != agent_id:
        return None
    thread = rows[0]
    if thread["user_name"] != owner_name:
        if audit is None:
            return None
        await audit(thread)
    turns = []
    for row in rows:
        if row["message_id"] is None:
            continue
        steps = row["steps"]
        if isinstance(steps, str):
            steps = json.loads(steps)
        attachments = row.get("attachments")
        if isinstance(attachments, str):
            attachments = json.loads(attachments)
        turns.append(
            {
                "message_id": row["message_id"],
                "seq": row["seq"],
                "role": row["role"],
                "model_name": row["model_name"],
                "prompt_tokens": row["prompt_tokens"],
                "completion_tokens": row["completion_tokens"],
                "total_tokens": row["total_tokens"],
                "created_at": row["message_created_at"],
                "instructions": row["instructions"],
                "active_role": row["active_role"],
                "content": row["content"] or "",
                "steps": steps or [],
                # Only validated attachment metadata may leave the trace boundary.
                "attachments": [
                    {
                        "name": item["name"],
                        "size_bytes": item["size_bytes"],
                        "media_type": item.get("media_type", "text/plain"),
                        **{
                            key: item[key]
                            for key, minimum in (
                                ("table_rows", 0),
                                ("width_pixels", 1),
                                ("height_pixels", 1),
                            )
                            if type(item.get(key)) is int and item[key] >= minimum
                        },
                    }
                    for item in attachments or []
                    if isinstance(item, dict) and "name" in item and "size_bytes" in item
                ],
            }
        )
    return {
        key: thread[key]
        for key in ("thread_id", "title", "user_name", "agent_id", "created_at", "updated_at")
    } | {
        "total_tokens": sum(turn["total_tokens"] or 0 for turn in turns),
        "turns": turns,
        "read_only": thread["user_name"] != owner_name,
    }
