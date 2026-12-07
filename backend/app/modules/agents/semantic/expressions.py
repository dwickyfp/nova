"""Read semantic expressions: their columns and outermost aggregates.

The LakeSpace engine's grammar answers (``AnalyzeExpressions``, through
``app.sql_frontend.engine.syntax``).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from app.modules.agents.semantic.planning import SemanticPlanError

_INVALID = "Invalid or unbounded semantic expression."

_REFUSED = "Subqueries, variables, and windows are not semantic expressions."

_COMMENT = "Comments are not allowed in semantic expressions."



@dataclass(frozen=True)
class ExpressionColumn:
    #: Name parts as written, without quotes.
    parts: tuple[str, ...]
    #: Character offsets into the expression, end exclusive.
    start: int
    end: int



@dataclass(frozen=True)
class ExpressionAggregate:
    #: The function name, upper case.
    function: str
    distinct: bool
    #: The call's text, for comparing aggregates.
    text: str
    #: Indexes into ``ExpressionStructure.columns`` of the columns it reads.
    columns: tuple[int, ...]
    #: A one-argument call's top-level ``+``/``-`` operands, when two or more.
    terms: tuple[str, ...]



@dataclass(frozen=True)
class ExpressionStructure:
    columns: tuple[ExpressionColumn, ...]
    #: The outermost aggregate calls, in order.
    aggregates: tuple[ExpressionAggregate, ...]
    #: The expression is one aggregate call.
    whole: bool



def quote_identifier(value: str) -> str:
    if value.startswith("`") and value.endswith("`"):
        value = value[1:-1]
    if not value or not all(char.isalnum() or char in "_$ " for char in value):
        raise SemanticPlanError("Invalid semantic identifier.")
    if value[0].isdigit():
        raise SemanticPlanError("Invalid semantic identifier.")
    return "`" + value + "`"



def quote_source(value: str) -> str:
    parts = value.split(".")
    if not 1 <= len(parts) <= 3:
        raise SemanticPlanError("Invalid semantic source.")
    return ".".join(quote_identifier(part) for part in parts)



def parse_expression(value: str) -> ExpressionStructure:
    """The structure of a semantic expression; ``SemanticPlanError`` when it is not one."""
    if not value.strip() or len(value) > 16000:
        raise SemanticPlanError("Semantic expression is empty or too large.")
    return _gateway_structure(value)



def _gateway_structure(value: str) -> ExpressionStructure:
    from app.sql_frontend.engine.syntax import require_expression

    analysis = require_expression(value)
    if analysis.refused == "comment":
        raise SemanticPlanError(_COMMENT)
    if analysis.refused is not None:
        raise SemanticPlanError(_REFUSED)
    if analysis.error is not None:
        raise SemanticPlanError(_INVALID)
    encoded = value.encode()

    def offset(byte: int) -> int:
        return len(encoded[:byte].decode())

    return ExpressionStructure(
        columns=tuple(
            ExpressionColumn(parts=c.parts, start=offset(c.start), end=offset(c.end))
            for c in analysis.columns
        ),
        aggregates=tuple(
            ExpressionAggregate(function=a.function.upper(), distinct=a.distinct, text=a.text,
                                columns=a.columns, terms=a.terms)
            for a in analysis.aggregates
        ),
        whole=analysis.whole,
    )



def qualify_expression(value: str, dataset: str, model: Any = None) -> str:
    structure = parse_expression(value)
    replacements: list[tuple[int, int, str]] = []
    for column in structure.columns:
        if len(column.parts) == 2:
            reference_dataset, reference_field = column.parts
            replacement = ".".join(quote_identifier(part) for part in column.parts)
        elif len(column.parts) == 1:
            reference_dataset, reference_field = dataset, column.parts[0]
            replacement = quote_identifier(dataset) + "." + quote_identifier(reference_field)
        else:
            raise SemanticPlanError("Semantic columns require a dataset and field.")
        if model is not None:
            source = model.dataset(reference_dataset)
            if source is None:
                raise SemanticPlanError("Expression references an unavailable dataset.")
            field = source.field(reference_field)
            if field is not None and field.expression.strip("`") != reference_field:
                replacement = "(" + qualify_expression(field.expression, reference_dataset) + ")"
        replacements.append((column.start, column.end, replacement))
    for start, end, replacement in sorted(set(replacements), reverse=True):
        value = value[:start] + replacement + value[end:]
    return value



def referenced_datasets(value: str, default: str) -> set[str]:
    return {
        column.parts[0] if len(column.parts) > 1 else default
        for column in parse_expression(value).columns
    }
