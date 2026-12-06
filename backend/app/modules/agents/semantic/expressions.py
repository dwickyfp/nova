"""Read semantic expressions: their columns and outermost aggregates.

On the LakeSpace engine the gateway's grammar answers (``AnalyzeExpressions``,
asked as the syntax analysis service and cached per process, W5 R11). On
StarRocks the app's grammar answers until it is removed at W5 step 11. Both
give the same ``ExpressionStructure``; nothing here falls back from one to the
other.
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
    from app.sql_frontend.engine import current_engine

    if current_engine().analyzes_statements:
        return _gateway_structure(value)
    return _local_structure(value)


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


def _local_structure(value: str) -> ExpressionStructure:
    """StarRocks only: the app grammar's reading of the expression. The
    LakeSpace path never imports the grammar (W5 R11)."""
    from app.sql_dialect.grammar import StarRocksParser

    tree = _parse_tree(value)
    columns: list[ExpressionColumn] = []
    for node in walk(tree):
        if not isinstance(node, StarRocksParser.ColumnReferenceContext):
            continue
        reference = node.parentCtx
        while isinstance(reference.parentCtx, StarRocksParser.DereferenceContext):
            reference = reference.parentCtx
        if not isinstance(reference, StarRocksParser.DereferenceContext):
            reference = node
        parts = tuple(part.strip("`") for part in reference.getText().split("."))
        column = ExpressionColumn(parts=parts, start=reference.start.start,
                                  end=reference.stop.stop + 1)
        if column not in columns:
            columns.append(column)
    aggregates: list[ExpressionAggregate] = []
    for node in walk(tree):
        if not isinstance(node, StarRocksParser.AggregationFunctionContext):
            continue
        parent = node.parentCtx
        while parent is not None and not isinstance(
            parent, StarRocksParser.AggregationFunctionContext
        ):
            parent = parent.parentCtx
        if parent is not None:
            continue
        start, end = node.start.start, node.stop.stop + 1
        text = node.getText()
        argument = next(
            (child for child in node.children or []
             if isinstance(child, StarRocksParser.ExpressionContext)),
            None,
        )
        terms = _additive_terms(argument) if argument is not None else []
        aggregates.append(ExpressionAggregate(
            function=text.split("(", 1)[0].strip().upper(),
            distinct="DISTINCT" in text.upper()[:16],
            text=text,
            columns=tuple(i for i, c in enumerate(columns) if start <= c.start and c.end <= end),
            terms=tuple(term.getText() for term in terms) if len(terms) >= 2 else (),
        ))
    canonical = tree.getText().replace("`", "").replace(" ", "").casefold()
    whole = len(aggregates) == 1 and canonical == (
        aggregates[0].text.replace("`", "").replace(" ", "").casefold()
    )
    return ExpressionStructure(columns=tuple(columns), aggregates=tuple(aggregates), whole=whole)


def _additive_terms(expression: Any) -> list:
    """The top-level ``+``/``-`` operands of an expression, left to right."""
    from app.sql_dialect.grammar import StarRocksParser

    node = expression
    # Unwrap the single-child wrappers the grammar puts around a value expression.
    while (
        not isinstance(node, StarRocksParser.ArithmeticBinaryContext)
        and len(getattr(node, "children", None) or []) == 1
    ):
        node = node.children[0]
    if not isinstance(node, StarRocksParser.ArithmeticBinaryContext):
        return []
    operator = getattr(getattr(node, "operator", None), "text", "")
    if operator not in {"+", "-"}:
        return []
    return [*(_additive_terms(node.left) or [node.left]), node.right]


def _parse_tree(value: str) -> Any:
    from antlr4 import CommonTokenStream, Token

    from app.modules.query.dialect.parser import (
        CaseInsensitiveInputStream,
        _RecordingErrorListener,
    )
    from app.sql_dialect.grammar import StarRocksLexer, StarRocksParser

    listener = _RecordingErrorListener()
    lexer = StarRocksLexer(CaseInsensitiveInputStream(value))
    lexer.removeErrorListeners()
    lexer.addErrorListener(listener)
    stream = CommonTokenStream(lexer)
    parser = StarRocksParser(stream)
    parser.removeErrorListeners()
    parser.addErrorListener(listener)
    tree = parser.expression()
    stream.fill()
    if any(
        token.type
        in {
            StarRocksLexer.SIMPLE_COMMENT,
            StarRocksLexer.BRACKETED_COMMENT,
            StarRocksLexer.OPTIMIZER_HINT,
        }
        for token in stream.tokens
    ):
        raise SemanticPlanError(_COMMENT)
    if listener.errors or stream.LA(1) != Token.EOF:
        raise SemanticPlanError(_INVALID)
    for node in walk(tree):
        if type(node).__name__ in {
            "SubqueryContext",
            "QueryRelationContext",
            "UserVariableContext",
            "SystemVariableContext",
            "OverContext",
        }:
            raise SemanticPlanError(_REFUSED)
    return tree


def walk(node: Any) -> Any:
    yield node
    for child in getattr(node, "children", ()) or ():
        yield from walk(child)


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
