"""Query history's table filter (Explorer "View all"), evaluated by real PG17."""

from __future__ import annotations

import pytest

from app.common.metadata_audit import InvalidAuditFilter, audit_filter
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg

CASES = [
    ("SELECT * FROM sales_db.orders", None, True),
    ("select * from `sales_db`.`orders` o", "finance_db", True),
    ("SELECT * FROM orders WHERE id=1", "sales_db", True),
    ("SELECT * FROM orders", None, True),
    ("SELECT * FROM orders", "finance_db", False),
    ("SELECT * FROM sales_db.orders_staging", "sales_db", False),
    ("SELECT * FROM finance_db.orders", "finance_db", False),
    ("SELECT order_id FROM sales_db.returns", "sales_db", False),
]


@pytest.mark.parametrize("sql, database, expected", CASES)
async def test_statements_naming_the_table_match(environment, sql, database, expected):  # noqa: F811
    where, params = audit_filter(names_relation=("sales_db", "orders")).where()
    query = f"SELECT {where} AS hit FROM (SELECT %s::text AS sql_text, %s::text AS database_name) e"
    cursor = await environment.admin.execute(query, (*params, sql, database))
    assert (await cursor.fetchall()) == [{"hit": expected}]


@pytest.mark.parametrize("bad", [("sales_db", "or'ders"), ("a.b", "c"), ("only",)])
def test_a_malformed_relation_is_refused(bad):
    with pytest.raises(InvalidAuditFilter):
        audit_filter(names_relation=bad)
