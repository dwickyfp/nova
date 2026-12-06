"""Calculated-field authoring requests (D5 and D5b).

A formula is checked by the calculation analyzer against the dataset's fields,
the dashboard's other calculated fields and its what-if parameters. A valid
formula is previewed through the same governed aggregate query as a chart.
"Describe it" asks the bounded assistant for a formula and returns it checked;
nothing is saved until the dashboard adds the field.
"""

from __future__ import annotations

from typing import Literal

from pydantic import Field

from .common import Contract, FieldId, Revision
from .filters import RelativeWindow
from .queries import DatasetQueryResult, QueryContext


class CalculationWindow(Contract):
    """A rolling window of a date field that a calculation preview covers."""

    field_id: FieldId
    relative: RelativeWindow


class CalculationCheck(Contract):
    revision: Revision
    draft: bool = Field(default=True, strict=True)
    context: QueryContext
    formula: str = Field(min_length=1, max_length=8000)
    #: The saved field being edited; its own formula is replaced by this one.
    name: str | None = Field(default=None, pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
    #: Preview the formula split by this dimension (D5 shows the first three cities).
    preview_by: FieldId | None = None
    #: Preview over a recent window of a date field ("last 30 days", D5b). Additive:
    #: absent, the preview covers every row the caller may read, as before.
    preview_window: CalculationWindow | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class CalculationProblem(Contract):
    message: str = Field(max_length=500)
    start: int = Field(ge=0)
    end: int = Field(ge=0)


class CalculationResult(Contract):
    valid: bool
    #: What the formula returns, in plain words: Number, Text, Date…
    returns: str | None = None
    level: Literal["row", "aggregate"] | None = None
    #: Dataset fields, calculated fields and parameters it reads.
    references: tuple[str, ...] = Field(default=(), max_length=64)
    problem: CalculationProblem | None = None
    preview: DatasetQueryResult | None = None
    #: The value over every row the caller may read, when the preview is split by
    #: a dimension (D5b's caption). Additive: absent, the result is unchanged.
    total: DatasetQueryResult | None = Field(default=None, exclude_if=lambda value: value is None)
    #: The window the preview and the total cover, echoed from the request (D5b's
    #: ", last 30 days"). Additive: absent, they cover every readable row.
    window: CalculationWindow | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class CalculationDraftRequest(Contract):
    revision: Revision
    draft: bool = Field(default=True, strict=True)
    context: QueryContext
    description: str = Field(min_length=3, max_length=1000)
    name: str | None = Field(default=None, pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
    #: The drafted formula's check previews like a typed one (D5b). Additive.
    preview_by: FieldId | None = Field(default=None, exclude_if=lambda value: value is None)
    preview_window: CalculationWindow | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class CalculationDraft(Contract):
    formula: str = Field(max_length=8000)
    #: What the formula assumes, one sentence each (D5b's bullet list).
    notes: tuple[str, ...] = Field(default=(), max_length=5)
    #: The rows the value covers, in a few words ("all members"), for the total's caption.
    scope: str = Field(default="", max_length=64, exclude_if=lambda value: not value)
    check: CalculationResult


class FunctionDoc(Contract):
    name: str
    kind: Literal["row", "aggregate", "table", "lod"]
    category: str
    syntax: str
    description: str
    #: What it returns, in plain words: Number, Text, Any…
    returns: str
