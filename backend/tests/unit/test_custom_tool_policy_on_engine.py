"""Custom tools gated by the engine's own analysis (W5 R11).

On an engine that analyses statements, a custom tool's consent comes from the
engine's analysis of the call's SQL on the caller's session, in the tool's
database. The app's grammar decides only on engines that do not analyse.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest

from app.modules.agents.tools import custom_tool as module
from app.modules.agents.tools.custom_tool import CustomToolRunner
from app.modules.assistant.tools import ToolInvocation, classify_invocation
from app.sql_frontend.analysis.effects import PlanEffects
from app.sql_frontend.engine.analysis import AnalysisError, AnalyzedStatement, StatementAnalysis

USER = {
    "username": "alice",
    "active_role": "analyst",
    "assigned_roles": ["analyst"],
    "roles": ["analyst"],
    "default_role": "analyst",
    "session_id": "s",
    "security_context_version": 1,
}
READ = PlanEffects(reads_data=True)
WRITE = PlanEffects(writes_data=True)


def statement(sql, kind, effects, *, error=None):
    return AnalyzedStatement(
        index=0,
        start=0,
        end=len(sql.encode()),
        line=1,
        column=1,
        kind=kind,
        effects=effects,
        read_only=effects.reads_data and not effects.mutates,
        transaction_control=False,
        session_state=False,
        allowed_in_transaction=True,
        carries_secret=False,
        objects=(),
        target=None,
        positional_parameters=0,
        named_parameters=(),
        columns=None,
        error=error,
    )


class Engine:
    analyzes_statements = True

    def __init__(self, answer):
        self.answer = answer
        self.asked: list[tuple[str, str | None]] = []

    def connect_as_caller(self, username, password, *, database=None, identity=None):
        engine = self

        class Session:
            async def analyze(self, sql, *, bind=False, names=None):
                engine.asked.append((sql, database))
                if isinstance(engine.answer, Exception):
                    raise engine.answer
                return engine.answer

        @asynccontextmanager
        async def opened():
            assert (username, password, identity.active_role) == ("alice", "", "analyst")
            yield Session()

        return opened()


def _runner(statement_sql: str) -> CustomToolRunner:
    return CustomToolRunner(
        {
            "name": "load",
            "kind": "procedure",
            "database_name": "scratch",
            "definition": {
                "parameters": [{"name": "value", "type": "string"}],
                "statements": [statement_sql],
            },
        }
    )


def _call():
    return ToolInvocation("c1", "custom_load", {"value": "north"})


def _context():
    return SimpleNamespace(user=USER, database="sales", schema_name=None)


def _install(monkeypatch, answer):
    engine = Engine(answer)
    monkeypatch.setattr(module, "current_engine", lambda: engine)
    return engine


async def test_a_read_the_engine_confirms_runs_without_asking(monkeypatch):
    sql = "SELECT * FROM outlets WHERE region = 'north';"
    engine = _install(
        monkeypatch, StatementAnalysis("scratch", None, (statement(sql, "query", READ),), None)
    )
    runner = _runner("SELECT * FROM outlets WHERE region = {{value}}")
    # Without the caller's session nothing claims read-only on this engine.
    assert runner.classification == "destructive"
    assert runner.classification_for(_call()) == "destructive"
    assert await classify_invocation(runner, _call(), _context()) == "read_only"
    # The tool's own database, not the thread's.
    assert engine.asked == [(sql, "scratch")]


async def test_a_write_asks_first(monkeypatch):
    sql = "INSERT INTO log VALUES ('north');"
    _install(
        monkeypatch, StatementAnalysis("scratch", None, (statement(sql, "insert", WRITE),), None)
    )
    runner = _runner("INSERT INTO log VALUES ({{value}})")
    assert await runner.classify(_call(), _context()) == "destructive"


@pytest.mark.parametrize(
    "answer",
    [
        RuntimeError("engine down"),
        StatementAnalysis(
            "scratch", None, (), AnalysisError("LAKESPACE_SYNTAX_ERROR", "42601", "x")
        ),
        StatementAnalysis(
            "scratch",
            None,
            (
                statement(
                    "SELECT nope FROM t;",
                    "query",
                    READ,
                    error=AnalysisError("LAKESPACE_OBJECT_NOT_FOUND", "42P01", "x"),
                ),
            ),
            None,
        ),
        StatementAnalysis("scratch", None, (), None),
    ],
    ids=["unanswered", "parse error", "refused statement", "no statements"],
)
async def test_what_the_engine_cannot_confirm_is_denied(monkeypatch, answer):
    _install(monkeypatch, answer)
    assert await _runner("SELECT {{value}}").classify(_call(), _context()) == "denied"


async def test_an_unrenderable_call_is_denied_before_the_engine(monkeypatch):
    engine = _install(monkeypatch, RuntimeError("never asked"))
    runner = _runner("SELECT {{value}}")
    assert await runner.classify(ToolInvocation("c1", "custom_load", {}), _context()) == "denied"
    assert engine.asked == []


async def test_elsewhere_the_grammar_still_decides(monkeypatch):
    from app.sql_frontend.engine.starrocks import StarRocksEngine

    monkeypatch.setattr(module, "current_engine", lambda: StarRocksEngine())
    assert await _runner("SELECT {{value}}").classify(_call(), _context()) == "read_only"
    assert (
        await _runner("INSERT INTO log VALUES ({{value}})").classify(_call(), _context())
        == "destructive"
    )


async def test_unanswered_execution_preflight_refuses_and_audits(monkeypatch):
    from unittest.mock import AsyncMock

    from app.modules.query.service import query_service

    engine = _install(monkeypatch, RuntimeError("unreachable"))
    monkeypatch.setattr(module, "session_can_connect", lambda password: True)
    audit = AsyncMock()
    execute = AsyncMock()
    monkeypatch.setattr(module, "write_audit_log", audit)
    monkeypatch.setattr(query_service, "execute_statements", execute)
    result = await _runner("SELECT {{value}}").run(_call(), _context())
    assert not result.ok
    assert engine.asked == [("SELECT 'north';", "scratch")]
    execute.assert_not_awaited()
    audit.assert_awaited_once()
    assert audit.await_args.kwargs["decision"] == "DENY"
