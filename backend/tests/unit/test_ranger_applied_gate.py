from __future__ import annotations

import pytest

from app.integrations.ranger.applied_store import ApplyRefused, CatalogObject, Readback, governance
from app.integrations.ranger.apply_gate import _lines, compare_grants, tables_for_gate
from app.integrations.ranger.migration import GrantTarget, MigrationPlan, NamespaceMap, PlannedGrant


def test_readback_uses_the_live_name_for_the_stored_id():
    previous = CatalogObject("first", "table", "sales", "public", "Moved.Name")
    replacement = CatalogObject("second", "table", "sales", "public", "orders")
    catalog = {o.target(): o for o in [previous, replacement]}
    row = {"object_id": "first", "scope": "object", "privilege": "SELECT",
           "object_kind": "table", "database_name": None, "schema_name": None,
           "grantee_role": "sales", "grant_option": False}
    store = Readback([], [], [row])
    sql = governance(store, catalog, [])
    assert sql == 'GRANT SELECT ON TABLE "sales"."public"."Moved.Name" TO ROLE "sales";'
    plan = MigrationPlan(grants=[PlannedGrant(replacement.target(), ("SELECT",), "sales", 31)])
    diff = compare_grants(plan, store, catalog)
    assert [(m["mismatch"], m["object_id"], m["ranger_policy_id"]) for m in diff] == [
        ("missing_grant", "second", 31), ("unexpected_grant", "first", None)]
    assert governance(store, {replacement.target(): replacement}, []) == ""


def test_database_and_wildcard_grants_are_checked_without_an_object_id():
    target = GrantTarget("table", "sales", "public", all_in_schema=True)
    database = GrantTarget("database", "sales")
    plan = MigrationPlan(usage=[PlannedGrant(database, ("USAGE",), "ANALYST")],
                         grants=[PlannedGrant(target, ("SELECT",), "ANALYST", 12)])
    rows = [{"scope": scope, "object_kind": kind, "object_id": None, "database_name": "sales",
             "schema_name": schema, "privilege": privilege, "grantee_role": "analyst",
             "grant_option": False} for scope, kind, schema, privilege in [
                 ("all", "table", "public", "SELECT"), ("database", None, None, "USAGE")]]
    assert compare_grants(plan, Readback([], [], rows), {}) == []
    rows[0]["grant_option"] = True
    assert compare_grants(plan, Readback([], [], rows), {})[0]["mismatch"] == "unexpected_grant"


def test_incomplete_inventory_or_oracle_output_refuses_verification():
    obj = CatalogObject("id", "table", "sales", "public", "orders")
    with pytest.raises(ApplyRefused, match="Inventory differs"):
        tables_for_gate([], {obj.target(): obj}, NamespaceMap())
    with pytest.raises(ApplyRefused, match="omitted"):
        _lines("", {"1"})
    line = '{"id":"1","corpus":"applied"}'
    with pytest.raises(ApplyRefused, match="unexpected cases"):
        _lines(line + "\n" + line, {"1"})
