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
from .queries import DatasetQueryResult, QueryContext


class CalculationCheck(Contract):
    revision: Revision
    draft: bool = Field(default=True, strict=True)
    context: QueryContext
    formula: str = Field(min_length=1, max_length=8000)
    #: The saved field being edited; its own formula is replaced by this one.
    name: str | None = Field(default=None, pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
    #: Preview the formula split by this dimension (D5 shows the first three cities).
    preview_by: FieldId | None = None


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


class CalculationDraftRequest(Contract):
    revision: Revision
    draft: bool = Field(default=True, strict=True)
    context: QueryContext
    description: str = Field(min_length=3, max_length=1000)
    name: str | None = Field(default=None, pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")


class CalculationDraft(Contract):
    formula: str = Field(max_length=8000)
    #: What the formula assumes, one sentence each (D5b's bullet list).
    notes: tuple[str, ...] = Field(default=(), max_length=5)
    check: CalculationResult


class FunctionDoc(Contract):
    name: str
    kind: Literal["row", "aggregate", "table", "lod"]
    category: str
    syntax: str
    description: str
    #: What it returns, in plain words: Number, Text, Any…
    returns: str
