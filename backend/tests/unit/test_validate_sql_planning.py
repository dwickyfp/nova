"""validate_sql plans one read statement as the caller; nothing runs."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.modules.assistant.tools import ToolInvocation
from app.modules.assistant.tools import validate_sql as module
from tests.unit.single_engine import starrocks_path

USER = {"username": "alice", "encrypted_password": "enc", "active_role": "analyst",
        "assigned_roles": ["analyst"], "session_id": "s", "security_context_version": 1}


def _context(**fields):
    return SimpleNamespace(user=USER, database="sales", schema_name=None, **fields)


async def _check(monkeypatch, sql, *, error=None, raises=None):
    explain = AsyncMock(
        side_effect=raises,
        return_value=SimpleNamespace(error=error),
    )
    monkeypatch.setattr("app.modules.query.service.query_service.explain", explain)
    outcome = await module.validate_sql_tool.run(
        ToolInvocation("v1", "validate_sql", {"sql": sql}), _context()
    )
    return outcome, explain


@starrocks_path
async def test_a_planned_select_is_verified_as_the_caller_without_running(monkeypatch):
    outcome, explain = await _check(monkeypatch, "SELECT city FROM outlets")
    assert outcome.data["valid"] and outcome.data["objects_verified"]
    assert outcome.data["executed"] is False
    kwargs = explain.await_args.kwargs
    assert kwargs["sql"] == "SELECT city FROM outlets"
    assert kwargs["role"] == "analyst" and kwargs["username"] == "alice"


@starrocks_path
async def test_a_missing_column_fails_the_check_with_the_reason(monkeypatch):
    outcome, _ = await _check(
        monkeypatch, "SELECT town FROM outlets", error="Unknown column 'town' in 'outlets'"
    )
    assert not outcome.data["valid"]
    assert "town" in outcome.data["statements"][0]["errors"][0]
    assert "could not plan" in outcome.summary


@starrocks_path
async def test_a_refused_table_is_reported_plainly(monkeypatch):
    outcome, _ = await _check(
        monkeypatch, "SELECT * FROM payroll", error="Access denied; 5203 no SELECT privilege"
    )
    assert not outcome.data["valid"]
    assert outcome.data["statements"][0]["errors"] == [
        "the active role may not read one of these tables."
    ]


@starrocks_path
@pytest.mark.parametrize("sql", [
    "SELECT * FROM @sales_stage/orders.csv",
    "INSERT INTO t VALUES (1)",
    "SELECT 1; SELECT 2",
    "EXPLAIN ANALYZE SELECT 1",
    "SELECT * FROM FILES('path'='s3://b/x', 'aws.s3.endpoint'='http://example.test')",
    "SELECT * FROM TABLE(generate_series(1, 3))",
    "SELECT a FROM t JOIN unnest_rows(t.items) u",
])
async def test_stages_writes_and_several_statements_are_never_planned(monkeypatch, sql):
    outcome, explain = await _check(monkeypatch, sql)
    explain.assert_not_awaited()
    assert outcome.data["objects_verified"] is False


@starrocks_path
async def test_a_slow_catalog_means_not_verified_rather_than_wrong(monkeypatch):
    outcome, _ = await _check(monkeypatch, "SELECT 1", raises=TimeoutError())
    assert outcome.data["valid"] and outcome.data["objects_verified"] is False


@starrocks_path
@pytest.mark.parametrize(("code", "message", "verified", "reason"), [
    (5204, "Access denied; you need the ANY privilege on DATABASE sales", True,
     "the active role may not read one of these tables."),
    (1064, "Column 'town' cannot be resolved", True, "Column 'town' cannot be resolved"),
    (None, "Can't connect to the database", False, None),
])
async def test_an_engine_refusal_raised_by_the_query_service_is_the_result(
    monkeypatch, code, message, verified, reason
):
    from app.core.exceptions import StarRocksError

    outcome, _ = await _check(
        monkeypatch, "SELECT town FROM outlets",
        raises=StarRocksError(message, engine_code=code),
    )
    assert outcome.data["objects_verified"] is verified
    assert outcome.data["valid"] is (reason is None)
    if reason:
        assert outcome.data["statements"][0]["errors"] == [reason]


# ── on the LakeSpace engine: its own analysis, as the caller (W5 R11) ──


def _statement(index, kind, *, columns=None, error=None):
    from app.sql_frontend.analysis.effects import PlanEffects
    from app.sql_frontend.engine.analysis import AnalyzedStatement, OutputColumn

    return AnalyzedStatement(
        index=index, start=0, end=1, line=1, column=1, kind=kind,
        effects=PlanEffects(reads_data=kind == "query"), read_only=kind == "query",
        transaction_control=False, session_state=False, allowed_in_transaction=True,
        carries_secret=False, objects=(), target=None, positional_parameters=0,
        named_parameters=(),
        columns=tuple(OutputColumn(c, "VARCHAR", True) for c in columns) if columns else None,
        error=error,
    )


def _analysis(*statements, error=None):
    from app.sql_frontend.engine.analysis import StatementAnalysis

    return StatementAnalysis("sales", "public", tuple(statements), error)


class _Engine:
    """An engine whose sessions analyse; records how each session opened."""

    analyzes_statements = True

    def __init__(self, analysis):
        self.analysis = analysis
        self.opened = []
        self.asked = []

    def connect_as_caller(self, username, password, *, database=None, identity=None):
        from contextlib import asynccontextmanager

        self.opened.append((username, password, database, identity.active_role))
        engine = self

        class Session:
            async def analyze(self, sql, *, bind=False, names=None):
                engine.asked.append((sql, bind))
                return engine.analysis

        @asynccontextmanager
        async def opened():
            yield Session()

        return opened()


async def _check_on(monkeypatch, sql, analysis):
    engine = _Engine(analysis)
    monkeypatch.setattr(module, "current_engine", lambda: engine)
    explain = AsyncMock()
    monkeypatch.setattr("app.modules.query.service.query_service.explain", explain)
    outcome = await module.validate_sql_tool.run(
        ToolInvocation("v1", "validate_sql", {"sql": sql}), _context()
    )
    explain.assert_not_awaited()  # no EXPLAIN and no local grammar on this engine
    return outcome, engine


async def test_the_engine_binds_a_query_as_the_caller(monkeypatch):
    outcome, engine = await _check_on(
        monkeypatch, "SELECT city FROM outlets", _analysis(_statement(0, "query", columns=["city"]))
    )
    assert outcome.ok and outcome.data["valid"] and outcome.data["objects_verified"]
    assert outcome.data["statements"] == [
        {"statement": 1, "valid": True, "dialect": "LakeSpace query", "errors": []}]
    # The caller's own session: no password, the active role, the context database.
    assert engine.opened == [("alice", "", "sales", "analyst")]
    assert engine.asked == [("SELECT city FROM outlets", True)]


async def test_a_binding_error_fails_the_statement_with_the_engines_words(monkeypatch):
    from app.sql_frontend.engine.analysis import AnalysisError

    missing = AnalysisError("LAKESPACE_OBJECT_NOT_FOUND", "42P01",
                            "Object does not exist or is not authorized")
    outcome, _ = await _check_on(
        monkeypatch, "SELECT * FROM payroll; INSERT INTO t VALUES (1)",
        _analysis(_statement(0, "query", error=missing), _statement(1, "insert")),
    )
    assert not outcome.data["valid"] and not outcome.data["objects_verified"]
    assert [s["valid"] for s in outcome.data["statements"]] == [False, True]
    assert outcome.data["statements"][0]["errors"] == [
        "Object does not exist or is not authorized"]
    assert outcome.data["statements"][1]["dialect"] == "LakeSpace insert"


async def test_a_parse_error_is_one_failed_check(monkeypatch):
    from app.sql_frontend.engine.analysis import AnalysisError

    outcome, _ = await _check_on(
        monkeypatch, "SELEC 1",
        _analysis(error=AnalysisError("LAKESPACE_SYNTAX_ERROR", "42601", "syntax error at SELEC")),
    )
    assert outcome.data["statements"] == [
        {"statement": 1, "valid": False, "dialect": "LakeSpace",
         "errors": ["syntax error at SELEC"]}]


@pytest.mark.parametrize(
    "sql", ["", "SELECT * FROM FILES('path'='s3://b/x','aws.s3.secret_key'='abc123')"]
)
async def test_a_draft_that_fails_screening_never_reaches_the_engine(monkeypatch, sql):
    outcome, engine = await _check_on(monkeypatch, sql, _analysis())
    assert not outcome.ok and outcome.error == "SQL could not be checked safely."
    assert engine.opened == []


async def test_more_than_eight_statements_are_refused(monkeypatch):
    nine = _analysis(*(_statement(i, "query", columns=["a"]) for i in range(9)))
    outcome, _ = await _check_on(monkeypatch, "SELECT 1;" * 9, nine)
    assert not outcome.ok


@starrocks_path
async def test_an_engine_without_analysis_refuses_explicitly():
    from app.sql_frontend.engine.starrocks import StarRocksEngine, StarRocksSession

    from app.sql_frontend.engine.port import AnalysisUnavailable

    assert StarRocksEngine.analyzes_statements is False
    with pytest.raises(AnalysisUnavailable):
        await StarRocksSession("alice", object()).analyze("SELECT 1")
