"""The gateway's analysis of semantic expressions (R11, ``lakespace-expressions/1``).

``GatewaySession.analyze_expressions`` sends a semantic model's metric and
field expressions to the gateway's ``AnalyzeExpressions`` action, which
parses each one with the engine's grammar. This module reads the result:
per expression, its column references with byte spans, its outermost
aggregates and whether it is one aggregate, or why it is refused, or its
syntax error. Nothing here parses SQL.

Spans are byte offsets into the UTF-8 text of the expression;
``ExpressionAnalysis.column_text`` and ``replace_columns`` slice the encoded
text.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from app.sql_frontend.engine.analysis import AnalysisError, AnalysisFormatError, _error, _require

REQUEST_FORMAT = "lakespace-expressions-request/1"
FORMAT = "lakespace-expressions/1"
ACTION = "AnalyzeExpressions"
#: The gateway's limits per request and per expression.
MAX_EXPRESSIONS = 512
MAX_EXPRESSION_BYTES = 16_000

#: Why a parsed expression is not a semantic expression.
REFUSALS = frozenset({"comment", "subquery", "variable", "window"})


@dataclass(frozen=True)
class ExpressionColumn:
    #: The name parts as written, without quotes.
    parts: tuple[str, ...]
    quoted: tuple[bool, ...]
    #: Byte offsets into the UTF-8 expression, end exclusive.
    start: int
    end: int


@dataclass(frozen=True)
class ExpressionAggregate:
    #: The engine's function name (``SUM``; ``STDDEV_SAMP`` for ``STDDEV``).
    function: str
    distinct: bool
    #: The call as the engine prints it.
    text: str
    #: Indexes into ``ExpressionAnalysis.columns`` of the columns it reads.
    columns: tuple[int, ...]
    #: With one argument whose top level adds or subtracts: the operands, as printed.
    terms: tuple[str, ...]


@dataclass(frozen=True)
class ExpressionAnalysis:
    columns: tuple[ExpressionColumn, ...] = ()
    #: The outermost aggregate calls, in order.
    aggregates: tuple[ExpressionAggregate, ...] = ()
    #: The expression is one aggregate call, inside any parentheses.
    whole: bool = False
    #: ``comment``, ``subquery``, ``variable`` or ``window``.
    refused: str | None = None
    error: AnalysisError | None = None

    @staticmethod
    def column_text(expression: str, column: ExpressionColumn) -> str:
        return expression.encode()[column.start : column.end].decode()

    @staticmethod
    def replace_columns(
        expression: str,
        columns: Sequence[ExpressionColumn],
        replacement: Callable[[ExpressionColumn], str],
    ) -> str:
        """``expression`` with each column's span replaced, right to left."""
        text = expression.encode()
        for column in sorted(columns, key=lambda c: c.start, reverse=True):
            text = text[: column.start] + replacement(column).encode() + text[column.end :]
        return text.decode()


def _column(value: Any) -> ExpressionColumn:
    c = _require(value, Mapping, "column")
    parts = tuple(_require(p, str, "column.parts") for p in _require(c.get("parts"), list, "parts"))
    quoted = tuple(
        _require(q, bool, "column.quoted") for q in _require(c.get("quoted"), list, "quoted")
    )
    start = _require(c.get("start"), int, "column.start")
    end = _require(c.get("end"), int, "column.end")
    if not parts or len(parts) != len(quoted) or not 0 <= start < end:
        raise AnalysisFormatError("column is not valid")
    return ExpressionColumn(parts=parts, quoted=quoted, start=start, end=end)


def _aggregate(value: Any, columns: int) -> ExpressionAggregate:
    a = _require(value, Mapping, "aggregate")
    indexes = tuple(
        _require(i, int, "aggregate.columns") for i in _require(a.get("columns"), list, "columns")
    )
    if any(not 0 <= i < columns for i in indexes):
        raise AnalysisFormatError("aggregate.columns is not valid")
    return ExpressionAggregate(
        function=_require(a.get("function"), str, "aggregate.function"),
        distinct=_require(a.get("distinct"), bool, "aggregate.distinct"),
        text=_require(a.get("text"), str, "aggregate.text"),
        columns=indexes,
        terms=tuple(
            _require(t, str, "aggregate.terms") for t in _require(a.get("terms"), list, "terms")
        ),
    )


def _expression(value: Any) -> ExpressionAnalysis:
    e = _require(value, Mapping, "expression")
    if "error" in e:
        return ExpressionAnalysis(error=_error(e["error"]))
    if "refused" in e:
        refused = _require(e["refused"], str, "refused")
        if refused not in REFUSALS:
            raise AnalysisFormatError("refused is not valid")
        return ExpressionAnalysis(refused=refused)
    columns = tuple(_column(c) for c in _require(e.get("columns"), list, "columns"))
    return ExpressionAnalysis(
        columns=columns,
        aggregates=tuple(
            _aggregate(a, len(columns)) for a in _require(e.get("aggregates"), list, "aggregates")
        ),
        whole=_require(e.get("whole"), bool, "whole"),
    )


@dataclass(frozen=True)
class AnalyzedExpressions:
    #: The version of the engine's answers; answers are cached by it and the text.
    dialect: str
    analyses: tuple[ExpressionAnalysis, ...]


def parse_expressions(payload: Mapping[str, Any], count: int) -> AnalyzedExpressions:
    """Read a ``lakespace-expressions/1`` result for ``count`` expressions."""
    if not isinstance(payload, Mapping) or payload.get("format") != FORMAT:
        raise AnalysisFormatError(f"the result is not {FORMAT}")
    analyses = tuple(
        _expression(e) for e in _require(payload.get("expressions"), list, "expressions")
    )
    if len(analyses) != count:
        raise AnalysisFormatError("the result does not answer every expression")
    dialect = _require(payload.get("dialect"), str, "dialect")
    if not dialect:
        raise AnalysisFormatError("dialect is not valid")
    return AnalyzedExpressions(dialect=dialect, analyses=analyses)


def expressions_request(expressions: Sequence[str]) -> dict[str, Any]:
    """The ``lakespace-expressions-request/1`` body for ``expressions``."""
    if len(expressions) > MAX_EXPRESSIONS:
        raise ValueError(f"at most {MAX_EXPRESSIONS} expressions per request")
    return {"format": REQUEST_FORMAT, "expressions": list(expressions)}
