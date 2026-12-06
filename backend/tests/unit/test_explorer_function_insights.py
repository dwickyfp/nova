"""Frame 04p: a function's statements, Used in and Callable by, as the caller sees them."""

from datetime import UTC, datetime, timedelta

import pytest

from app.modules.explorer import function_usage
from app.modules.explorer.function_usage import calls_function, function_grants, popularity_level
from app.modules.explorer.schemas import UsedInItem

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


def test_grants_come_from_function_policies_only():
    policies = [
        {
            "policyType": 0,
            "resources": {
                "database": {"values": ["sales_db"]},
                "function": {"values": ["net_revenue"]},
            },
            "policyItems": [{"roles": ["FINANCE"], "accesses": [{"type": "usage"}]}],
            "createdBy": "sara",
        },
        {
            "policyType": 0,
            "resources": {"database": {"values": ["sales_*"]}, "function": {"values": ["*"]}},
            "policyItems": [
                {
                    "roles": ["ANALYST"],
                    "accesses": [{"type": "usage"}, {"type": "drop", "isAllowed": False}],
                }
            ],
        },
        # A table policy, a disabled one and another database do not cover it.
        {
            "policyType": 0,
            "resources": {"database": {"values": ["sales_db"]}, "table": {"values": ["*"]}},
            "policyItems": [{"roles": ["SALES_READ"], "accesses": [{"type": "select"}]}],
        },
        {
            "policyType": 0,
            "isEnabled": False,
            "resources": {"database": {"values": ["sales_db"]}, "function": {"values": ["*"]}},
            "policyItems": [{"roles": ["INTERN"], "accesses": [{"type": "usage"}]}],
        },
        {
            "policyType": 0,
            "resources": {"database": {"values": ["finance_db"]}, "function": {"values": ["*"]}},
            "policyItems": [{"roles": ["AUDIT"], "accesses": [{"type": "usage"}]}],
        },
    ]
    grants = function_grants(policies, "sales_db", "net_revenue")
    assert [(g.role, g.privileges, g.how) for g in grants] == [
        ("ANALYST", ["USAGE"], "Database rule"),
        ("FINANCE", ["USAGE"], "Direct grant"),
    ]
    assert grants[1].granted_by == "sara"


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

    async def used_in(user, database, name):
        return [UsedInItem(kind="View", label="v_revenue_daily")]

    monkeypatch.setattr(function_usage, "_events", events)
    monkeypatch.setattr(function_usage, "used_in", used_in)
    result = await function_usage.function_insights(
        {"active_role": "ANALYST"}, "sales_db", "net_revenue", ["fiscal_quarter"], days=7, now=NOW
    )
    assert seen["words"] == ("fiscal_quarter", "net_revenue")
    assert seen["since"] == NOW - timedelta(days=7)
    assert (result.queries, result.errors, result.calls, result.scope) == (2, 1, None, "own")
    assert [point.value for point in result.per_day] == [0, 0, 0, 0, 0, 1, 1]
    assert result.per_day[-1].day == "2026-12-05"
    assert result.popularity == 4
    assert result.used_in == [UsedInItem(kind="View", label="v_revenue_daily")]


async def test_used_in_keeps_the_sources_that_answer(monkeypatch):
    async def metrics(user, database, name):
        return [UsedInItem(kind="Metric", label="sales_analytics · net_revenue")]

    async def views(user, database, name):
        raise RuntimeError("engine unreachable")

    async def tasks(user, database, name):
        return [UsedInItem(kind="Task", label="daily_revenue_rollup")]

    metrics.__name__, views.__name__, tasks.__name__ = "_metrics", "_views", "_tasks"
    monkeypatch.setattr(function_usage, "_metrics", metrics)
    monkeypatch.setattr(function_usage, "_views", views)
    monkeypatch.setattr(function_usage, "_tasks", tasks)
    assert [item.kind for item in await function_usage.used_in({}, "sales_db", "net_revenue")] == [
        "Metric",
        "Task",
    ]


async def test_function_access_shows_others_roles_only_to_a_security_admin(monkeypatch):
    from app.modules.access_control.service import access_control_service
    from app.modules.explorer import access

    policies = [
        {
            "policyType": 0,
            "resources": {"database": {"values": ["sales_db"]}, "function": {"values": ["*"]}},
            "policyItems": [{"roles": ["ANALYST", "FINANCE"], "accesses": [{"type": "usage"}]}],
        }
    ]

    async def listed():
        return policies

    monkeypatch.setattr(access_control_service, "list_managed_policies", listed)
    monkeypatch.setattr(
        access, "_is_security_admin", lambda user: user["active_role"] == "SECURITYADMIN"
    )
    own = await function_usage.function_access(
        {"active_role": "ANALYST"}, "sales_db", "net_revenue"
    )
    assert (own.scope, [g.role for g in own.grants]) == ("own", ["ANALYST"])
    every = await function_usage.function_access(
        {"active_role": "SECURITYADMIN"}, "sales_db", "net_revenue"
    )
    assert (every.scope, [g.role for g in every.grants]) == ("all", ["ANALYST", "FINANCE"])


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


def _engine(monkeypatch, nova: bool, records: dict[str, dict]):
    from app.modules.access_control.security_context import SecurityContext
    from app.modules.monitoring import gateway

    seen: dict = {}

    async def statistics(actor, ids, timeout=2.0):
        seen["ids"] = list(ids)
        return {query_id: records[query_id] for query_id in ids if query_id in records}

    monkeypatch.setattr(gateway, "on_nova", lambda: nova)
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
    ("nova", "records"),
    [
        (False, {}),  # StarRocks: no engine records
        (True, {"q1": {"function_calls": {}}}),  # q2's record is gone
        (True, {"q1": {"function_calls": {}}, "q2": {"function_calls": None}}),  # not reported
    ],
)
async def test_evaluations_are_unknown_unless_every_record_reports_them(monkeypatch, nova, records):
    _engine(monkeypatch, nova, records)
    assert await function_usage.evaluation_counts({}, "sales_db", ["net_revenue"], ROWS) is None


def test_function_calls_parse_strictly():
    from app.modules.monitoring.gateway import _function_calls

    assert _function_calls('{"Sales_DB.Net_Revenue": 3}') == {"sales_db.net_revenue": 3}
    assert _function_calls(None) is None
    assert _function_calls('{"sales_db.f": -1}') is None
    assert _function_calls("not json") is None
