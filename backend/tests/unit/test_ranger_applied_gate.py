from __future__ import annotations

import pytest

from app.integrations.ranger.applied_store import (
    ApplyRefused,
    CatalogObject,
    Readback,
    apply_data_policies,
    governance,
)
from app.integrations.ranger.apply_gate import _lines, compare_grants, tables_for_gate
from app.integrations.ranger.migration import (
    GrantTarget,
    MigrationPlan,
    NamespaceMap,
    PlannedGrant,
    translate,
)
from tests.policy_equivalence.corpus import INT, TEXT, Corpus, _mask, _rows


def test_readback_uses_the_live_name_for_the_stored_id():
    previous = CatalogObject("first", "table", "sales", "public", "Moved.Name")
    replacement = CatalogObject("second", "table", "sales", "public", "orders")
    catalog = {o.target(): o for o in [previous, replacement]}
    row = {"object_id": "first", "scope": "object", "privilege": "SELECT",
           "object_kind": "table", "database_name": None, "schema_name": None,
           "grantee_role": "sales", "grant_option": False}
    store = Readback([], [], [row])
    sql = governance(store, catalog)
    assert sql == 'GRANT SELECT ON TABLE "sales"."public"."Moved.Name" TO ROLE "sales";'
    plan = MigrationPlan(grants=[PlannedGrant(replacement.target(), ("SELECT",), "sales", 31)])
    diff = compare_grants(plan, store, catalog)
    assert [(m["mismatch"], m["object_id"], m["ranger_policy_id"]) for m in diff] == [
        ("missing_grant", "second", 31), ("unexpected_grant", "first", None)]
    assert governance(store, {replacement.target(): replacement}) == ""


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


def _policy_plan() -> MigrationPlan:
    corpus = Corpus("p", "Sales", {"Orders": [("v", INT), ("Email", TEXT)]}, {"an": ["alice"]}, {})
    corpus.policies = [
        _rows(corpus, "Orders", [(["an"], "v > 1")]),
        _mask(corpus, "Orders", "Email", [(["an"], "MASK_NULL", None)]),
    ]
    source = corpus.snapshot()
    return translate(source["roles"], source["policies"], column_types=corpus.column_types())


def test_the_plan_names_its_policies_as_the_policy_store_records_them():
    rows, mask = _policy_plan().data_policies
    assert (rows.full_name, rows.kind, rows.table, rows.column, rows.bound) == (
        "sales.public.rap_orders", "row_access", ("sales", "public", "orders"), None, ("v",))
    assert rows.definition.startswith('CREATE ROW ACCESS POLICY "sales"."public"."rap_orders"\n')
    assert not rows.definition.endswith(";")
    assert (mask.full_name, mask.kind, mask.column, mask.bound) == (
        "sales.public.mask_orders_email", "masking", "email", ("email",))
    assert "WHEN CURRENT_ROLE() IN (an) THEN NULL" in mask.definition


def test_committed_policies_are_loaded_as_the_gateway_loads_them():
    def policy(name, kind, definition):
        return {"policy_name": name, "policy_kind": kind, "definition": definition,
                "database_name": None, "schema_name": None, "table_name": None,
                "column_name": None, "bound_columns": None}

    def attached(name, kind, table, column, bound):
        return {"policy_name": name, "policy_kind": kind, "definition": None,
                "database_name": "sales", "schema_name": "public", "table_name": table,
                "column_name": column, "bound_columns": bound}

    store = Readback([], [], [], [
        policy("sales.public.m", "masking", "CREATE MASKING POLICY m"),
        policy("sales.public.r", "row_access", "CREATE ROW ACCESS POLICY r"),
        attached("sales.public.r", "row_access", "Orders", "", ["v", "w"]),
        attached("sales.public.m", "masking", "Orders", "email", ["email"]),
    ])
    assert governance(store, {}).splitlines() == [
        "CREATE MASKING POLICY m;",
        "CREATE ROW ACCESS POLICY r;",
        'ALTER TABLE "sales"."public"."Orders" ADD ROW ACCESS POLICY "sales"."public"."r" '
        'ON ("v", "w");',
        'ALTER TABLE "sales"."public"."Orders" ALTER COLUMN "email" SET MASKING POLICY '
        '"sales"."public"."m";',
    ]


class _Store:
    """A connection whose policy store holds `rows` and records each call."""

    def __init__(self, rows):
        self.rows = rows
        self.calls = []

    async def execute(self, sql, params=None):
        self.calls.append((sql, params))
        rows = self.rows

        class Cursor:
            async def fetchall(self):
                return rows

        return Cursor()


async def test_applying_the_policies_again_changes_nothing_and_a_different_one_refuses():
    plan = _policy_plan()
    empty = _Store([])
    await apply_data_policies(empty, plan)
    writes = [sql.split("(")[0] for sql, _ in empty.calls[1:]]
    create, attach = "SELECT nova_meta.create_data_policy", "SELECT nova_meta.attach_data_policy"
    assert writes == [create, attach] * 2
    assert empty.calls[2][1] == ("sales", "public", "orders", "", "row_access",
                                 "sales.public.rap_orders", ["v"])

    stored = []
    for p in plan.data_policies:
        stored.append({"policy_name": p.full_name, "policy_kind": p.kind,
                       "definition": p.definition, "database_name": None})
        stored.append({"policy_name": p.full_name, "policy_kind": p.kind, "definition": None,
                       "database_name": p.table[0], "schema_name": p.table[1],
                       "table_name": p.table[2], "column_name": p.column or "",
                       "bound_columns": list(p.bound)})
    same = _Store(stored)
    await apply_data_policies(same, plan)
    assert len(same.calls) == 1

    stored[0] = {**stored[0], "definition": "CREATE ROW ACCESS POLICY other"}
    with pytest.raises(ApplyRefused, match="differs from the plan"):
        await apply_data_policies(_Store(stored), plan)
    stored[0] = {**stored[0], "definition": plan.data_policies[0].definition}
    stored[1] = {**stored[1], "bound_columns": ["email"]}
    with pytest.raises(ApplyRefused, match="another policy than the plan"):
        await apply_data_policies(_Store(stored), plan)
