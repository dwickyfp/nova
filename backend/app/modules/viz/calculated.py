"""Dashboard calculated fields and what-if values in native queries (D5, D18).

A calculated field is written in LakeSpace's calculation language (``calc``), never
SQL. The analyzer checks it against the dataset's fields; the lowerer turns it
into one expression over the dataset's authorized source query, so it runs
inside the same governed aggregate SELECT as any other measure: as the caller's
role, with row filters and masks applied by the engine.

Charts name a calculated field as ``calc:<name>``. The field itself lives on a
dashboard, so a query reaches it only through a dashboard the caller can read
(``DatasetQueryRequest.context``). What-if parameters reach formulas as typed
constants: their values are validated against the parameter's bounds and
lowered as numeric literals, never interpolated from text.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from decimal import Decimal
from uuid import UUID

from pydantic import BaseModel

from app.modules.viz.calc.analyzer import CalcInfo, DataType, Resolver, _Checker
from app.modules.viz.calc.functions import FUNCTIONS
from app.modules.viz.calc.lower import Lowerer
from app.modules.viz.calc.syntax import CalcError, Node
from app.sql_frontend.binding.starrocks import _identifier
from app.sql_frontend.errors import SemanticError

from .contracts.charts import ChartDefinition, Measure
from .contracts.common import LogicalType
from .contracts.dashboards import CalculatedField, DashboardDefinition, WhatIfParameter
from .contracts.datasets import DatasetDefinition, DatasetField

#: How a chart or query names a dashboard calculated field.
CALC_PREFIX = "calc:"

_CALC_TYPES: dict[str, DataType] = {
    "string": "string", "boolean": "boolean", "integer": "number", "decimal": "number",
    "float": "number", "date": "date", "timestamp": "datetime", "geometry": "unknown",
}
_LOGICAL: dict[str, LogicalType] = {
    "number": "decimal", "string": "string", "boolean": "boolean", "date": "date",
    "datetime": "timestamp",
}
#: Aggregations a row-level calculated field may take.
ROW_AGGREGATIONS = {"sum", "avg", "min", "max", "count", "count_distinct"}


def _returns(rule: str) -> str:
    return {"number": "Number", "string": "Text", "boolean": "True or false", "date": "Date",
            "datetime": "Date and time"}.get(rule, "Any")


#: What each function returns, in the words the formula editor shows.
FUNCTION_RETURNS: dict[str, str] = {
    name: _returns(spec.returns) for name, spec in FUNCTIONS.items()
}


def calc_name(field_id: str) -> str | None:
    """The calculated field a chart or query field ID names, if it names one."""
    return field_id[len(CALC_PREFIX):] if field_id.startswith(CALC_PREFIX) else None


@dataclass(frozen=True)
class Checked:
    """A checked formula: what it returns and the fields it reads."""

    info: CalcInfo

    @property
    def returns(self) -> str:
        return {"number": "Number", "string": "Text", "boolean": "True or false", "date": "Date",
                "datetime": "Date and time"}.get(self.info.data_type, "Unknown")


def _literal(value: Decimal) -> str:
    text = format(value, "f")
    return f"({text})" if value < 0 else text


class Calculations:
    """The calculated fields and what-if values one query of one dataset may use."""

    def __init__(
        self, fields: Iterable[DatasetField], calculations: Iterable[CalculatedField] = (),
        constants: Mapping[str, Decimal] | None = None,
    ) -> None:
        self.fields = {field.name: field for field in fields}
        self.columns: dict[str, DataType] = {
            name: _CALC_TYPES.get(field.logical_type, "unknown")
            for name, field in self.fields.items()
        }
        self.formulas = {item.name: item.formula for item in calculations}
        self.constants = dict(constants or {})
        clash = (set(self.formulas) | set(self.constants)) & set(self.columns)
        if clash:
            raise CalcError(f"[{sorted(clash)[0]}] is already a field of this dataset.")

    def _resolver(self, formulas: Mapping[str, str]) -> Resolver:
        return Resolver(dict(self.columns), dict(formulas),
                        {name: "number" for name in self.constants})

    def check(self, formula: str, *, name: str | None = None) -> Checked:
        """Check one formula as it is written; ``name`` replaces that saved field."""
        others = {key: value for key, value in self.formulas.items() if key != name}
        probe = name or "__nova_draft"
        info = self._resolver({**others, probe: formula}).calc(probe)
        if info.level == "table":
            raise CalcError("Table calculations are set on the visual, not in a calculated field.")
        return Checked(info)

    def check_all(self) -> dict[str, Checked]:
        resolver = self._resolver(self.formulas)
        checked: dict[str, Checked] = {}
        for name in self.formulas:
            try:
                info = resolver.calc(name)
            except CalcError as error:
                raise CalcError(f"[{name}]: {error.message}") from error
            if info.level == "table":
                raise CalcError(f"[{name}] uses a table calculation; set it on the visual instead.")
            checked[name] = Checked(info)
        return checked

    def _column(self, name: str) -> str:
        if name in self.constants:
            return _literal(self.constants[name])
        field = self.fields.get(name)
        if field is None:
            raise CalcError(f"The field [{name}] does not exist.")
        return _identifier(field.source_column)

    def lowered(self, node: Node) -> str:
        checker = _Checker(self._resolver({}))
        checker.check(node)
        return Lowerer(types=checker.types, column=self._column).sql(node)

    def measure(self, name: str, aggregation: str) -> tuple[str, LogicalType]:
        """The SELECT expression for a calculated measure and its result type."""
        if name not in self.formulas:
            raise SemanticError("Query references an unknown calculated field")
        try:
            info = self._resolver(self.formulas).calc(name)
            expression = self.lowered(info.expanded)
        except CalcError as error:
            raise SemanticError(f"Calculated field [{name}] is invalid: {error.message}") from None
        logical = _LOGICAL.get(info.data_type)
        if logical is None:
            raise SemanticError(f"Calculated field [{name}] has no usable type")
        if info.level == "aggregate":
            if aggregation != "agg":
                raise SemanticError(f"[{name}] already aggregates; use it as it is")
            return (f"CAST({expression} AS DECIMAL(38,9))", logical) if logical == "decimal" else (
                expression, logical)
        if info.level == "table":
            raise SemanticError(f"[{name}] uses a table calculation")
        if aggregation not in ROW_AGGREGATIONS:
            raise SemanticError(f"[{name}] is a row value; choose how to aggregate it")
        if aggregation == "count":
            return f"COUNT({expression})", "integer"
        if aggregation == "count_distinct":
            return f"COUNT(DISTINCT {expression})", "integer"
        if aggregation in {"min", "max"}:
            return f"{aggregation.upper()}({expression})", logical
        if logical != "decimal":
            raise SemanticError("Sum and average require a number")
        return (f"CAST({aggregation.upper()}(CAST({expression} AS DECIMAL(38,9)))"
                " AS DECIMAL(38,9))"), "decimal"


def what_if_values(
    dashboard: DashboardDefinition, inputs: Mapping[str, Decimal],
) -> dict[str, Decimal]:
    """Each what-if parameter's value as formulas see it: the input, else its default.

    A value outside the parameter's bounds is refused; a percent reaches formulas
    as a fraction (20 → 0.2).
    """
    parameters = {item.parameter_id: item for item in dashboard.parameters
                  if isinstance(item, WhatIfParameter)}
    unknown = set(inputs) - set(parameters)
    if unknown:
        raise SemanticError("The query sets an unknown what-if parameter")
    values: dict[str, Decimal] = {}
    for name, parameter in parameters.items():
        value = inputs.get(name, Decimal(parameter.default.value))
        if not parameter.accepts(value):
            raise SemanticError(f"{parameter.title} is outside its range")
        values[name] = value / 100 if parameter.unit == "percent" else value
    return values


def dataset_calculations(
    dashboard: DashboardDefinition, dataset: DatasetDefinition,
    inputs: Mapping[str, Decimal] | None = None,
) -> Calculations:
    """The calculated fields a dashboard adds to one of its datasets."""
    return Calculations(
        dataset.fields,
        [item for item in dashboard.calculations if item.dataset_id == dataset.dataset_id],
        what_if_values(dashboard, inputs or {}),
    )


def chart_calculations(chart: ChartDefinition) -> set[str]:
    """The calculated fields a chart's measures name."""
    names: set[str] = set()
    stack: list[object] = [chart.encoding, *chart.table_calculations, *chart.annotations]
    if chart.top_n is not None:
        stack.append(chart.top_n)
    while stack:
        node = stack.pop()
        if isinstance(node, Measure):
            name = calc_name(node.field_id)
            if name is not None:
                names.add(name)
        elif isinstance(node, BaseModel):
            stack.extend(getattr(node, key) for key in type(node).model_fields)
        elif isinstance(node, tuple):
            stack.extend(node)
    return names


def validate_dashboard_calculations(
    dashboard: DashboardDefinition,
    datasets: Mapping[tuple[UUID, int], DatasetDefinition],
    charts: Mapping[tuple[UUID, int], ChartDefinition],
) -> None:
    """Every formula checks against its pinned dataset; every chart's ``calc:`` field exists."""
    pinned = {item.dataset_id: item.revision for item in dashboard.datasets}
    for dataset_id in {item.dataset_id for item in dashboard.calculations}:
        dataset = datasets.get((dataset_id, pinned[dataset_id]))
        if dataset is None:
            raise ValueError("A calculated field's dataset is not pinned by this dashboard")
        try:
            dataset_calculations(dashboard, dataset).check_all()
        except (CalcError, SemanticError) as error:
            raise ValueError(f"Calculated field is invalid: {error}") from None
    by_dataset: dict[UUID, set[str]] = {}
    for item in dashboard.calculations:
        by_dataset.setdefault(item.dataset_id, set()).add(item.name)
    for _, visual in dashboard.visuals():
        chart = charts[(visual.chart_ref.chart_id, visual.chart_ref.revision)]
        missing = chart_calculations(chart) - by_dataset.get(chart.dataset_id, set())
        if missing:
            raise ValueError(
                f"A visual uses a calculated field this dashboard lacks: {sorted(missing)[0]}")
