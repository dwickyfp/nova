from contextlib import asynccontextmanager
from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core import deps
from app.core.exceptions import register_exception_handlers
from app.modules.access_control.security_context import SecurityContext
from app.modules.monitoring import ai_usage
from app.modules.monitoring import repository as repository_module
from app.modules.monitoring.ai_usage import AIUsageService, _event, sql_actions
from app.modules.monitoring.router import router

ADMIN = SecurityContext("admin", "ACCOUNTADMIN")
NOW = datetime(2026, 9, 25, 12, tzinfo=UTC)


@pytest.mark.parametrize(
    ("sql", "expected"),
    [
        ("SELECT AI_COMPLETE('hi'), AI_SENTIMENT(txt) FROM t", ["AI_COMPLETE", "AI_SENTIMENT"]),
        ("SELECT 'AI_COMPLETE(secret)', 1 /* AI_SENTIMENT(x) */", []),
        ("SELECT AI_COMPLETE('a'), AI_COMPLETE('b')", ["AI_COMPLETE"]),
        ("SELECT `AI_COMPLETE`('hi')", ["AI_COMPLETE"]),
        ("UPDATE t SET label = AI_CLASSIFY(txt, 'a,b')", ["AI_CLASSIFY"]),
        ("DELETE FROM t WHERE AI_FILTER(txt, 'obsolete') = 'true'", ["AI_FILTER"]),
        ("EXPLAIN SELECT AI_COMPLETE('hi')", []),
        ("CREATE FUNCTION AI_COMPLETE(x STRING) RETURNS STRING AS x", []),
        ("CREATE TABLE t AS SELECT AI_COMPLETE('hi') AS answer", ["AI_COMPLETE"]),
        ("SELECT 'x\\' AI_COMPLETE(password)'", []),
    ],
)
def test_detect_only_executable_functions(sql, expected):
    assert sql_actions(sql) == expected


def event(name="one", at="2026-09-25T10:00:00", **kwargs):
    values = dict(
        user="alice",
        source="assistant",
        action="LakeStudio / Assistant",
        model="model-a",
        prompt=100,
        completion=20,
        total=120,
        status="recorded",
    )
    return _event(name, at, **{**values, **kwargs})


@pytest.fixture
def service(monkeypatch):
    service = AIUsageService()
    for method in ("_messages", "_functions", "_function_tokens"):
        monkeypatch.setattr(service, method, AsyncMock(return_value=([], False)))
    return service


async def test_summary_missing_usage_comparison_and_zero_days(service):
    service._messages.side_effect = [
        ([event(), event("two", model="model-b", prompt=50, completion=10, total=60)], False),
        ([event("prior", at="2026-09-18T10:00:00", total=90)], False),
    ]
    service._functions.side_effect = [
        (
            [
                event(
                    "query",
                    source="functions",
                    action="AI_COMPLETE",
                    model=None,
                    prompt=None,
                    completion=None,
                    total=None,
                    status="error",
                )
            ],
            False,
        ),
        ([], False),
    ]
    data = await service.dashboard(now=NOW)
    assert data["summary"]["total_tokens"] == 180
    assert data["summary"]["activities"] == 3
    assert data["summary"]["coverage_percent"] == 66.7
    assert data["summary"]["avg_tokens"] == 90
    assert data["summary"]["failed_activities"] == 1
    assert data["token_change_percent"] == 100
    assert len(data["daily"]) == 7
    assert data["daily"][0]["total_tokens"] == 0
    assert data["models"][0]["name"] == "model-a"
    assert data["activities"][-1]["total_tokens"] is None or any(
        row["total_tokens"] is None for row in data["activities"]
    )
    begin, end = service._messages.call_args_list[1].args
    assert begin == datetime(2026, 9, 12, tzinfo=UTC)
    assert end == datetime(2026, 9, 18, 12, tzinfo=UTC)


async def test_filters_apply_to_every_aggregate_and_pagination(service):
    service._messages.return_value = ([event(), event("two", user="bob")], False)
    data = await service.dashboard(now=NOW, user_name="bob", offset=1, limit=1)
    assert data["summary"]["activities"] == 1
    assert data["users"][0]["name"] == "bob"
    assert data["total"] == 1
    assert data["activities"] == []
    assert data["filters"]["users"] == ["alice", "bob"]


async def test_partial_data_never_has_a_comparison(service):
    service._messages.return_value = ([event()], True)
    service._functions.side_effect = RuntimeError("sensitive database error")
    data = await service.dashboard(now=NOW)
    assert data["partial"]
    assert data["previous_summary"] is None
    assert data["token_change_percent"] is None
    assert "sensitive" not in str(data)


async def test_all_failed_is_unavailable_not_zero(service):
    for method in (service._messages, service._functions, service._function_tokens):
        method.side_effect = RuntimeError("offline")
    with pytest.raises(ai_usage.AIUsageUnavailable):
        await service.dashboard(now=NOW)


@pytest.fixture
def connection(monkeypatch):
    from psycopg.pq import TransactionStatus

    conn = MagicMock()
    conn.info.transaction_status = TransactionStatus.INTRANS
    cursor = AsyncMock()
    cursor.fetchone.return_value = {"valid": True}
    cursor.fetchall.return_value = []
    conn.execute = AsyncMock(return_value=cursor)

    @asynccontextmanager
    async def transaction(actor, *, read_only=False):
        assert actor == ADMIN and read_only
        from types import SimpleNamespace
        yield SimpleNamespace(connection=conn, actor=actor)

    @asynccontextmanager
    async def scope(actor, *, read_only=False):
        assert actor == ADMIN and read_only
        yield conn

    monkeypatch.setattr(repository_module, "metadata_transaction", transaction)
    monkeypatch.setattr(ai_usage, "metadata_scope", scope)
    return conn, cursor


async def test_message_query_excludes_retired_smart_answers_and_projects_no_content(connection):
    conn, _ = connection
    await AIUsageService()._messages(NOW, NOW, actor=ADMIN)
    sql, params = conn.execute.call_args.args
    assert "nova_meta.config_assistant_messages" in sql
    assert "NOT IN ('__smart__', '__auto__')" in sql
    assert "content" not in sql and "steps" not in sql
    assert params == (NOW, NOW, ai_usage.SOURCE_LIMIT + 1)


def test_null_and_zero_are_distinct():
    assert event(prompt=0, completion=0, total=None)["total_tokens"] == 0
    assert event(prompt=5, completion=None, total=None)["total_tokens"] is None
    assert event(prompt=-1, completion=True, total=None)["total_tokens"] is None


async def test_sql_history_uses_pg_timestamps_and_never_returns_sql(connection):
    conn, cursor = connection
    cursor.fetchall.return_value = [
        {
            "log_id": "q1",
            "event_time": NOW,
            "user_name": "alice",
            "sql_text": "SELECT AI_COMPLETE('private prompt')",
            "status": "SUCCESS",
            "duration_ms": 40,
        },
        {
            "log_id": "q2",
            "event_time": NOW,
            "user_name": "alice",
            "sql_text": "SELECT 'AI_COMPLETE(secret)'",
            "status": "SUCCESS",
            "duration_ms": 10,
        },
    ]
    events, limited = await AIUsageService()._functions(NOW, NOW, actor=ADMIN)
    sql, params = conn.execute.call_args.args
    assert "nova_meta.audit_log" in sql and "CONVERT_TZ" not in sql
    assert params[:2] == (NOW, NOW)
    assert len(events) == 1 and events[0]["at"] == NOW.isoformat()
    assert events[0]["total_tokens"] is None
    assert "private prompt" not in str(events) and "sql_text" not in events[0]
    assert not limited
    assert sorted(params[2:-1]) == sorted(f"%{name}%" for name in ai_usage.FUNCTIONS)
    assert sql.count("UPPER(sql_text) LIKE %s") == len(ai_usage.FUNCTIONS)


@pytest.mark.parametrize(("role", "status"), [("analyst", 403), ("ACCOUNTADMIN", 200)])
def test_api_role_boundary(monkeypatch, role, status):
    app = FastAPI()
    register_exception_handlers(app)
    app.include_router(router)
    app.dependency_overrides[deps.get_current_user] = lambda: {
        "username": "test",
        "roles": [role],
        "active_role": role,
    }
    dashboard = AsyncMock(return_value={"summary": {}})
    monkeypatch.setattr(ai_usage.ai_usage_service, "dashboard", dashboard)
    with TestClient(app) as client:
        response = client.get("/ai/usage")
    assert response.status_code == status
    assert dashboard.call_count == int(status == 200)


def test_api_bounds_and_no_exception_details(monkeypatch):
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[deps.get_current_user] = lambda: {
        "username": "test",
        "roles": ["ACCOUNTADMIN"],
        "active_role": "ACCOUNTADMIN",
    }
    monkeypatch.setattr(
        ai_usage.ai_usage_service,
        "dashboard",
        AsyncMock(side_effect=ai_usage.AIUsageUnavailable("secret")),
    )
    with TestClient(app) as client:
        assert client.get("/ai/usage?days=31").status_code == 422
        assert client.get("/ai/usage?source=invalid").status_code == 422
        assert client.get("/ai/usage?limit=1000").status_code == 422
        response = client.get("/ai/usage")
        assert response.status_code == 503
        assert "secret" not in response.text


async def test_measured_function_tokens_are_read_from_the_gateway_usage_table(connection):
    conn, cursor = connection
    fields = (
        "usage_id",
        "recorded_at",
        "function_name",
        "model_name",
        "status",
        "prompt_tokens",
        "completion_tokens",
        "total_tokens",
        "duration_ms",
    )
    cursor.fetchall.return_value = [
        dict(zip(fields, row, strict=True))
        for row in [
            [7, NOW, "AI_COMPLETE", "model-a", "success", 300, 40, 340, 900],
            [6, NOW, "AI_SUMMARIZE", "model-a", "error", 0, 0, 0, 20],
        ]
    ]
    events, truncated = await AIUsageService()._function_tokens(
        datetime(2026, 9, 19, tzinfo=UTC),
        NOW,
        actor=ADMIN,
    )
    assert truncated is False
    assert "nova_meta.usage_llm_functions" in conn.execute.call_args.args[0]
    first, second = events
    assert (first["source"], first["action"], first["model"]) == (
        "function_tokens",
        "AI_COMPLETE",
        "model-a",
    )
    assert (first["input_tokens"], first["output_tokens"], first["total_tokens"]) == (300, 40, 340)
    # The engine does not tell the gateway who ran the SQL.
    assert first["user_name"] == "" and second["status"] == "error"


async def test_function_tokens_count_towards_the_dashboard_totals(service):
    service._function_tokens.side_effect = [
        (
            [
                event(
                    "usage",
                    source="function_tokens",
                    action="AI_COMPLETE",
                    user="",
                    prompt=300,
                    completion=40,
                    total=340,
                    status="success",
                )
            ],
            False,
        ),
        ([], False),
    ]

    data = await service.dashboard(now=NOW)

    assert data["summary"]["total_tokens"] == 340
    assert {row["source"] for row in data["coverage"]} >= {"functions", "function_tokens"}


@pytest.mark.asyncio
async def test_provider_model_filter_reports_p50_and_last_failure(service):
    """Frame 60d's drawer summarizes one provider's models over seven days."""
    service._messages.return_value = ([
        event("a", "2026-09-25T09:00:00", model="sonnet", duration_ms=1000),
        event("b", "2026-09-25T10:00:00", model="haiku", duration_ms=3000, status="error"),
        event("c", "2026-09-25T11:00:00", model="sonnet", duration_ms=2000),
        event("d", "2026-09-25T11:30:00", model="gpt-legacy", duration_ms=9000, status="error"),
    ], False)
    data = await service.dashboard(now=NOW, models=["sonnet", "haiku"])
    summary = data["summary"]
    assert summary["activities"] == 3
    assert summary["failed_activities"] == 1
    assert summary["p50_duration_ms"] == 2000
    assert summary["last_failed_at"].startswith("2026-09-25T10:00:00")


async def test_lakespace_functions_come_from_the_gateways_audited_batches(
    connection, monkeypatch,
):
    """On the LakeSpace engine the calls are measured, not lexed (W5 R11)."""
    from types import SimpleNamespace

    monkeypatch.setattr(
        "app.sql_frontend.engine.current_engine",
        lambda: SimpleNamespace(analyzes_statements=True),
    )

    def _no_lexer(sql):
        raise AssertionError("the StarRocks lexer is not used on the LakeSpace engine")

    monkeypatch.setattr(ai_usage, "sql_actions", _no_lexer)
    conn, cursor = connection
    later = NOW.replace(minute=5)
    cursor.fetchall.return_value = [
        {"log_id": "a3", "event_time": later, "user_name": "alice", "object_name": "AI_COMPLETE",
         "status": "SUCCESS", "duration_ms": 30, "query_id": "q-1"},
        {"log_id": "a2", "event_time": NOW, "user_name": "alice", "object_name": "AI_SENTIMENT",
         "status": "DENIED", "duration_ms": 5, "query_id": "q-1"},
        {"log_id": "a1", "event_time": NOW, "user_name": "bob", "object_name": "AI_FILTER",
         "status": "SUCCESS", "duration_ms": 7, "query_id": None},
    ]
    events, limited = await AIUsageService()._functions(NOW, NOW, actor=ADMIN)
    sql, params = conn.execute.call_args.args
    assert "event_type='AI_FUNCTION'" in sql and "sql_text" not in sql
    assert params == (NOW, NOW, ai_usage.SOURCE_LIMIT + 1)
    assert not limited
    by_id = {e["id"]: e for e in events}
    assert by_id["query:q-1"]["action"] == "AI_COMPLETE + AI_SENTIMENT"
    assert by_id["query:q-1"]["at"] == NOW.isoformat()
    assert by_id["query:q-1"]["status"] == "denied"
    assert by_id["query:q-1"]["duration_ms"] == 35
    assert by_id["query:batch:a1"]["user_name"] == "bob"
    assert by_id["query:batch:a1"]["action"] == "AI_FILTER"
