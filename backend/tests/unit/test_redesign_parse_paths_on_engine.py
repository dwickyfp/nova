"""Redesign parse paths asked of the engine (W5 R11).

On an engine that analyses statements, "Allow for this chat" scopes and a task
graph's read and write tables come from the gateway's analysis on the caller's
own session; the app's grammar is never reached. Elsewhere the grammar reads
them, as before.
"""

from __future__ import annotations

from contextlib import asynccontextmanager

import pytest

from app.modules.assistant import chat_grants
from app.modules.task_orchestration import router as tasks_router
from app.sql_frontend.analysis.effects import PlanEffects
from app.sql_frontend.engine.analysis import (
    AnalysisError,
    AnalyzedObject,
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


def obj(name: tuple[str, ...], access: str, kind: str = "relation") -> AnalyzedObject:
    return AnalyzedObject(kind=kind, written=".".join(name), name=name, access=access)


def statement(*objects: AnalyzedObject, target: AnalyzedObject | None = None,
              error: AnalysisError | None = None) -> AnalyzedStatement:
    effects = PlanEffects(reads_data=True, writes_data=target is not None)
    return AnalyzedStatement(
        index=0, start=0, end=1, line=1, column=1,
        kind="insert" if target else "query", effects=effects,
        read_only=target is None, transaction_control=False, session_state=False,
        allowed_in_transaction=True, carries_secret=False, objects=objects,
        target=target, positional_parameters=0, named_parameters=(), columns=None,
        error=error,
    )


def analysis(*statements: AnalyzedStatement) -> StatementAnalysis:
    return StatementAnalysis("sales", "public", statements, None)


class Engine:
    analyzes_statements = True

    def __init__(self, answers: dict[str, StatementAnalysis | Exception]) -> None:
        self.answers = answers
        self.asked: list[tuple[str, str | None, str]] = []

    def connect_as_caller(self, username, password, *, database=None, identity=None):
        engine = self

        class Session:
            async def analyze(self, sql, *, bind=False, names=None):
                engine.asked.append((sql, database, identity.active_role))
                answer = engine.answers[sql]
                if isinstance(answer, Exception):
                    raise answer
                return answer

        @asynccontextmanager
        async def opened():
            assert (username, password) == ("alice", "")
            yield Session()

        return opened()


@pytest.fixture
def no_grammar(monkeypatch):
    """The app's grammar must not be reached on this engine."""
    from app.sql_frontend.analysis import lineage

    def refuse(*_a, **_k):
        raise AssertionError("the app grammar parsed on the LakeSpace engine")

    monkeypatch.setattr(chat_grants, "parse_statement", refuse)
    monkeypatch.setattr(lineage, "statement_lineage", refuse)


def use(monkeypatch, engine) -> None:
    from app.sql_frontend import engine as engine_package

    monkeypatch.setattr(engine_package, "current_engine", lambda: engine)


FINANCE = "SELECT cost_center, SUM(amount) FROM gl_entries GROUP BY 1"
JOINED = "SELECT * FROM orders o JOIN hr.public.staff s ON s.id = o.owner"


async def test_chat_scopes_are_the_databases_the_engine_reads(monkeypatch, no_grammar) -> None:
    engine = Engine({
        FINANCE: analysis(statement(obj(("finance", "public", "gl_entries"), "read"))),
        JOINED: analysis(statement(obj(("sales", "public", "orders"), "read"),
                                   obj(("hr", "public", "staff"), "read"))),
    })
    use(monkeypatch, engine)

    scopes = await chat_grants.scopes_as_caller(
        "query_execute", {"sql": FINANCE}, database="finance", role="analyst", user=USER)
    assert scopes == {"source:finance@ANALYST"}
    joined = await chat_grants.scopes_as_caller(
        "query_execute", {"sql": JOINED}, database="sales", role="analyst", user=USER)
    assert joined == {"source:sales@ANALYST", "source:hr@ANALYST"}
    # Asked on the caller's session, in the chat's database, as the chat's role.
    assert engine.asked == [(FINANCE, "finance", "analyst"), (JOINED, "sales", "analyst")]
    # A call without SQL is scoped by its tool and asks nothing.
    assert await chat_grants.scopes_as_caller(
        "list_tables", {}, database="sales", role="analyst", user=USER
    ) == {"tool:list_tables@ANALYST"}
    assert len(engine.asked) == 2


@pytest.mark.parametrize("answer", [
    RuntimeError("engine unavailable"),
    StatementAnalysis("sales", "public", (), AnalysisError("LAKESPACE_SYNTAX", "42601", "x")),
    analysis(statement(error=AnalysisError("LAKESPACE_OBJECT_NOT_FOUND", "42P01", "x"))),
    analysis(statement(obj(("analyst",), "read", kind="role"))),
    analysis(statement()),
])
async def test_a_call_the_engine_cannot_scope_is_never_covered(
    monkeypatch, no_grammar, answer
) -> None:
    use(monkeypatch, Engine({FINANCE: answer}))

    scopes = await chat_grants.scopes_as_caller(
        "query_execute", {"sql": FINANCE}, database="finance", role="analyst", user=USER)

    assert scopes == frozenset()


async def test_chat_scopes_need_a_role(monkeypatch, no_grammar) -> None:
    use(monkeypatch, Engine({}))
    assert await chat_grants.scopes_as_caller(
        "query_execute", {"sql": FINANCE}, database="finance", role="", user=USER
    ) == frozenset()


async def test_off_the_engine_the_grammar_scopes_the_call(monkeypatch) -> None:
    class StarRocks:
        analyzes_statements = False

    use(monkeypatch, StarRocks())
    scopes = await chat_grants.scopes_as_caller(
        "query_execute", {"sql": "SELECT 1 FROM finance_db.gl"}, database=None,
        role="analyst", user=USER)
    assert scopes == {"source:finance_db@ANALYST"}


async def test_graph_table_uses_come_from_the_engine(monkeypatch, no_grammar) -> None:
    load = "INSERT INTO finance.public.daily SELECT * FROM orders"
    audit = "INSERT INTO sales.public.audit SELECT * FROM sales.public.orders"
    broken = "SELEC"
    engine = Engine({
        load: analysis(statement(obj(("sales", "public", "orders"), "read"),
                                 target=obj(("finance", "public", "daily"), "write", "table"))),
        audit: analysis(statement(obj(("sales", "public", "orders"), "read"),
                                  target=obj(("sales", "public", "audit"), "write", "table"))),
        broken: analysis(statement(error=AnalysisError("LAKESPACE_SYNTAX", "42601", "x"))),
        "SELECT 1": RuntimeError("engine unavailable"),
    })
    use(monkeypatch, engine)
    tasks = [
        {"handler": "sql", "database_name": "sales", "definition": load},
        {"handler": "python", "definition": "print('hi')"},
        {"handler": "sql_script", "database_name": "sales",
         "handler_config": {"statements": [audit, broken]}},
        {"handler": "sql", "database_name": "ops", "definition": "SELECT 1"},
    ]

    reads, writes = await tasks_router._table_uses(tasks, USER)

    assert [item.name for item in reads] == ["sales.public.orders"]
    assert [item.name for item in writes] == ["finance.public.daily", "sales.public.audit"]
    # One caller session per task database, under the active role.
    assert [(sql, db) for sql, db, _ in engine.asked] == [
        (load, "sales"), (audit, "sales"), (broken, "sales"), ("SELECT 1", "ops"),
    ]
    assert {role for *_, role in engine.asked} == {"analyst"}


async def test_graph_table_uses_without_a_valid_session_are_empty(
    monkeypatch, no_grammar
) -> None:
    engine = Engine({})
    use(monkeypatch, engine)
    tasks = [{"handler": "sql", "database_name": "sales", "definition": "SELECT 1"}]

    assert await tasks_router._table_uses(tasks, {"username": "alice"}) == ([], [])
    assert engine.asked == []
