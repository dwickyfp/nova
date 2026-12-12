"""Caller-bound Autopilot structural evidence returned by Flight."""

from __future__ import annotations

import json
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


class AutopilotStructure(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    format: Literal["lakespace-autopilot/1"]
    family: str = Field(pattern=r"^[0-9a-f]{64}$")
    # Literals replaced by typed placeholders; absent from an older gateway.
    canonical: str | None = Field(default=None, max_length=65536)
    tables: list[str] = Field(min_length=1)
    enrolled: list[str]
    columns: list[str]
    order: list[int] | None
    aggregate: bool
    replay: str | None

    @model_validator(mode="after")
    def valid_order(self) -> AutopilotStructure:
        if any(i < 0 or i >= len(self.columns) for i in self.order or []):
            raise ValueError("Invalid ordering key in gateway response")
        return self

    def ordered(self, columns: list[str], rows: list[list]) -> bool:
        if self.order is None or columns != self.columns:
            raise ValueError("ordering_expression_unproven")
        if not self.order:
            return False
        seen: dict[str, str] = {}
        for row in rows:
            key = json.dumps([row[i] for i in self.order], default=str)
            whole = json.dumps(row, default=str)
            if key in seen and seen[key] != whole:
                raise ValueError("ordering_ties_are_not_deterministic")
            seen[key] = whole
        return True
