"""Frame 04p: a function's statements, Used in and Callable by, as the caller sees them."""

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock

import pytest

from app.modules.explorer import function_usage
from app.modules.explorer.function_usage import calls_function, function_grants, popularity_level
from app.modules.explorer.schemas import UsedInItem
from tests.unit.policy_store_grants import grant

NOW = datetime(2026, 12, 5, 12, 0, tzinfo=UTC)


@pytest.mark.parametrize(
    ("sql", "event_db", "expected"),
    [
        ("SELECT sales_db.net_revenue(amount, 0, 0) FROM orders", None, True),
        ("SELECT `sales_db`.`net_revenue` (a, b, c) FROM orders", None, True),
        ("SELECT net_revenue(a, b, c) FROM orders", "sales_db", True),
        ("SELECT NET_REVENUE(a, b, c) FROM orders", "sales_db", True),
        # Another database's same-named function, or a bare call from elsewhere.
        ("SELECT finance_db.net_revenue(a, b, c)", None, False),
        ("SELECT net_revenue(a, b, c) FROM t", "finance_db", False),
        # A column or table named like the function is not a call.
        ("SELECT net_revenue FROM sales_db.daily", "sales_db", False),
        ("SELECT gross_net_revenue(a) FROM t", "sales_db", False),
    ],
)
def test_a_statement_counts_when_it_calls_the_function(sql, event_db, expected):
    assert calls_function(sql, "sales_db", "net_revenue", event_db) is expected


def test_popularity_is_the_quartile_among_the_databases_functions():
    assert popularity_level(0, [5, 9]) == 0
    assert popularity_level(10, [1, 2, 3]) == 4
    assert popularity_level(1, [5, 6, 7]) == 1
    assert popularity_level(6, [5, 6, 7]) == 3
    assert popularity_level(5, []) == 4


def test_grants_come_from_function_grants_only():
    grants = [
        grant("USAGE", "FUNCTION", "lake", "sales_db", "net_revenue", grantee="finance"),
        grant("USAGE", "ALL FUNCTION", "lake", "sales_db", grantee="analyst"),
        # A table grant, another function and another schema do not cover it.
        grant("SELECT", "ALL TABLE", "lake", "sales_db", grantee="sales_read"),
        grant("USAGE", "FUNCTION", "lake", "sales_db", "gross_margin", grantee="other"),
        grant("USAGE", "ALL FUNCTION", "lake", "hr_db", grantee="hr"),
    ]
    found = function_grants(grants, "sales_db", "net_revenue")
    assert [(g.role, g.privileges, g.how) for g in found] == [
        ("analyst", ["USAGE"], "Database rule"),
        ("finance", ["USAGE"], "Direct grant"),
    ]


async def test_insights_count_the_callers_statements_by_day(monkeypatch):
    seen = {}

    async def events(user, database, words, since):
        seen["words"], seen["since"] = words, since
        return [
            {
                "event_time": NOW - timedelta(hours=1),
                "sql_text": "SELECT net_revenue(a,b,c) FROM o",
                "database_name": "sales_db",
                "status": "OK",
            },
            {
                "event_time": NOW - timedelta(days=1),
                "sql_text": "SELECT sales_db.net_revenue(a,b,c)",
                "database_name": None,
                "status": "ERROR",
            },
            {
                "event_time": NOW - timedelta(days=1),
                "sql_text": "SELECT fiscal_quarter(d)",
                "database_name": "sales_db",
                "status": "OK",
            },
            {
                "event_time": NOW - timedelta(days=2),
                "sql_text": "SELECT net_revenue FROM t",
                "database_name": "sales_db",
                "status": "OK",
            },
        ]

    async def used_in(user, catalog, database, name):
        return [UsedInItem(kind="Task", label="daily_revenue_rollup")]

    monkeypatch.setattr(function_usage, "_events", events)
    monkeypatch.setattr(function_usage, "used_in", used_in)
    result = await function_usage.function_insights(
        {"active_role": "ANALYST"}, "lake", "sales_db", "net_revenue", ["fiscal_quarter"],
        days=7, now=NOW,
    )
    assert seen["words"] == ("fiscal_quarter", "net_revenue")
    assert seen["since"] == NOW - timedelta(days=7)
    assert (result.queries, result.errors, result.calls, result.scope) == (2, 1, None, "own")
    assert [point.value for point in result.per_day] == [0, 0, 0, 0, 0, 1, 1]
    assert result.per_day[-1].day == "2026-12-05"
    assert result.popularity == 4
    assert result.used_in == [UsedInItem(kind="Task", label="daily_revenue_rollup")]


async def test_used_in_keeps_the_sources_that_answer(monkeypatch):
    async def metrics(user, database, name):
        raise RuntimeError("store unreachable")

    async def tasks(user, catalog, database, name):
        assert catalog == "lake"
        return [UsedInItem(kind="Task", label="daily_revenue_rollup")]

    monkeypatch.setattr(function_usage, "_metrics", metrics)
    monkeypatch.setattr(function_usage, "_tasks", tasks)
    used = await function_usage.used_in({}, "lake", "sales_db", "net_revenue")
    assert [item.kind for item in used] == ["Task"]


async def test_tasks_that_call_the_function_come_from_the_callers_show_tasks(monkeypatch):
    import contextlib

    shown: list[tuple[str, str]] = []

    class Caller:
        async def tasks(self, catalog, database):
            shown.append((catalog, database))
            return [
                {"name": "daily_revenue_rollup", "definition": "SELECT net_revenue(x) FROM t"},
                {"name": "cleanup", "definition": "DELETE FROM t"},
            ]

    @contextlib.asynccontextmanager
    async def caller_metadata(user):
        yield Caller()

    from app.modules.explorer import repository

    monkeypatch.setattr(repository, "caller_metadata", caller_metadata)
    used = await function_usage._tasks({}, "lake", "sales_db", "net_revenue")
    assert [item.label for item in used] == ["daily_revenue_rollup"]
    assert shown == [("lake", "sales_db")]


async def test_function_access_shows_others_roles_only_to_a_security_admin(monkeypatch):
    from app.modules.access_control.service import access_control_service
    from app.modules.explorer import access

    listed = AsyncMock(return_value=[
        grant("USAGE", "ALL FUNCTION", "lake", "sales_db", grantee=role)
        for role in ("analyst", "finance")])
    monkeypatch.setattr(access_control_service, "visible_grants", listed)
    monkeypatch.setattr(
        access, "_is_security_admin", lambda user: user["active_role"] == "SECURITYADMIN"
    )

    def user(role):
        return {"username": "ana", "active_role": role, "assigned_roles": [role],
                "session_id": "s1", "security_context_version": 1}

    own = await function_usage.function_access(user("ANALYST"), "sales_db", "net_revenue")
    assert (own.scope, [g.role for g in own.grants]) == ("own", ["analyst"])
    every = await function_usage.function_access(user("SECURITYADMIN"), "sales_db",
                                                 "net_revenue")
    assert (every.scope, [g.role for g in every.grants]) == ("all", ["analyst", "finance"])

def test_language_comes_from_the_function_properties():
    from app.modules.explorer.function_usage import function_language

    assert function_language('{"symbol":"f","type":"Python","file":"x.py"}') == "Python"
    assert function_language('{"file":"udf.jar","symbol":"a.B"}') == "Java"
    assert function_language(None) == "SQL"


async def test_functions_usage_counts_each_function_once_per_statement(monkeypatch):
    async def events(user, database, words, since):
        row = {
            "event_time": NOW,
            "user_name": "ana",
            "sql_text": "SELECT net_revenue(a,b,c), fiscal_quarter(d) FROM o",
            "database_name": "sales_db",
        }
        return [row, dict(row)]

    monkeypatch.setattr(function_usage, "_events", events)
    result = await function_usage.functions_usage(
        {"active_role": "ANALYST"},
        "sales_db",
        ["fiscal_quarter", "mask_email", "net_revenue"],
        now=NOW,
    )
    assert [(f.name, f.queries) for f in result.functions] == [
        ("fiscal_quarter", 1),
        ("mask_email", 0),
        ("net_revenue", 1),
    ]
    assert result.scope == "own"


def test_a_body_calling_an_ai_function_is_ai():
    from app.modules.explorer.function_usage import function_language

    assert function_language("AI_CLASSIFY(note, 'refund,damage')") == "AI"
    assert function_language("ai_query(body, '{}')") == "AI"
    # A name that only contains an AI function's name is not a call.
    assert function_language("my_ai_complete_flag(x)") == "SQL"


def _engine(monkeypatch, lakespace: bool, records: dict[str, dict]):
    from app.modules.access_control.security_context import SecurityContext
    from app.modules.monitoring import gateway

    seen: dict = {}

    async def statistics(actor, ids, timeout=2.0):
        seen["ids"] = list(ids)
        return {query_id: records[query_id] for query_id in ids if query_id in records}

    monkeypatch.setattr(gateway, "on_lakespace", lambda: lakespace)
    monkeypatch.setattr(gateway, "statement_statistics", statistics)
    monkeypatch.setattr(SecurityContext, "from_session", staticmethod(lambda user: object()))
    return seen


ROWS = [
    {
        "sql_text": "SELECT net_revenue(a,b,c) FROM o",
        "database_name": "sales_db",
        "engine_query_ids": ["q1"],
    },
    {
        "sql_text": "SELECT sales_db.net_revenue(a), fiscal_quarter(d)",
        "database_name": None,
        "engine_query_ids": ["q2"],
    },
    {"sql_text": "SELECT 1", "database_name": "sales_db", "engine_query_ids": ["q3"]},
]


async def test_evaluations_sum_the_engines_function_calls(monkeypatch):
    seen = _engine(
        monkeypatch,
        True,
        {
            "q1": {"function_calls": {"sales_db.net_revenue": 4100}},
            "q2": {"function_calls": {"sales_db.net_revenue": 900, "sales_db.fiscal_quarter": 7}},
        },
    )
    totals = await function_usage.evaluation_counts(
        {}, "sales_db", ["net_revenue", "fiscal_quarter"], ROWS
    )
    assert totals == {"net_revenue": 5000, "fiscal_quarter": 7}
    # Only statements that call a listed function are read.
    assert seen["ids"] == ["q1", "q2"]


@pytest.mark.parametrize(
    ("lakespace", "records"),
    [
        (False, {}),  # StarRocks: no engine records
        (True, {"q1": {"function_calls": {}}}),  # q2's record is gone
        (True, {"q1": {"function_calls": {}}, "q2": {"function_calls": None}}),  # not reported
    ],
)
async def test_evaluations_are_unknown_unless_every_record_reports_them(
    monkeypatch, lakespace, records
):
    _engine(monkeypatch, lakespace, records)
    assert await function_usage.evaluation_counts({}, "sales_db", ["net_revenue"], ROWS) is None


def test_function_calls_parse_strictly():
    from app.modules.monitoring.gateway import _function_calls

    assert _function_calls('{"Sales_DB.Net_Revenue": 3}') == {"sales_db.net_revenue": 3}
    assert _function_calls(None) is None
    assert _function_calls('{"sales_db.f": -1}') is None
    assert _function_calls("not json") is None
