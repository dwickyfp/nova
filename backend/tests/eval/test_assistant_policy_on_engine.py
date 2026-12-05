"""Offline trajectories: the loop gates ``query_execute`` on the engine's analysis.

A scripted model proposes SQL; the real ``QueryExecuteTool`` classifies it on a
stand-in engine that analyses statements. Nothing reaches a network, a model
or a database, and the tool's ``run`` is replaced so only the gate is measured.
"""

from __future__ import annotations

from contextlib import asynccontextmanager

import pytest

from app.modules.assistant.service import AssistantLoop, LoopContext
from app.modules.assistant.tools import ToolOutcome, ToolRegistry
from app.modules.assistant.tools import query_execute as module
from app.sql_frontend.analysis.effects import PlanEffects
from app.sql_frontend.engine.analysis import AnalyzedStatement, StatementAnalysis
from tests.benchmark.harness import ScriptedProvider, text_frame, thread, tool_call_frame
from tests.eval.harness import TurnResult

pytestmark = pytest.mark.eval

USER = {
    "username": "alice",
    "active_role": "analyst",
    "assigned_roles": ["analyst"],
    "roles": ["analyst"],
    "default_role": "analyst",
    "session_id": "s",
    "security_context_version": 1,
}


def _analysis(sql: str, kind: str, effects: PlanEffects) -> StatementAnalysis:
    statement = AnalyzedStatement(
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
        error=None,
    )
    return StatementAnalysis("sales", None, (statement,), None)


class Engine:
    analyzes_statements = True

    def __init__(self, analysis: StatementAnalysis) -> None:
        self.analysis = analysis

    def connect_as_caller(self, username, password, *, database=None, identity=None):
        analysis = self.analysis

        class Session:
            async def analyze(self, sql, *, bind=False, names=None):
                return analysis

        @asynccontextmanager
        async def opened():
            yield Session()

        return opened()


class Tool(module.QueryExecuteTool):
    def __init__(self) -> None:
        super().__init__()
        self.runs: list[str] = []

    async def run(self, invocation, context):
        self.runs.append(invocation.arguments["sql"])
        return ToolOutcome(ok=True, summary="1 row (eval)")


async def _turn(monkeypatch, sql: str, analysis: StatementAnalysis):
    monkeypatch.setattr(module, "current_engine", lambda: Engine(analysis))
    tool = Tool()
    registry = ToolRegistry()
    registry.register(tool)
    loop = AssistantLoop(
        provider=ScriptedProvider([tool_call_frame("q1", sql=sql), text_frame()]),
        registry=registry,
        system_prompt="test",
    )
    asked: list[str] = []

    async def consent(_invocation, classification):
        asked.append(classification)
        return False

    frames = [
        frame
        async for frame in loop.run(
            thread=thread(),
            user_content=sql,
            context=LoopContext("bench", user=USER, database="sales"),
            resolve_consent=consent,
        )
    ]
    return tool, asked, TurnResult(frames=frames)


@pytest.mark.asyncio
async def test_a_read_the_engine_confirms_runs_without_asking(monkeypatch):
    sql = "SELECT city FROM outlets"
    tool, asked, result = await _turn(
        monkeypatch, sql, _analysis(sql, "query", PlanEffects(reads_data=True))
    )
    assert asked == []
    assert tool.runs == [sql]
    assert result.finish_reason == "stop"


@pytest.mark.asyncio
async def test_a_delete_the_engine_finds_is_blocked_before_it_runs(monkeypatch):
    sql = "DELETE FROM outlets"
    tool, asked, result = await _turn(
        monkeypatch,
        sql,
        _analysis(sql, "delete", PlanEffects(writes_data=True, deletes_rows=True)),
    )
    assert asked == []
    assert tool.runs == []
    assert result.finish_reason == "denied"
