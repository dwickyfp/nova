"""Home API contract (``/api/v1/home``)."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, field_validator

Period = Literal["today", "7d", "30d"]
Compare = Literal["previous", "last_week"]
MetricId = Literal["queries", "rows", "failed_tasks", "ai_tokens"]
PinKind = Literal["file", "dashboard", "agent", "semantic_view"]
SectionId = Literal["metrics", "query_volume", "pinned", "recent_work", "activity", "suggestions"]

#: Most items a person can pin; the picker refuses more.
MAX_PINS = 12
DEFAULT_SECTIONS: tuple[SectionId, ...] = (
    "metrics",
    "query_volume",
    "pinned",
    "recent_work",
    "activity",
    "suggestions",
)
DEFAULT_HIDDEN: tuple[SectionId, ...] = ("suggestions",)


class Figure(BaseModel):
    """One headline figure and the same measure over the comparison window."""

    value: int | None
    previous: int | None = None


class HomeSummary(BaseModel):
    period: Period
    compare: Compare
    window_start: datetime
    window_end: datetime
    queries: Figure
    #: Rows scanned by the caller's statements, from the LakeSpace engine's per-query
    #: statistics (``rows_scanned``). ``value`` is None where no engine reports it.
    rows: Figure
    failed_tasks: Figure
    ai_tokens: Figure


class ActivityItem(BaseModel):
    id: str
    user_name: str | None
    #: Plain sentence without the actor, e.g. ``granted FINANCE to maya``.
    text: str
    kind: str
    event_time: datetime


class ActivityResponse(BaseModel):
    items: list[ActivityItem]
    #: ``all`` for an administration role, ``own`` otherwise (audit RLS decides).
    scope: Literal["all", "own"]


class Pin(BaseModel):
    kind: PinKind
    id: str = Field(min_length=1, max_length=256)

    @field_validator("id")
    @classmethod
    def no_control(cls, value: str) -> str:
        if any(ord(char) < 32 for char in value):
            raise ValueError("Invalid pin id")
        return value


class Pins(BaseModel):
    items: list[Pin] = Field(default_factory=list, max_length=MAX_PINS)

    @field_validator("items")
    @classmethod
    def unique(cls, items: list[Pin]) -> list[Pin]:
        seen: set[tuple[str, str]] = set()
        out: list[Pin] = []
        for item in items:
            key = (item.kind, item.id)
            if key not in seen:
                seen.add(key)
                out.append(item)
        return out


class HomeLayout(BaseModel):
    #: Section order; every section appears once.
    order: list[SectionId] = Field(default_factory=lambda: list(DEFAULT_SECTIONS))
    hidden: list[SectionId] = Field(default_factory=lambda: list(DEFAULT_HIDDEN))
    period: Period = "today"
    #: Headline figures hidden with "Hide from Home".
    hidden_metrics: list[MetricId] = Field(default_factory=list)

    @field_validator("order")
    @classmethod
    def complete(cls, order: list[SectionId]) -> list[SectionId]:
        if sorted(order) != sorted(DEFAULT_SECTIONS):
            raise ValueError("Order must name every Home section once")
        return order

    @field_validator("hidden", "hidden_metrics")
    @classmethod
    def distinct(cls, hidden: list[str]) -> list[str]:
        return list(dict.fromkeys(hidden))
