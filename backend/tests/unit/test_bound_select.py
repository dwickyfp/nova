"""validate_bound_select: one SELECT inside an agent's table binding (frame 11a)."""

import asyncio

import pytest

from app.sql_frontend.binding.models import TableName
from app.sql_frontend.bound_select import validate_bound_select
from app.sql_frontend.errors import SemanticError

PHYSICAL = {
    "sales_db.refunds": ("refund_id", "order_id", "amount", "reason", "customer_email"),
    "sales_db.orders": ("order_id", "plan", "region", "total"),
    "hr_db.salaries": ("person", "salary"),
}
BINDINGS = {
    "sales_db.refunds": frozenset({"refund_id", "order_id", "amount", "reason"}),
    "sales_db.orders": frozenset({"order_id", "plan", "region", "total"}),
}


async def _columns(name: TableName) -> tuple[str, ...]:
    return PHYSICAL.get(f"{name.database}.{name.table}", ())


def check(sql: str, bindings=BINDINGS):
    return asyncio.run(validate_bound_select(sql, bindings, _columns))


@pytest.mark.parametrize("sql", [
    "SELECT reason, sum(amount) AS total_refunds FROM sales_db.refunds GROUP BY reason",
    "SELECT r.reason, o.plan FROM sales_db.refunds r "
    "JOIN sales_db.orders o ON r.order_id = o.order_id",
    "WITH big AS (SELECT order_id, amount FROM sales_db.refunds WHERE amount > 10) "
    "SELECT count(*) FROM big",
    "SELECT plan FROM sales_db.orders WHERE order_id IN (SELECT order_id FROM sales_db.refunds)",
    "SELECT * FROM sales_db.orders",
    "SELECT o.* FROM sales_db.orders o ORDER BY total DESC LIMIT 5",
    "SELECT x.n FROM (SELECT count(*) AS n FROM sales_db.refunds) x",
])
def test_queries_inside_the_binding_pass(sql):
    result = check(sql)
    assert result.tables


@pytest.mark.parametrize(("sql", "message"), [
    ("SELECT person FROM hr_db.salaries", "hr_db.salaries is not a table"),
    ("SELECT customer_email FROM sales_db.refunds", "customer_email is not a column"),
    ("SELECT r.customer_email FROM sales_db.refunds r", "customer_email is not a column"),
    ("SELECT * FROM sales_db.refunds", "SELECT *"),
    ("SELECT r.* FROM sales_db.refunds r", "SELECT *"),
    ("WITH s AS (SELECT person FROM hr_db.salaries) SELECT * FROM s", "hr_db.salaries"),
    ("SELECT amount FROM sales_db.refunds WHERE order_id IN "
     "(SELECT person FROM hr_db.salaries)", "hr_db.salaries"),
    ("SELECT r.amount FROM sales_db.refunds r JOIN hr_db.salaries s ON s.person = r.reason",
     "hr_db.salaries"),
    ("SELECT amount FROM sales_db.refunds WHERE lower(customer_email) LIKE '%x%'",
     "customer_email"),
    ("SELECT amount AS customer_email FROM sales_db.refunds", "customer_email belongs"),
    ("SELECT r.amount FROM sales_db.refunds r JOIN sales_db.orders o USING (order_id)", "USING"),
    ("DELETE FROM sales_db.refunds", "Only one SELECT"),
    ("INSERT INTO sales_db.refunds SELECT * FROM sales_db.refunds", "Only one SELECT"),
    ("DROP TABLE sales_db.refunds", "Only one SELECT"),
    ("SELECT 1; SELECT 2", "one valid SELECT"),
    ("SELECT amount FROM refunds", "Only one SELECT"),
    ("SELECT * FROM information_schema.tables", "System tables"),
    ("WITH c AS (SELECT amount AS secret FROM sales_db.refunds) "
     "SELECT customer_email FROM sales_db.refunds", "customer_email is not a column"),
    ("SELECT x.customer_email FROM (SELECT customer_email FROM sales_db.refunds) x",
     "customer_email"),
    ("SELECT table_name FROM default_catalog.information_schema.tables", "System tables"),
    ("SELECT * FROM TABLE(generate_series(1, 3))", "Only one SELECT"),
    ("SELECT sleep(10) FROM sales_db.orders", "Only one SELECT"),
    ("SELECT nothing FROM sales_db.orders", "nothing is not a column"),
])
def test_queries_outside_the_binding_are_refused(sql, message):
    with pytest.raises(SemanticError, match=message.replace("*", r"\*").replace("(", r"\(")):
        check(sql)
