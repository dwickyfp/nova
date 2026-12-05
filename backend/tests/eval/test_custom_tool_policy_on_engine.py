"""Offline trajectories: the loop asks before a custom tool the engine finds writing.

A scripted model calls a stored procedure; the real ``CustomToolRunner``
classifies the call on a stand-in engine that analyses statements. No network,
model or database is used, and ``run`` is replaced so only the gate is measured.
"""

from __future__ import annotations

from contextlib import asynccontextmanager

import pytest

from app.modules.agents.tools import custom_tool as module
from app.modules.assistant.service import AssistantLoop, LoopContext
from app.modules.assistant.tools import ToolOutcome, ToolRegistry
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


def _analysis(kind: str, effects: PlanEffects) -> StatementAnalysis:
    statement = AnalyzedStatement(
        index=0,
        start=0,
        end=1,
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
    return StatementAnalysis("scratch", None, (statement,), None)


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


class Runner(module.CustomToolRunner):
    def __init__(self, statement: str) -> None:
        super().__init__(
            {
                "name": "load",
                "kind": "procedure",
                "database_name": "scratch",
                "definition": {
                    "parameters": [{"name": "value", "type": "string"}],
                    "statements": [statement],
                },
            }
        )
        self.runs: list[dict] = []

    async def run(self, invocation, context):
        self.runs.append(invocation.arguments)
        return ToolOutcome(ok=True, summary="done (eval)")


async def _turn(monkeypatch, statement: str, analysis: StatementAnalysis, *, approve: bool):
    monkeypatch.setattr(module, "current_engine", lambda: Engine(analysis))
    tool = Runner(statement)
    registry = ToolRegistry()
    registry.register(tool)
    loop = AssistantLoop(
        provider=ScriptedProvider(
            [tool_call_frame("c1", name=tool.name, arguments={"value": "north"}), text_frame()]
        ),
        registry=registry,
        system_prompt="test",
    )
    asked: list[str] = []

    async def consent(_invocation, classification):
        asked.append(classification)
        return approve

    frames = [
        frame
        async for frame in loop.run(
            thread=thread(),
            user_content="Load north",
            context=LoopContext("bench", user=USER, database="sales"),
            resolve_consent=consent,
        )
    ]
    return tool, asked, TurnResult(frames=frames)


async def test_a_procedure_the_engine_finds_read_only_runs_without_asking(monkeypatch):
    tool, asked, result = await _turn(
        monkeypatch,
        "SELECT * FROM outlets WHERE region = {{value}}",
        _analysis("query", PlanEffects(reads_data=True)),
        approve=False,
    )
    assert asked == [] and tool.runs == [{"value": "north"}]
    assert result.finish_reason == "stop"


async def test_a_procedure_the_engine_finds_writing_asks_and_waits(monkeypatch):
    tool, asked, _ = await _turn(
        monkeypatch,
        "INSERT INTO log VALUES ({{value}})",
        _analysis("insert", PlanEffects(writes_data=True)),
        approve=False,
    )
    assert asked == ["destructive"] and tool.runs == []
