"""The assistant's tool policy decided by the engine's own analysis (W5 R11).

On an engine that analyses statements, ``query_execute`` classifies a payload
from the engine's analysis on the caller's session: the app's grammar and
keyword rules are not consulted, and an unanswered check denies.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest

from app.modules.assistant.tools import ToolInvocation, classify_invocation, policy
from app.modules.assistant.tools import query_execute as module
from app.sql_frontend.analysis.effects import PlanEffects
from app.sql_frontend.engine.analysis import (
    AnalysisError,
    AnalyzedStatement,
    StatementAnalysis,
)

USER = {
    "username": "alice",
    "active_role": "analyst",
    "assigned_roles": ["analyst"],
    "roles": ["analyst"],
    "default_role": "analyst",
    "session_id": "s",
    "security_context_version": 1,
}


def statement(sql, start, kind, *, effects=None, read_only=None, error=None, **flags):
    effects = effects or PlanEffects(reads_data=True)
    return AnalyzedStatement(
        index=0,
        start=start,
        end=start + len(sql.encode()),
        line=1,
        column=1,
        kind=kind,
        effects=effects,
        read_only=effects.reads_data and not effects.mutates if read_only is None else read_only,
        transaction_control=flags.get("transaction_control", False),
        session_state=flags.get("session_state", False),
        allowed_in_transaction=True,
        carries_secret=flags.get("carries_secret", False),
        objects=(),
        target=None,
        positional_parameters=0,
        named_parameters=(),
        columns=None,
        error=error,
    )


def analysis(*statements, error=None):
    return StatementAnalysis("sales", "public", tuple(statements), error)


DELETE = PlanEffects(writes_data=True, deletes_rows=True)


@pytest.mark.parametrize(
    ("analysed", "reason"),
    [
        (statement("DELETE FROM t", 0, "delete", effects=DELETE), "deletes rows"),
        (statement("USE sales", 0, "use", effects=PlanEffects(), session_state=True), "USE is not"),
        (
            statement("BEGIN", 0, "begin", effects=PlanEffects(), transaction_control=True),
            "BEGIN is not",
        ),
        (
            statement(
                "SELECT * FROM FILES(...)",
                0,
                "query",
                effects=PlanEffects(reads_data=True, external_io=True),
            ),
            "outside the database",
        ),
        (
            statement(
                "CREATE CONNECTION c",
                0,
                "create connection",
                effects=PlanEffects(writes_metadata=True),
                carries_secret=True,
            ),
            "sets a secret",
        ),
        (
            statement(
                "SELECT nope FROM t",
                0,
                "query",
                error=AnalysisError("LAKESPACE_OBJECT_NOT_FOUND", "42P01", "not found"),
            ),
            "LAKESPACE_OBJECT_NOT_FOUND",
        ),
    ],
)
def test_the_engine_analysis_denies_what_is_not_read_only(analysed, reason):
    classification, (decision,) = policy.classify_analysis("x", analysis(analysed))
    assert classification == "denied" and not decision.allowed
    assert reason in (decision.reason or "")


def test_a_mixed_payload_is_destructive_and_names_each_statement():
    sql = "SELECT 1; DELETE FROM t"
    classification, decisions = policy.classify_analysis(
        sql,
        analysis(
            statement("SELECT 1", 0, "query"),
            statement("DELETE FROM t", 10, "delete", effects=DELETE),
        ),
    )
    assert classification == "destructive"
    assert [(d.statement, d.allowed) for d in decisions] == [
        ("SELECT 1", True),
        ("DELETE FROM t", False),
    ]


def test_a_parse_error_denies_the_payload_without_echoing_it():
    classification, (decision,) = policy.classify_analysis(
        "SELEC 'secret'", analysis(error=AnalysisError("LAKESPACE_SYNTAX_ERROR", "42601", "x"))
    )
    assert classification == "denied"
    assert "secret" not in decision.reason


def test_spans_are_bytes_of_the_text_sent():
    sql = "SELECT 'é'; SELECT 2"
    _, decisions = policy.classify_analysis(
        sql,
        analysis(
            statement("SELECT 'é'", 0, "query"),
            statement("SELECT 2", 13, "query"),
        ),
    )
    assert [d.statement for d in decisions] == ["SELECT 'é'", "SELECT 2"]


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


def _context():
    return SimpleNamespace(user=USER, database="sales", schema_name=None, agent_id=None)


def _call(sql):
    return ToolInvocation("c1", "query_execute", {"sql": sql})


@pytest.fixture
def tool():
    return module.QueryExecuteTool()


async def test_consent_is_decided_on_the_engines_classification(monkeypatch, tool):
    engine = Engine(analysis(statement("SELECT city FROM outlets", 0, "query")))
    monkeypatch.setattr(module, "current_engine", lambda: engine)
    # The synchronous answer never claims read-only on this engine.
    assert tool.classification_for(_call("SELECT city FROM outlets")) == "destructive"
    assert await classify_invocation(tool, _call("SELECT city FROM outlets"), _context()) == (
        "read_only"
    )
    assert engine.asked == [("SELECT city FROM outlets", "sales")]


async def test_an_engine_that_cannot_answer_denies(monkeypatch, tool):
    monkeypatch.setattr(module, "current_engine", lambda: Engine(RuntimeError("down")))
    assert await tool.classify(_call("SELECT 1"), _context()) == "denied"


async def test_a_role_switch_is_still_a_session_change(monkeypatch, tool):
    engine = Engine(analysis())
    monkeypatch.setattr(module, "current_engine", lambda: engine)
    assert await tool.classify(_call("USE ROLE analyst"), _context()) == "session_change"
    assert engine.asked == []


async def test_run_refuses_what_the_engine_denies_and_runs_nothing(monkeypatch, tool):
    engine = Engine(analysis(statement("DELETE FROM t", 0, "delete", effects=DELETE)))
    monkeypatch.setattr(module, "current_engine", lambda: engine)
    monkeypatch.setattr(module, "session_can_connect", lambda _: True)
    audits = []

    async def audit(self, **fields):
        audits.append(fields)

    async def never(**_):
        raise AssertionError("a denied payload never executes")

    monkeypatch.setattr(module.QueryExecuteTool, "_audit", audit)
    monkeypatch.setattr("app.modules.query.service.query_service.execute_statements", never)
    outcome = await tool.run(_call("DELETE FROM t"), _context())
    assert not outcome.ok and "deletes rows" in outcome.error
    assert audits[-1]["status"] == "DENIED"
    assert engine.asked == [("DELETE FROM t", "sales")]


def test_elsewhere_the_grammar_still_decides(monkeypatch, tool):
    from app.sql_frontend.engine.starrocks import StarRocksEngine

    monkeypatch.setattr(module, "current_engine", lambda: StarRocksEngine())
    assert tool.classification_for(_call("SELECT 1")) == "read_only"
    assert tool.classification_for(_call("DELETE FROM t")) == "denied"


def test_the_model_is_told_the_sql_of_the_engine_it_runs_on(monkeypatch, tool):
    from app.sql_frontend.engine.starrocks import StarRocksEngine

    monkeypatch.setattr(module, "current_engine", lambda: Engine(analysis()))
    on_lakespace = tool.description
    assert "SHOW VIEWS IN SCHEMA" in on_lakespace and "DESCRIBE VIEW" in on_lakespace
    # The StarRocks spellings fail on the gateway: uppercase information_schema
    # columns, SHOW CREATE VIEW, and "SHOW VIEWS is unsupported".
    starrocks_only = ("TABLE_NAME", "TABLE_SCHEMA", "SHOW CREATE", "unsupported")
    old_product = "Nova"  # rebrand-r3f: keep (checks the old name is gone)
    for spelling in (*starrocks_only, old_product):
        assert spelling not in on_lakespace

    monkeypatch.setattr(module, "current_engine", lambda: StarRocksEngine())
    assert "information_schema.views" in tool.description
    assert "SHOW VIEWS is unsupported" in tool.description


class _CallerEngine:
    """An engine that analyses statements, recording each caller session."""

    analyzes_statements = True

    def __init__(self, answer=None, fail=False):
        self.answer, self.fail, self.sessions = answer, fail, []

    def connect_as_caller(self, principal, password, *, identity, database):
        engine = self

        @asynccontextmanager
        async def session():
            engine.sessions.append((principal, identity.active_role, database))

            class _Session:
                async def analyze(self, sql):
                    if engine.fail:
                        raise RuntimeError("gateway down")
                    return engine.answer

            yield _Session()

        return session()


@pytest.fixture
def no_app_grammar(monkeypatch):
    def refuse(*args, **kwargs):
        raise AssertionError("the app grammar is not consulted on the LakeSpace engine")

    monkeypatch.setattr(policy, "classify_statements", refuse)
    monkeypatch.setattr(policy, "is_read_only_statement", refuse)


async def test_semantic_tools_classify_as_the_caller_on_the_engine(monkeypatch, no_app_grammar):
    from app.modules.access_control.security_context import SecurityContext

    engine = _CallerEngine(analysis(statement("SELECT 1", 0, "query")))
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: engine)
    identity = SecurityContext.from_session(USER)
    classification, (decision,) = await policy.classify_as_caller(
        "SELECT 1", identity=identity, database="sales",
    )
    assert classification == "read_only" and decision.allowed
    assert engine.sessions == [("alice", "analyst", "sales")]

    engine.answer = analysis(statement("DELETE FROM t", 0, "delete", effects=DELETE))
    classification, _ = await policy.classify_as_caller(
        "DELETE FROM t", identity=identity, database="sales",
    )
    assert classification == "denied"


async def test_an_unanswered_check_denies(monkeypatch, no_app_grammar):
    from app.modules.access_control.security_context import SecurityContext

    monkeypatch.setattr(
        "app.sql_frontend.engine.current_engine", lambda: _CallerEngine(fail=True),
    )
    classification, (decision,) = await policy.classify_as_caller(
        "SELECT 1", identity=SecurityContext.from_session(USER), database=None,
    )
    assert classification == "denied" and not decision.allowed
    assert decision.reason == "The engine could not check the statement."
