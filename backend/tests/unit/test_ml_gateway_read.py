"""ML input queries on the LakeSpace engine (W5 R11).

Training, batch prediction and the other ML reads take a user query. On the
LakeSpace engine the gateway checks it on the caller's session, bound under
the caller's role and database, and the app grammar parses nothing: exactly
one read passes, anything else or an unanswered check is refused.
"""

from __future__ import annotations

import copy
import json
from contextlib import asynccontextmanager
from pathlib import Path

import pytest

from app.core.exceptions import ForbiddenSQLError
from app.modules.ml_engine.service import MLEngineService
from app.modules.ml_engine.spec import InvalidMLSpec, MLSecurityContext
from app.sql_frontend.engine.analysis import parse_analysis
from tests.unit.single_engine import starrocks_path

GOLDEN = (
    Path(__file__).resolve().parents[3]
    / "engine/crates/lakespace-gateway/tests/fixtures/lakespace-analysis-1.json"
)
_PAYLOAD = json.loads(
    json.dumps(json.loads(GOLDEN.read_text())["analysis"])
    .replace("<database>", "lake").replace("<schema>", "public")
)
SELECT, DELETE = _PAYLOAD["statements"]
CALLER = MLSecurityContext(
    "alice", "", database="sales", role="ANALYST", session_id="s-1",
    security_context_version=4,
)


def _analysis(*statements: dict, error: dict | None = None, sql: str = "") -> object:
    payload = copy.deepcopy(_PAYLOAD)
    payload["statements"] = []
    for s in statements:
        s = copy.deepcopy(s)
        s["span"] = {**s["span"], "start": 0, "end": len(sql.encode())}
        payload["statements"].append(s)
    if error is not None:
        payload["error"] = error
    return parse_analysis(payload)


class _Engine:
    analyzes_statements = True

    def __init__(self, answer: object) -> None:
        self.answer = answer
        self.calls: list[tuple] = []

    def connect_as_caller(self, principal, password, *, identity=None, database=None):
        engine = self

        class _Session:
            async def analyze(self, sql, *, bind=False, names=None):
                engine.calls.append((principal, identity, database, sql, bind))
                if isinstance(engine.answer, Exception):
                    raise engine.answer
                return engine.answer

        @asynccontextmanager
        async def opened():
            yield _Session()

        return opened()


@pytest.fixture
def no_app_grammar(monkeypatch):
    def refuse(*args, **kwargs):
        raise AssertionError("the app grammar parsed an ML query on the LakeSpace engine")

    from app.sql_frontend import preparation

    monkeypatch.setattr(preparation, "parse_statement", refuse, raising=False)
    monkeypatch.setattr(preparation, "prepare_stream_sql", refuse)
    monkeypatch.setattr("app.sql_frontend.planning.planner.SQLPlanner.preflight", refuse)


def _engine(monkeypatch, answer: object) -> _Engine:
    engine = _Engine(answer)
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: engine)
    return engine


@starrocks_path
async def test_one_read_is_checked_as_the_caller_and_kept_as_written(
    monkeypatch, no_app_grammar,
) -> None:
    sql = "SELECT visits, spend FROM @models/data.csv"
    engine = _engine(monkeypatch, _analysis(SELECT, sql=sql))
    service = MLEngineService.__new__(MLEngineService)
    assert await service._prepare_user_sql(sql, CALLER) == sql
    [(principal, identity, database, analysed, bind)] = engine.calls
    assert (principal, database, analysed, bind) == ("alice", "sales", sql, True)
    assert (identity.principal, identity.active_role) == ("alice", "ANALYST")
    assert (identity.session_id, identity.security_context_version) == ("s-1", 4)


@starrocks_path
@pytest.mark.parametrize(
    "answer",
    [
        _analysis(DELETE, sql="delete from t"),
        _analysis(SELECT, SELECT, sql="select 1"),
        _analysis(),
    ],
)
async def test_anything_but_one_read_is_refused(monkeypatch, no_app_grammar, answer) -> None:
    _engine(monkeypatch, answer)
    service = MLEngineService.__new__(MLEngineService)
    with pytest.raises(InvalidMLSpec, match="exactly one read-only query"):
        await service._prepare_user_sql("delete from t", CALLER)


@starrocks_path
async def test_the_gateways_refusal_and_an_unanswered_check_refuse(
    monkeypatch, no_app_grammar,
) -> None:
    error = {
        "code": "LAKESPACE_OBJECT_NOT_FOUND", "sqlstate": "42S02",
        "message": "table customers does not exist",
    }
    _engine(monkeypatch, _analysis(error=error))
    service = MLEngineService.__new__(MLEngineService)
    with pytest.raises(InvalidMLSpec, match="customers does not exist"):
        await service._prepare_user_sql("SELECT * FROM customers", CALLER)

    _engine(monkeypatch, ConnectionError("gateway down"))
    with pytest.raises(InvalidMLSpec, match="could not be checked"):
        await service._prepare_user_sql("SELECT * FROM customers", CALLER)


@starrocks_path
async def test_the_guard_and_the_caller_come_first(monkeypatch, no_app_grammar) -> None:
    engine = _engine(monkeypatch, _analysis(SELECT, sql="x"))
    service = MLEngineService.__new__(MLEngineService)
    with pytest.raises(ForbiddenSQLError):
        await service._prepare_user_sql("DROP ROLE ACCOUNTADMIN", CALLER)
    with pytest.raises(InvalidMLSpec, match="caller credentials"):
        await service._prepare_user_sql("SELECT 1", MLSecurityContext("alice", ""))
    assert engine.calls == []
