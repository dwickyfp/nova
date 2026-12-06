"""Aggregate dataset queries used by charts, filter options and dashboards.

A query names dataset fields by ID; it never carries SQL, expressions or
renderer options. Filter values are typed scalars bound as engine parameters.
A dashboard's calculated fields (``calc:<name>``) are read from that dashboard
as the caller, named by ``context``; what-if values are typed decimals checked
against their parameter's bounds.
"""

from __future__ import annotations

from typing import Literal, Self
from uuid import UUID

from pydantic import Field, model_validator

from .common import Contract, DecimalValue, FieldId, LogicalType, Name, Revision, Scalar
from .filters import FilterTree
from .parameters import ParameterInput

MAX_QUERY_OFFSET = 10_000

#: ``agg`` is a calculated field that aggregates by itself, such as SUM(a) / SUM(b).
QueryAggregation = Literal["sum", "avg", "min", "max", "count", "count_distinct", "agg"]
DateGrain = Literal["day", "week", "month", "quarter", "year"]


class QueryDimension(Contract):
    field_id: FieldId
    date_grain: DateGrain | None = None


class QueryMeasure(Contract):
    # A count without a field counts rows.
    field_id: FieldId | None = None
    aggregation: QueryAggregation

    @model_validator(mode="after")
    def field_required(self) -> Self:
        if self.field_id is None and self.aggregation != "count":
            raise ValueError("Only a row count may omit its field")
        return self


class WhatIfValue(Contract):
    parameter_id: str = Field(pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
    value: DecimalValue


class QueryContext(Contract):
    """The dashboard whose calculated fields and what-if parameters a query may use.

    The server reads that dashboard revision as the caller; a caller who cannot
    read it cannot use its fields.
    """

    dashboard_id: UUID
    revision: Revision
    draft: bool = Field(default=True, strict=True)
    what_if: tuple[WhatIfValue, ...] = Field(default=(), max_length=16)

    @model_validator(mode="after")
    def unique_values(self) -> Self:
        if len({item.parameter_id for item in self.what_if}) != len(self.what_if):
            raise ValueError("Each what-if parameter takes one value")
        return self


class QuerySort(Contract):
    column: str = Field(pattern=r"^[dm][0-9]{1,2}$")
    direction: Literal["asc", "desc"] = "asc"


class DatasetQueryRequest(Contract):
    revision: Revision
    draft: bool = Field(default=True, strict=True)
    dimensions: tuple[QueryDimension, ...] = Field(default=(), max_length=8)
    measures: tuple[QueryMeasure, ...] = Field(default=(), max_length=16)
    filters: FilterTree | None = None
    sort: tuple[QuerySort, ...] = Field(default=(), max_length=8)
    limit: int = Field(default=1000, strict=True, ge=1, le=10_000)
    # A page starts this many rows into the total order. The planner always
    # breaks sort ties by every dimension, so consecutive pages neither overlap
    # nor skip rows; the cap keeps the engine's ordered window bounded.
    offset: int = Field(default=0, strict=True, ge=0, le=MAX_QUERY_OFFSET)
    parameters: tuple[ParameterInput, ...] = Field(default=(), max_length=32)
    context: QueryContext | None = Field(default=None, exclude_if=lambda value: value is None)

    @model_validator(mode="after")
    def shape(self) -> Self:
        if not self.dimensions and not self.measures:
            raise ValueError("A query needs a dimension or a measure")
        calculated = any(item.field_id and item.field_id.startswith("calc:")
                         for item in self.measures)
        if calculated and self.context is None:
            raise ValueError("A calculated field is read through its dashboard")
        if any(item.aggregation == "agg" and not (item.field_id or "").startswith("calc:")
               for item in self.measures):
            raise ValueError("Only a calculated field aggregates by itself")
        if any(item.field_id.startswith("calc:") for item in self.dimensions):
            raise ValueError("A calculated field is used as a measure")
        columns = {f"d{i}" for i in range(len(self.dimensions))} | {
            f"m{i}" for i in range(len(self.measures))
        }
        keys = [item.column for item in self.sort]
        if not set(keys) <= columns or len(set(keys)) != len(keys):
            raise ValueError("Sort keys must name distinct result columns")
        return self


class QueryColumn(Contract):
    key: str
    name: Name
    logical_type: LogicalType
    role: Literal["dimension", "measure"]
    field_id: FieldId | None = None
    aggregation: QueryAggregation | None = None
    date_grain: DateGrain | None = None
    timezone: str | None = None


class DatasetQueryResult(Contract):
    dataset_id: UUID
    revision: Revision
    columns: tuple[QueryColumn, ...]
    rows: tuple[tuple[Scalar | None, ...], ...]
    # More rows follow this page in the same order.
    truncated: bool
    offset: int = Field(default=0, strict=True, ge=0, le=MAX_QUERY_OFFSET)
    # Where the next page starts, or null when no further page can be requested.
    next_offset: int | None = Field(default=None, strict=True, ge=1, le=MAX_QUERY_OFFSET)
