"""Join discovery on the LakeSpace engine (W5 R11): the gateway's
``AnalyzeJoins`` answer as the Python client reads it, batching under the
gateway's limits, the syntax analysis service and its cache, and query
history read without the app grammar."""

from __future__ import annotations

import copy
import json
from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest

from app.sql_frontend.engine import syntax
from app.sql_frontend.engine.analysis import AnalysisFormatError
from app.sql_frontend.engine.gateway import GatewaySession
from app.sql_frontend.engine.joins import (
    ACTION,
    FORMAT,
    MAX_REQUEST_BYTES,
    MAX_STATEMENTS,
    REQUEST_FORMAT,
    AnalyzedJoins,
    JoinPair,
    StatementJoins,
    joins_request,
    parse_joins,
)
from app.sql_frontend.engine.port import AnalysisUnavailable

PAYLOAD = {
    "format": FORMAT,
    "dialect": "lakespace-sql/1",
    "statements": [
        {
            "pairs": [
                {
                    "left_table": "tp.orders",
                    "left_column": "ck",
                    "right_table": "tp.customer",
                    "right_column": "id",
                }
            ]
        },
        {
            "error": {
                "code": "LAKESPACE_SYNTAX_ERROR",
                "sqlstate": "42601",
                "message": "expected a statement",
            }
        },
    ],
}


def test_the_answer_reads_as_pairs_and_errors() -> None:
    answered = parse_joins(PAYLOAD, 2)
    joined, broken = answered.statements
    assert joined.pairs == (JoinPair("tp.orders", "ck", "tp.customer", "id"),)
    assert joined.pairs[0].ordered() == ("tp.customer.id", "tp.orders.ck")
    assert broken.pairs == () and broken.error is not None


@pytest.mark.parametrize(
    "change",
    [
        lambda p: p.update(format="lakespace-expressions/1"),
        lambda p: p["statements"].pop(),
        lambda p: p["statements"][0]["pairs"][0].update(left_table=""),
        lambda p: p["statements"][0]["pairs"][0].pop("right_column"),
        lambda p: p.pop("dialect"),
    ],
)
def test_a_payload_outside_the_format_is_refused(change) -> None:
    changed = copy.deepcopy(PAYLOAD)
    change(changed)
    with pytest.raises(AnalysisFormatError):
        parse_joins(changed, 2)


def test_the_request_names_its_format_and_omits_an_empty_database() -> None:
    assert joins_request([("select 1", "tp"), ("select 2", None)]) == {
        "format": REQUEST_FORMAT,
        "statements": [{"sql": "select 1", "database": "tp"}, {"sql": "select 2"}],
    }
    with pytest.raises(ValueError):
        joins_request([("select 1", None)] * (MAX_STATEMENTS + 1))


def _session(asked: list[dict]) -> GatewaySession:
    def do_action(action, options):
        assert action.type == ACTION
        request = json.loads(action.body.to_pybytes())
        assert len(action.body.to_pybytes()) <= MAX_REQUEST_BYTES
        asked.append(request)
        answer = {
            "format": FORMAT,
            "dialect": "d1",
            "statements": [{"pairs": []} for _ in request["statements"]],
        }
        return [SimpleNamespace(body=SimpleNamespace(to_pybytes=lambda: json.dumps(answer)))]

    session = object.__new__(GatewaySession)
    session._client = SimpleNamespace(
        _flight=SimpleNamespace(do_action=do_action),
        _call=lambda ask, first: ask(),
    )
    session._options = lambda: None
    return session


def test_the_session_batches_by_count_and_size_and_refuses_one_too_long() -> None:
    asked: list[dict] = []
    many = [(f"select {i}", "tp") for i in range(MAX_STATEMENTS + 2)]
    answered = _session(asked).analyze_joins(many)
    assert [len(r["statements"]) for r in asked] == [MAX_STATEMENTS, 2]
    assert len(answered.statements) == MAX_STATEMENTS + 2

    asked.clear()
    wide = "select '" + "x" * 400_000 + "'"
    huge = "select '" + "x" * MAX_REQUEST_BYTES + "'"
    answered = _session(asked).analyze_joins(
        [(wide, None), (huge, None), (wide, None), (wide, None)]
    )
    # Two wide statements fit a request; the huge one is answered here, unasked.
    assert [len(r["statements"]) for r in asked] == [2, 1]
    assert answered.statements[1].error is not None
    assert all(s.error is None for i, s in enumerate(answered.statements) if i != 1)


class _Engine:
    analyzes_statements = True

    def __init__(self) -> None:
        self.asked: list[list[tuple]] = []
        self.signed_in: list[tuple] = []

    def connect_as_service_principal(
        self, principal, password, *, purpose, role=None, acting_as=None
    ):
        engine = self

        class _Session:
            async def analyze_joins(self, statements):
                engine.asked.append(list(statements))
                return AnalyzedJoins(
                    "lakespace-sql/1",
                    tuple(
                        StatementJoins(pairs=(JoinPair(f"{db}.a", "id", f"{db}.b", "a_id"),))
                        if "join" in sql
                        else StatementJoins()
                        for sql, db in statements
                    ),
                )

        @asynccontextmanager
        async def opened():
            engine.signed_in.append((principal, password, purpose, role, acting_as))
            yield _Session()

        return opened()


@pytest.fixture
def engine(monkeypatch):
    held = _Engine()
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: held)
    monkeypatch.setattr("app.sql_frontend.analysis.joins.join_pairs", _no_app_grammar)
    syntax.JOINS.clear()
    yield held
    syntax.JOINS.clear()


def _no_app_grammar(*args, **kwargs):
    raise AssertionError("the app grammar read a statement on the LakeSpace engine")


async def test_the_service_asks_once_per_statement_and_database(engine) -> None:
    join = "select 1 from a join b on a.id = b.a_id"
    answers = await syntax.analyze_joins([(join, "tp"), (join, "tp"), (join, "hr")])
    assert answers[(join, "hr")].pairs[0].left_table == "hr.a"
    assert engine.asked == [[(join, "tp"), (join, "hr")]]
    assert engine.signed_in == [("svc_syntax", "", "syntax_analysis", "syntax_analysis", None)]
    await syntax.analyze_joins([(join, "tp")])
    assert len(engine.asked) == 1, "the cache answers the second time"


async def test_history_joins_counts_only_the_callers_families(engine) -> None:
    from app.modules.ontology.contracts import Actor
    from app.modules.ontology.evidence.discovery import history_joins
    from tests.unit._ontology import user as session_user

    user = session_user("alice", "analyst", version=3)
    actor = Actor.from_user(user)
    mine = {
        "principal": actor.principal,
        "active_role": actor.active_role,
        "security_context_version": actor.security_context_version,
        "database": "tp",
    }
    theirs = dict(mine, principal="bob")
    join = "select 1 from a join b on a.id = b.a_id"

    class _Repository:
        async def page(self, kind, *, after, limit):
            if after:
                return []
            return [
                {"id": "1", "canonical": join, "scope": mine},
                {"id": "2", "canonical": "select 1", "scope": mine},
                {"id": "3", "canonical": join, "scope": theirs},
            ]

    counts, read = await history_joins(user, {"tp.a", "tp.b"}, _Repository())
    assert read == 2
    assert counts == {("tp.a.id", "tp.b.a_id"): 1}
    assert engine.asked == [[(join, "tp"), ("select 1", "tp")]]


async def test_starrocks_has_no_join_analysis(monkeypatch) -> None:
    monkeypatch.setattr(
        "app.sql_frontend.engine.current_engine",
        lambda: SimpleNamespace(analyzes_statements=False),
    )
    with pytest.raises(AnalysisUnavailable):
        await syntax.analyze_joins([("select 1", None)])
