import sqlite3

import pytest

from app.integrations.ranger.compiler import compile_scope_filter
from app.modules.access_control.row_conditions import (
    intersect_filters,
    is_managed_scope,
    named_predicate,
)


@pytest.mark.parametrize("attribute", ["3,4", "4", None])
def test_combined_filter_only_returns_intersection_and_missing_scope_returns_nothing(attribute):
    scope = compile_scope_filter(role="SALES", bindings=[("region", "scope_region", ["3"])])
    assert is_managed_scope(scope, "SALES")
    predicate = named_predicate("region_id IN (3) -- Asia Pacific")[1]
    combined = intersect_filters(scope, {"orders_region_apac": predicate})
    macro = "${{GET_USER_ATTR_Q('nova_scope.SALES.region', '__nova_no_scope__')}}"
    with sqlite3.connect(":memory:") as db:
        db.create_function(
            "FIND_IN_SET", 2, lambda value, allowed: int(str(value) in allowed.split(","))
        )
        db.execute("CREATE TABLE orders (id INTEGER, scope_region TEXT, region_id INTEGER)")
        db.executemany(
            "INSERT INTO orders VALUES (?,?,?)",
            [
                (1, "3", 3),
                (2, "3", 4),
                (3, "4", 3),
                (4, "5", 3),
                (5, "__nova_no_scope__", 3),
            ],
        )

        def selected(expression):
            query = "SELECT id FROM orders WHERE " + expression.replace(macro, ":attribute")
            return {
                row[0] for row in db.execute(query, {"attribute": attribute or "__nova_no_scope__"})
            }

        allowed = selected(combined)
        if attribute is None:
            assert allowed == set()
        else:
            assert allowed == selected(scope) & selected(predicate)
            assert allowed == ({1, 3} if attribute == "3,4" else {3})
        assert allowed <= selected(scope)
        assert allowed <= selected(predicate)


def test_named_condition_rejects_additional_expressions():
    with pytest.raises(ValueError):
        named_predicate("region_id IN (3) OR active")
