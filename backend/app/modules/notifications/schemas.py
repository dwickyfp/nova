"""Notifications API models: the caller's feed and what they have read."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field

NotificationKind = Literal[
    "task", "share", "health", "access", "astro", "mention", "autopilot"
]


class NotificationItem(BaseModel):
    """One thing that happened to the caller, phrased for the bell (LakeSpace S1)."""

    id: str
    kind: NotificationKind
    title: str
    source: str
    at: datetime
    detail: str | None = None
    read: bool = False
    # What the item opens, by its opaque id: a task graph, workspace, agent, alert,
    # role, Studio thread, dashboard or Autopilot suggestion.
    target_id: str | None = None


class NotificationsResponse(BaseModel):
    items: list[NotificationItem]
    unread: int


class MarkRead(BaseModel):
    """Mark the given items read, or everything shown so far with ``all``."""

    ids: list[str] = Field(default_factory=list, max_length=200)
    all: bool = False
