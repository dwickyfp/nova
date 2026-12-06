"""Semantic and ontology expressions on the LakeSpace engine (W5 R11): they are
read from the gateway's AnalyzeExpressions answers through the process cache,
never from the app's grammar, and sync code asks for an answer it lacks."""

from __future__ import annotations

from contextlib import asynccontextmanager

import pytest

from app.modules.agents.semantic import expressions
from app.modules.agents.semantic.expressions import (
    parse_expression,
    qualify_expression,
    referenced_datasets,
)
from app.modules.agents.semantic.planning import SemanticPlanError
from app.modules.ontology.derived import metric_components
from app.modules.ontology.lint import aggregate_columns
from app.sql_frontend.engine import syntax
from app.sql_frontend.engine.analysis import AnalysisError
from app.sql_frontend.engine.expressions import (
    AnalyzedExpressions,
    ExpressionAggregate,
    ExpressionAnalysis,
    ExpressionColumn,
)


def _column(text: str, written: str, *parts: str) -> ExpressionColumn:
    start = text.encode().index(written.encode())
    return ExpressionColumn(
        parts=parts,
        quoted=tuple(False for _ in parts),
        start=start,
        end=start + len(written.encode()),
    )


ANSWERS: dict[str, ExpressionAnalysis] = {}


def _answer(text: str, analysis: ExpressionAnalysis) -> None:
    ANSWERS[text] = analysis


RATIO = "SUM(amount) / COUNT(DISTINCT `o`.`id`)"
_answer(
    RATIO,
    ExpressionAnalysis(
        columns=(_column(RATIO, "amount", "amount"), _column(RATIO, "`o`.`id`", "o", "id")),
        aggregates=(
            ExpressionAggregate("SUM", False, "SUM(amount)", (0,), ()),
            ExpressionAggregate("COUNT", True, "COUNT(DISTINCT `o`.`id`)", (1,), ()),
        ),
    ),
)
WIDE = "concat('é', x)"
_answer(WIDE, ExpressionAnalysis(columns=(_column(WIDE, "x", "x"),)))
NET = "sum(gross - fee)"
_answer(
    NET,
    ExpressionAnalysis(
        columns=(_column(NET, "gross", "gross"), _column(NET, "fee", "fee")),
        aggregates=(
            ExpressionAggregate("SUM", False, "sum(gross - fee)", (0, 1), ("gross", "fee")),
        ),
        whole=True,
    ),
)
QUALIFIED = "SUM(`d`.`x`) + max(`d`.`y`)"
_answer(
    QUALIFIED,
    ExpressionAnalysis(
        columns=(_column(QUALIFIED, "`d`.`x`", "d", "x"), _column(QUALIFIED, "`d`.`y`", "d", "y")),
        aggregates=(
            ExpressionAggregate("SUM", False, "SUM(`d`.`x`)", (0,), ()),
            ExpressionAggregate("MAX", False, "max(`d`.`y`)", (1,), ()),
        ),
    ),
)
_answer("a -- note", ExpressionAnalysis(refused="comment"))
_answer("(select 1)", ExpressionAnalysis(refused="subquery"))
_answer("a +", ExpressionAnalysis(error=AnalysisError("LAKESPACE_SYNTAX_ERROR", "42601", "x")))


class _Engine:
    """The LakeSpace engine, answering from ``ANSWERS`` as the syntax service."""

    analyzes_statements = True

    def __init__(self) -> None:
        self.asked: list[list[str]] = []
        self.signed_in: list[tuple] = []

    def connect_as_service_principal(
        self, principal, password, *, purpose, role=None, acting_as=None
    ):
        engine = self

        class _Session:
            async def analyze_expressions(self, texts):
                engine.asked.append(list(texts))
                return AnalyzedExpressions("lakespace-sql/1", tuple(ANSWERS[t] for t in texts))

        @asynccontextmanager
        async def opened():
            engine.signed_in.append((principal, purpose, role))
            yield _Session()

        return opened()


@pytest.fixture
def engine(monkeypatch):
    held = _Engine()
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: held)
    monkeypatch.setattr(expressions, "_parse_tree", _no_app_grammar)
    syntax.CACHE.clear()
    yield held
    syntax.CACHE.clear()


def _no_app_grammar(value):
    raise AssertionError("the app grammar read an expression on the LakeSpace engine")


async def test_columns_qualify_from_the_gateways_spans(engine) -> None:
    await syntax.analyze_expressions([RATIO, WIDE])
    assert qualify_expression(RATIO, "orders") == (
        "SUM(`orders`.`amount`) / COUNT(DISTINCT `o`.`id`)"
    )
    # Byte spans become character offsets.
    assert qualify_expression(WIDE, "d") == "concat('é', `d`.`x`)"
    assert referenced_datasets(RATIO, "orders") == {"orders", "o"}
    assert engine.asked == [[RATIO, WIDE]]
    assert engine.signed_in == [("svc_syntax", "syntax_analysis", "syntax_analysis")]


def test_sync_code_asks_for_an_answer_it_lacks(engine) -> None:
    assert parse_expression(NET).whole
    assert engine.asked == [[NET]]
    parse_expression(NET)
    assert engine.asked == [[NET]], "the cache answers the second time"


async def test_metric_components_and_aggregate_columns_read_the_aggregates(engine) -> None:
    await syntax.analyze_expressions([NET, RATIO, QUALIFIED])
    assert metric_components(NET) == ("sum(gross-fee)", ["sum(gross)", "sum(fee)"])
    assert metric_components(RATIO) == (None, ["sum(amount)", "count(distincto.id)"])
    assert aggregate_columns(QUALIFIED, "d", None) == [{("d", "x")}, {("d", "y")}]


@pytest.mark.parametrize(
    ("text", "message"),
    [
        ("a -- note", "Comments are not allowed"),
        ("(select 1)", "Subqueries, variables, and windows"),
        ("a +", "Invalid or unbounded"),
    ],
)
async def test_refusals_and_errors_read_as_before(engine, text, message) -> None:
    await syntax.analyze_expressions([text])
    with pytest.raises(SemanticPlanError, match=message):
        parse_expression(text)
    assert metric_components(text) == (None, [])
