"""Syntax-only analysis through the syntax analysis service (W5 R11).

Semantic model expressions are read by the gateway's ``AnalyzeExpressions``
and join discovery's query history by ``AnalyzeJoins``; both read no catalog
and no data and answer the same under any role. The
app asks it as the syntax analysis service principal
(``LAKESPACE_SYNTAX_ANALYSIS_PRINCIPAL``), whose role holds no privilege and
which the gateway refuses anything else. Answers are kept in a process-wide
cache keyed by the engine's dialect version and the expression text, so sync
code can read an expression once it has been analysed.

Rule: analysis that binds against the catalog (names, types, privileges) uses
the caller's session, never this principal.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import threading
from collections import OrderedDict
from collections.abc import Iterable, Sequence
from typing import Generic, TypeVar

from app.sql_frontend.engine.analysis import AnalysisError
from app.sql_frontend.engine.assertion import SYNTAX_ANALYSIS
from app.sql_frontend.engine.expressions import (
    MAX_EXPRESSION_BYTES,
    AnalyzedExpressions,
    ExpressionAnalysis,
)
from app.sql_frontend.engine.joins import StatementJoins

K = TypeVar("K")
V = TypeVar("V")

#: The gateway's purpose for the syntax analysis service.
PURPOSE = SYNTAX_ANALYSIS
#: How many answers a process keeps.
CACHE_LIMIT = 8192

_TOO_LONG = ExpressionAnalysis(error=AnalysisError(
    code="LAKESPACE_SYNTAX_ERROR", sqlstate="42601",
    message=f"the expression is longer than {MAX_EXPRESSION_BYTES} bytes",
))


class _AnswerCache(Generic[K, V]):
    """Answers by key for the engine's current dialect, least recent out."""

    def __init__(self, limit: int = CACHE_LIMIT) -> None:
        self._limit = limit
        self._lock = threading.Lock()
        self._dialect = ""
        self._answers: OrderedDict[K, V] = OrderedDict()

    def get(self, key: K) -> V | None:
        with self._lock:
            answer = self._answers.get(key)
            if answer is not None:
                self._answers.move_to_end(key)
            return answer

    def store(self, keys: list[K], dialect: str, answers: Sequence[V]) -> None:
        if len(keys) != len(answers):
            raise ValueError("every key needs its answer")
        with self._lock:
            if dialect != self._dialect:
                # The engine's grammar changed: earlier answers may not hold.
                self._answers.clear()
                self._dialect = dialect
            for key, answer in zip(keys, answers, strict=True):
                self._answers[key] = answer
                self._answers.move_to_end(key)
            while len(self._answers) > self._limit:
                self._answers.popitem(last=False)

    def clear(self) -> None:
        with self._lock:
            self._answers.clear()
            self._dialect = ""


class ExpressionCache(_AnswerCache[str, ExpressionAnalysis]):
    """Expression answers by text; a text over the gateway's limit is an error unasked."""

    def get(self, key: str) -> ExpressionAnalysis | None:
        if len(key.encode()) > MAX_EXPRESSION_BYTES:
            return _TOO_LONG
        return super().get(key)

    def store(  # type: ignore[override]
        self, texts: list[str], answered: AnalyzedExpressions
    ) -> None:
        super().store(texts, answered.dialect, answered.analyses)


CACHE = ExpressionCache()
#: Join discovery answers by ``(default database, statement text)``.
JOINS: _AnswerCache[tuple[str | None, str], StatementJoins] = _AnswerCache()


def cached_expression(text: str) -> ExpressionAnalysis | None:
    """The engine's answer for ``text`` if this process has it."""
    return CACHE.get(text)


async def analyze_expressions(texts: Iterable[str]) -> dict[str, ExpressionAnalysis]:
    """The engine's answer for each text, asking the gateway for those not cached.

    Raises ``AnalysisUnavailable`` on an engine that does not analyse
    statements, and ``ServicePrincipalRefused`` when the syntax analysis
    service cannot sign in.
    """
    from app.core.config import settings
    from app.sql_frontend.engine import current_engine
    from app.sql_frontend.engine.port import AnalysisUnavailable

    engine = current_engine()
    if not engine.analyzes_statements:
        raise AnalysisUnavailable("Expression analysis runs on the LakeSpace engine only")
    answers: dict[str, ExpressionAnalysis | None] = {
        text: CACHE.get(text) for text in dict.fromkeys(texts)
    }
    missing = [text for text, answer in answers.items() if answer is None]
    if missing:
        async with engine.connect_as_service_principal(
            settings.LAKESPACE_SYNTAX_ANALYSIS_PRINCIPAL, "", purpose=PURPOSE,
            role=settings.LAKESPACE_SYNTAX_ANALYSIS_ROLE,
        ) as session:
            answered = await session.analyze_expressions(missing)
        CACHE.store(missing, answered)
        answers.update(zip(missing, answered.analyses, strict=True))
    return {text: answer for text, answer in answers.items() if answer is not None}


#: How long sync code waits for the gateway's answer to one expression.
REQUIRE_TIMEOUT_SECONDS = 30.0
_ASKER = concurrent.futures.ThreadPoolExecutor(max_workers=2, thread_name_prefix="syntax")


def require_expression(text: str) -> ExpressionAnalysis:
    """The engine's answer for ``text`` from sync code.

    A cached answer returns at once. Otherwise the syntax analysis service is
    asked on a worker thread with its own event loop, and the caller waits up
    to ``REQUIRE_TIMEOUT_SECONDS``. Callers that can await should call
    ``analyze_expressions`` first, so this never waits. Raises like
    ``analyze_expressions``; a timeout is ``TimeoutError``.
    """
    answer = CACHE.get(text)
    if answer is not None:
        return answer
    future = _ASKER.submit(asyncio.run, analyze_expressions([text]))
    return future.result(timeout=REQUIRE_TIMEOUT_SECONDS)[text]


async def analyze_joins(
    statements: Iterable[tuple[str, str | None]],
) -> dict[tuple[str, str | None], StatementJoins]:
    """The engine's join reading of each ``(sql, default database)``, asking for those not cached.

    Only syntax is read: a one-part table takes the given database as
    written, with no lookup. Raises like ``analyze_expressions``.
    """
    from app.core.config import settings
    from app.sql_frontend.engine import current_engine
    from app.sql_frontend.engine.port import AnalysisUnavailable

    engine = current_engine()
    if not engine.analyzes_statements:
        raise AnalysisUnavailable("Join analysis runs on the LakeSpace engine only")
    answers: dict[tuple[str, str | None], StatementJoins | None] = {
        item: JOINS.get((item[1], item[0])) for item in dict.fromkeys(statements)
    }
    missing = [item for item, answer in answers.items() if answer is None]
    if missing:
        async with engine.connect_as_service_principal(
            settings.LAKESPACE_SYNTAX_ANALYSIS_PRINCIPAL, "", purpose=PURPOSE,
            role=settings.LAKESPACE_SYNTAX_ANALYSIS_ROLE,
        ) as session:
            answered = await session.analyze_joins(missing)
        JOINS.store([(database, sql) for sql, database in missing], answered.dialect,
                    answered.statements)
        answers.update(zip(missing, answered.statements, strict=True))
    return {item: answer for item, answer in answers.items() if answer is not None}


#: Audit display answers by stored text; ``(None,)`` is "Statement hidden".
AUDIT_TEXTS: _AnswerCache[str, tuple[str | None]] = _AnswerCache()


async def analyze_audit_text(texts: Iterable[str]) -> dict[str, str | None]:
    """The literal-free audit text of each stored statement, ``None`` when hidden.

    Asks the gateway's ``AnalyzeAuditText`` as the syntax analysis service for
    the texts not cached. Raises like ``analyze_expressions``.
    """
    from app.core.config import settings
    from app.sql_frontend.engine import current_engine
    from app.sql_frontend.engine.port import AnalysisUnavailable

    engine = current_engine()
    if not engine.analyzes_statements:
        raise AnalysisUnavailable("Audit text analysis runs on the LakeSpace engine only")
    answers: dict[str, tuple[str | None] | None] = {
        text: AUDIT_TEXTS.get(text) for text in dict.fromkeys(texts)
    }
    missing = [text for text, answer in answers.items() if answer is None]
    if missing:
        async with engine.connect_as_service_principal(
            settings.LAKESPACE_SYNTAX_ANALYSIS_PRINCIPAL, "", purpose=PURPOSE,
            role=settings.LAKESPACE_SYNTAX_ANALYSIS_ROLE,
        ) as session:
            answered = await session.analyze_audit_text(missing)
        wrapped = [(text,) for text in answered]
        AUDIT_TEXTS.store(missing, "", wrapped)
        answers.update(zip(missing, wrapped, strict=True))
    return {text: answer[0] for text, answer in answers.items() if answer is not None}
