"""A statement the worksheet refuses before it runs keeps its text (QA D9).

A statement that failed to parse showed in SQL History with no text, while a
statement that failed in the engine kept it: the refusal results carried no
``original_sql``, which is what the history row records. The text is
redacted the same way as every other history entry.
"""

from __future__ import annotations

from contextlib import asynccontextmanager

from app.modules.access_control.security_context import SecurityContext
from app.modules.query import worksheet
from app.sql_frontend.analysis.effects import PlanEffects
from app.sql_frontend.engine.analysis import (
    AnalysisError,
    AnalyzedObject,
    AnalyzedStatement,
    StatementAnalysis,
    WorksheetRequirements,
)

SYNTAX = AnalysisError(
    code="LAKESPACE_SYNTAX_ERROR", sqlstate="42601", message="expected what to show",
    line=1, column=6,
)


def _statement(sql: str, *, kind="query", error=None, confirmation=False, target=None,
               carries_secret=False) -> AnalyzedStatement:
    return AnalyzedStatement(
        index=0, start=0, end=len(sql.encode()), line=1, column=1, kind=kind,
        effects=PlanEffects(), read_only=True, transaction_control=False, session_state=False,
        allowed_in_transaction=True, carries_secret=carries_secret, objects=(), target=target,
        positional_parameters=0, named_parameters=(), columns=None, error=error,
        worksheet=WorksheetRequirements(
            confirmation=confirmation, stage_export=False, affected_rows=False,
            switch_role=None, refusal=None,
        ),
    )


def _engine(analysis: StatementAnalysis):
    class Session:
        async def prepare_worksheet(self, sql, schema):
            return analysis

    class Engine:
        @asynccontextmanager
        async def connect_as_caller(self, *args, **kwargs):
            yield Session()

    return Engine()


IDENTITY = SecurityContext(principal="ana", active_role="ANALYST", session_id="s-1")


async def _run(monkeypatch, sql: str, analysis: StatementAnalysis):
    monkeypatch.setattr(worksheet, "current_engine", lambda: _engine(analysis))
    ran = await worksheet.run_worksheet(
        sql, IDENTITY, database="lake", schema="sales", max_rows=10, confirm=False,
        allow_stage_export=True,
    )
    assert isinstance(ran, list) and len(ran) == 1
    return ran[0].result


async def test_a_statement_that_failed_to_parse_keeps_its_text(monkeypatch):
    sql = "SHOW TABLEZ IN lake.sales"
    result = await _run(
        monkeypatch, sql, StatementAnalysis(database="lake", schema="sales", statements=(),
                                            error=SYNTAX),
    )
    assert result.error_code == "LAKESPACE_SYNTAX_ERROR"
    assert result.original_sql == sql


async def test_a_parse_error_in_a_script_records_the_failing_statement(monkeypatch):
    sql = "SELECT 1;\nSHOW TABLEZ IN lake.sales"
    error = AnalysisError(**{**SYNTAX.__dict__, "statement_index": 1})
    result = await _run(
        monkeypatch, sql, StatementAnalysis(database="lake", schema="sales", statements=(),
                                            error=error),
    )
    assert result.original_sql == "SHOW TABLEZ IN lake.sales"


async def test_a_refused_statement_keeps_its_text(monkeypatch):
    sql = "DROP TABLE lake.sales.orders"
    statement = _statement(sql, kind="drop table", confirmation=True)
    result = await _run(
        monkeypatch, sql, StatementAnalysis(database="lake", schema="sales",
                                            statements=(statement,), error=None),
    )
    assert result.error_code == "confirmation_required"
    assert result.original_sql == sql
    unknown = _statement("SELECT nope FROM t", error=SYNTAX)
    result = await _run(
        monkeypatch, "SELECT nope FROM t",
        StatementAnalysis(database="lake", schema="sales", statements=(unknown,), error=None),
    )
    assert result.original_sql == "SELECT nope FROM t"


async def test_refused_text_is_redacted_like_any_other_entry(monkeypatch):
    # A credential value is redacted, as in a statement that ran.
    sql = "CREATE USER bob PASSWORD = 'hunter2-secret' DEFAULT_ROLE = analyst garbage"
    result = await _run(
        monkeypatch, sql, StatementAnalysis(database="lake", schema="sales", statements=(),
                                            error=SYNTAX),
    )
    assert "hunter2-secret" not in result.original_sql
    # Connection DDL keeps only its kind, even when it does not parse.
    sql = "CREATE OR REPLACE CONNECTION pg TYPE = postgres PASSWORD = 'x' oops"
    result = await _run(
        monkeypatch, sql, StatementAnalysis(database="lake", schema="sales", statements=(),
                                            error=SYNTAX),
    )
    assert result.original_sql == "CREATE OR REPLACE CONNECTION"
    # A statement carrying a secret is recorded by its kind.
    target = AnalyzedObject(kind="connection", written="pg", name=("pg",), access="create")
    statement = _statement("CREATE CONNECTION pg", kind="create connection", error=SYNTAX,
                           target=target, carries_secret=True)
    result = await _run(
        monkeypatch, "CREATE CONNECTION pg",
        StatementAnalysis(database="lake", schema="sales", statements=(statement,), error=None),
    )
    assert result.original_sql == "CREATE CONNECTION"
