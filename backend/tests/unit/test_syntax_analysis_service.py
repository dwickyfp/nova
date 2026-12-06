"""Syntax-only analysis through the syntax analysis service (W5 R11): the
service principal, its purpose and role, the process-wide cache keyed by
dialect and text, and no fallback on StarRocks."""

from __future__ import annotations

from contextlib import asynccontextmanager

import pytest

from app.sql_frontend.engine import syntax
from app.sql_frontend.engine.expressions import (
    MAX_EXPRESSION_BYTES,
    AnalyzedExpressions,
    ExpressionAnalysis,
)
from app.sql_frontend.engine.port import AnalysisUnavailable


def _answer(text: str) -> ExpressionAnalysis:
    return ExpressionAnalysis(whole=text.startswith("sum"))


class _Engine:
    analyzes_statements = True

    def __init__(self, dialect: str = "lakespace-sql/1") -> None:
        self.dialect = dialect
        self.opened: list[tuple] = []
        self.asked: list[list[str]] = []

    def connect_as_service_principal(self, principal, password, *, purpose, role=None,
                                     acting_as=None):
        engine = self

        class _Session:
            async def analyze_expressions(self, expressions):
                engine.asked.append(list(expressions))
                return AnalyzedExpressions(
                    dialect=engine.dialect, analyses=tuple(_answer(e) for e in expressions))

        @asynccontextmanager
        async def opened():
            engine.opened.append((principal, password, purpose, role, acting_as))
            yield _Session()

        return opened()


@pytest.fixture
def engine(monkeypatch):
    held = _Engine()
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: held)
    syntax.CACHE.clear()
    yield held
    syntax.CACHE.clear()


async def test_the_service_asks_once_per_text_and_the_cache_answers_after(engine) -> None:
    answers = await syntax.analyze_expressions(["sum(a)", "b", "sum(a)"])
    assert answers == {"sum(a)": _answer("sum(a)"), "b": _answer("b")}
    assert engine.opened == [("svc_syntax", "", "syntax_analysis", "syntax_analysis", None)]
    assert engine.asked == [["sum(a)", "b"]]

    assert await syntax.analyze_expressions(["b", "c"]) == {"b": _answer("b"), "c": _answer("c")}
    assert engine.asked[-1] == ["c"]
    assert syntax.cached_expression("sum(a)") == _answer("sum(a)")
    assert syntax.cached_expression("never asked") is None


async def test_a_new_dialect_drops_the_earlier_answers(engine) -> None:
    await syntax.analyze_expressions(["a", "b"])
    engine.dialect = "lakespace-sql/2"
    await syntax.analyze_expressions(["c"])
    assert syntax.cached_expression("a") is None
    assert syntax.cached_expression("c") == _answer("c")


async def test_an_expression_over_the_gateways_limit_is_an_error_without_asking(engine) -> None:
    long = "a" * (MAX_EXPRESSION_BYTES + 1)
    answers = await syntax.analyze_expressions([long])
    assert answers[long].error is not None
    assert answers[long].error.code == "LAKESPACE_SYNTAX_ERROR"
    assert engine.asked == []


async def test_starrocks_has_no_expression_analysis_and_no_fallback(engine) -> None:
    engine.analyzes_statements = False
    with pytest.raises(AnalysisUnavailable):
        await syntax.analyze_expressions(["a"])
    assert engine.opened == []


def test_the_cache_keeps_the_most_recent_answers() -> None:
    cache = syntax.ExpressionCache(limit=2)
    cache.store(["a", "b"], AnalyzedExpressions("d", (_answer("a"), _answer("b"))))
    assert cache.get("a") is not None  # a is now the most recent
    cache.store(["c"], AnalyzedExpressions("d", (_answer("c"),)))
    assert cache.get("b") is None and cache.get("a") is not None
    with pytest.raises(ValueError):
        cache.store(["x"], AnalyzedExpressions("d", ()))
