"""Explorer statistics agree across the catalog, schema and table pages (QA D11).

The catalog page counted only ``catalog.schema.table`` names of statements
that ran, the schema page also short names and failed statements, so the two
"Most queried" cards disagreed. Both now count with one function. A table's
"Top queries" lists only statements naming that exact relation.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock

import app.modules.explorer.usage as usage_module
from app.modules.explorer import catalog_insights

NOW = datetime(2026, 12, 11, 12, tzinfo=UTC)
USER = {"username": "admin", "active_role": "ANALYST"}


def _row(sql: str, *, status: str = "SUCCESS", database: str | None = "lake",
         schema: str | None = "sales", minutes: int = 0, user: str = "admin") -> dict:
    return {
        "event_time": NOW - timedelta(minutes=minutes), "user_name": user,
        "active_role": "ANALYST", "sql_text": sql, "rows_affected": None,
        "database_name": database, "schema_name": schema, "status": status,
        "duration_ms": 5, "engine_query_ids": None,
    }


# What the QA run left in the audit, in short: full, two-part and bare names,
# failed statements, other objects whose names contain "orders", and a bare
# name run with no recorded schema.
ROWS = [
    _row("SELECT * FROM lake.sales.orders LIMIT 5", minutes=1),
    _row("SELECT * FROM sales.orders", database="lake", schema=None, minutes=2),
    _row("SELECT * FROM orders", minutes=3),
    _row("SELECT nope_col FROM lake.sales.orders", status="ERROR", minutes=4),
    _row("SELECT * FROM lake.sales.order_log", minutes=5),
    _row("INSERT INTO lake.sales.order_log SELECT * FROM lake.sales.orders", minutes=6),
    _row("SELECT * FROM lake.sales.customers c JOIN lake.sales.orders o ON 1=1", minutes=7),
    _row("CREATE TABLE orders_archive (id INT)", minutes=8),
    _row("CREATE TABLE order_totals (order_id BIGINT)", minutes=9),
    _row("SELECT * FROM lake.sales.orders_manual", minutes=10),
    _row("CREATE TABLE orders (order_id BIGINT)", database="lake", schema=None, minutes=11),
    _row("SELECT * FROM recheck_1210.sales.orders", minutes=12),
]
VISIBLE = {"sales": {"orders", "order_log", "customers"}}


def _events(rows: list[dict]):
    async def events(user, database, words, since):
        upper = [word.upper() for word in words]
        return [row for row in rows if any(word in row["sql_text"].upper() for word in upper)]

    return events


async def test_catalog_and_schema_pages_count_the_same(monkeypatch):
    monkeypatch.setattr(usage_module, "_events", _events(ROWS))
    catalog = await catalog_insights.catalog_insights(USER, "lake", VISIBLE, 30, now=NOW)
    schema = await usage_module.database_usage(
        USER, "lake", "sales", sorted(VISIBLE["sales"]), 30, {}, {}, NOW
    )
    by_catalog = {item.label: item.count for item in catalog.most_queried}
    by_schema = {row.name: row.queries for row in schema.tables}
    assert by_catalog == {"sales.orders": 5, "sales.order_log": 2, "sales.customers": 1}
    assert by_schema == {"orders": 5, "order_log": 2, "customers": 1}


async def test_top_queries_name_only_the_exact_relation(monkeypatch):
    monkeypatch.setattr(usage_module, "_events", _events(ROWS))
    monkeypatch.setattr(usage_module, "_catalog_changes", AsyncMock(return_value=[]))
    result = await usage_module.table_usage(USER, "lake", "sales", "orders", 30, NOW)
    listed = [item.label for item in result.top_queries]
    assert result.total_queries == 5
    for other in ("orders_archive", "order_totals", "orders_manual", "CREATE TABLE orders"):
        assert not any(other in label for label in listed), (other, listed)
    assert not any("nope_col" in label for label in listed)


def test_a_bare_name_needs_the_schema_it_ran_in():
    names = usage_module.names_relation
    assert names("SELECT * FROM orders", "sales", "orders", "lake", catalog="lake",
                 event_schema="sales")
    assert not names("SELECT * FROM orders", "sales", "orders", "lake", catalog="lake",
                     event_schema=None)
