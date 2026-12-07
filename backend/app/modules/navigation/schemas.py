"""Sidebar API models (RULES §10c, frames S4 and S5)."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, field_validator

SectionId = Literal["develop", "ai", "semantics", "ml", "governance", "monitor", "admin"]

#: The seven sections in their designed order, with the pages each holds.
SECTIONS: dict[SectionId, tuple[str, ...]] = {
    "develop": ("/workspaces", "/database-explorer", "/tasks", "/connections"),
    "ai": ("/agents", "/agents/skills", "/agents/tools", "/ai-search"),
    "semantics": ("/semantic-views", "/business-ontology"),
    "ml": ("/entities", "/feature-store", "/ml-models"),
    "governance": ("/users", "/roles", "/access-control", "/monitoring/audit"),
    "monitor": (
        "/monitoring/queries",
        "/monitoring/loads",
        "/monitoring/ai",
        "/monitoring/cluster",
        "/monitoring/health",
    ),
    "admin": ("/ai-providers", "/settings", "/migration"),
}
PAGES = frozenset(page for pages in SECTIONS.values() for page in pages)
#: Pages a person cannot hide on their own; their section can still be switched
#: off (frame S5, coordinator decision 2026-12-05).
REQUIRED_PAGES = frozenset({"/monitoring/cluster", "/monitoring/health"})


class SidebarLayout(BaseModel):
    """What the person chose in Customize sidebar: section order and what they hid."""

    order: list[SectionId] = Field(default_factory=lambda: list(SECTIONS))
    hidden: list[SectionId] = Field(default_factory=list)
    hidden_pages: list[str] = Field(default_factory=list, max_length=len(PAGES))

    @field_validator("order")
    @classmethod
    def complete(cls, order: list[SectionId]) -> list[SectionId]:
        if sorted(order) != sorted(SECTIONS):
            raise ValueError("Order must name every sidebar section once")
        return order

    @field_validator("hidden")
    @classmethod
    def unique(cls, hidden: list[SectionId]) -> list[SectionId]:
        return list(dict.fromkeys(hidden))

    @field_validator("hidden_pages")
    @classmethod
    def known(cls, pages: list[str]) -> list[str]:
        unknown = [page for page in pages if page not in PAGES]
        if unknown:
            raise ValueError("Unknown sidebar page")
        if any(page in REQUIRED_PAGES for page in pages):
            raise ValueError("Cluster Monitor and Production Health cannot be hidden")
        return list(dict.fromkeys(pages))


class Sidebar(BaseModel):
    """The caller's layout and the sections their active role may use."""

    layout: SidebarLayout
    available: list[SectionId]
    role: str | None = None
