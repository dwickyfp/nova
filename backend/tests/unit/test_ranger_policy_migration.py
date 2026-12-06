"""Ranger → LakeSpace policy migration (ADR-003 D1.6): translate exactly or report."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.integrations.ranger import migrate
from app.integrations.ranger.compiler import (
    compile_access_policy,
    compile_mask_policy,
    compile_row_filter_policy,
)
from app.integrations.ranger.migration import (
    NamespaceMap,
    _Refused,
    check_expression,
    render_sql,
    translate,
)

TYPES = {
    "sales.orders.region": "VARCHAR",
    "sales.orders.amount": "DECIMAL(12,2)",
    "sales.customers.email": "VARCHAR",
    "sales.customers.birth_date": "DATE",
}


def access(policy_id: int, resources: dict, items: list[dict], **extra) -> dict:
    return {
        "id": policy_id, "name": f"p{policy_id}", "policyType": 0,
        "resources": {key: {"values": values} for key, values in resources.items()},
        "policyItems": items, **extra,
    }


def item(roles=(), accesses=("select",), **extra) -> dict:
    return {"roles": list(roles), "accesses": [{"type": a, "isAllowed": True} for a in accesses],
            **extra}


def table(db="sales", tbl="orders", column=("*",)) -> dict:
    return {
        "catalog": ["default_catalog"], "database": [db], "table": [tbl], "column": list(column),
    }


def reasons(plan, name=None) -> set[str]:
    return {e.reason for e in plan.report if name is None or e.name == name}


# ── Roles ────────────────────────────────────────────────────────────────────


def test_roles_become_nova_roles_and_memberships():
    plan = translate(
        [
            {"name": "ANALYST", "users": [{"name": "alice"}], "roles": [{"name": "SENIOR"}]},
            {"name": "ACCOUNTADMIN", "users": [{"name": "nova_admin"}]},
            {"name": "OPS", "groups": [{"name": "ops-team"}]},
            {"name": "LEADS", "users": [{"name": "bob", "isAdmin": True}]},
        ],
        [],
    )
    assert plan.roles == ["CREATE ROLE IF NOT EXISTS analyst;"]  # ACCOUNTADMIN is built in
    assert plan.role_grants == [
        "GRANT ROLE accountadmin TO USER nova_admin;",
        "GRANT ROLE analyst TO USER alice;",
    ]
    assert reasons(plan, "OPS") == {"group_member"}
    assert reasons(plan, "LEADS") == {"role_admin"}


def test_a_member_role_is_reported_never_granted():
    # Ranger in active_role mode gives SENIOR none of ANALYST's policies; a
    # LakeSpace role grant would let it inherit them, which widens its access.
    plan = translate(
        [{"name": "ANALYST", "users": [{"name": "alice"}],
          "roles": [{"name": "SENIOR"}, {"name": "INTERN"}]}],
        [access(1, table(), [item(["ANALYST"])])],
    )
    assert plan.roles == ["CREATE ROLE IF NOT EXISTS analyst;"]
    assert plan.role_grants == ["GRANT ROLE analyst TO USER alice;"]
    assert plan.object_grants == ["GRANT SELECT ON TABLE sales.public.orders TO ROLE analyst;"]
    entries = [e.as_dict() for e in plan.report]
    assert [(e["name"], e["item"], e["reason"]) for e in entries] == [
        ("ANALYST", "member role SENIOR", "member_role"),
        ("ANALYST", "member role INTERN", "member_role"),
    ]
    assert "widens its access" in entries[0]["detail"]
    assert "SENIOR" in entries[0]["detail"] and "ANALYST" in entries[0]["detail"]


# ── Access policies ──────────────────────────────────────────────────────────


def test_nova_managed_access_policy_round_trips_to_a_grant():
    policy = compile_access_policy(
        role="ANALYST", catalog="default_catalog", database="sales", table="orders",
        accesses=["select"],
    ).to_api()
    plan = translate([], [{**policy, "id": 7}])
    assert plan.report == []
    assert plan.object_grants == ["GRANT SELECT ON TABLE sales.public.orders TO ROLE analyst;"]
    assert plan.usage_grants == [
        "GRANT USAGE ON DATABASE sales TO ROLE analyst;",
        "GRANT USAGE ON SCHEMA sales.public TO ROLE analyst;",
    ]


def test_wildcards_lists_views_and_schema_privileges():
    plan = translate([], [
        access(1, table(tbl="*"), [item(["ANALYST"], ["select", "insert"])]),
        access(2, {"catalog": ["default_catalog"], "database": ["sales", "hr"],
                   "view": ["v_orders"]}, [item(["ANALYST"])]),
        access(3, {"catalog": ["default_catalog"], "database": ["sales"]},
               [item(["ENGINEER"], ["create table", "create view"])]),
    ], namespace=NamespaceMap(schema="MAIN"))
    assert plan.report == []
    assert plan.object_grants == [
        "GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA sales.main TO ROLE analyst;",
        "GRANT SELECT ON VIEW sales.main.v_orders TO ROLE analyst;",
        "GRANT SELECT ON VIEW hr.main.v_orders TO ROLE analyst;",
        "GRANT CREATE TABLE, CREATE MODEL, CREATE VIEW ON SCHEMA sales.main TO ROLE engineer;",
    ]


#: The plan ``test_model_creation_follows_create_table`` expects; the policy
#: engine's tests load the same file and decide CREATE MODEL from it.
MODEL_GRANTS = (
    Path(__file__).parents[3]
    / "engine/crates/lakespace-policy/tests/fixtures/migrated_model_grants.sql"
)


def test_model_creation_follows_create_table():
    # Ranger has no model privilege, and StarRocks let anyone who could read
    # the training data create a model. The plan grants CREATE MODEL on a
    # schema only with CREATE TABLE there: the engineer keeps training, the
    # analyst who only reads the data does not.
    plan = translate(
        [{"name": "ENGINEER", "users": [{"name": "eve"}]},
         {"name": "ANALYST", "users": [{"name": "alice"}]}],
        [
            access(1, {"catalog": ["default_catalog"], "database": ["sales"]},
                   [item(["ENGINEER"], ["create table"])]),
            access(2, table(), [item(["ANALYST", "ENGINEER"])]),
        ],
    )
    assert plan.report == []
    assert plan.object_grants == [
        "GRANT CREATE TABLE, CREATE MODEL ON SCHEMA sales.public TO ROLE engineer;",
        "GRANT SELECT ON TABLE sales.public.orders TO ROLE analyst;",
        "GRANT SELECT ON TABLE sales.public.orders TO ROLE engineer;",
    ]
    assert render_sql(plan) == MODEL_GRANTS.read_text()


@pytest.mark.parametrize(("policy", "expected"), [
    (access(1, table(), [item(["A"]), {**item(), "users": ["alice"]}]), {"user_grantee"}),
    (access(1, table(), [{**item(), "groups": ["public"]}]), {"group_grantee"}),
    (access(1, table(), [item(["A"])], denyPolicyItems=[item(["B"])]), {"deny_item"}),
    (access(1, table(), [item(["A"])], allowExceptions=[item(["B"])]), {"allow_exception"}),
    (access(1, table(), [item(["A"])], denyExceptions=[item(["B"])]), {"deny_exception"}),
    (access(1, table(column=("region",)), [item(["A"])]), {"column_level_access"}),
    (access(1, table(tbl="ord*"), [item(["A"])]), {"partial_wildcard"}),
    (access(1, {**table(), "catalog": ["pg_lake"]}, [item(["A"])]), {"external_catalog"}),
    (access(1, table(), [item(["A"], ["drop"])]), {"unmapped_access"}),
    (access(1, table(), [{**item(["A"]), "delegateAdmin": True}]), {"delegate_admin"}),
    (access(1, table(), [{**item(["A"]), "conditions": [{"type": "ip"}]}]), {"item_condition"}),
    (access(1, table(), [item(["A"])], isEnabled=False), {"disabled"}),
    (access(1, table(), [item(["A"])], validitySchedules=[{"startTime": "x"}]),
     {"validity_schedule"}),
    (access(1, {"catalog": ["default_catalog"], "database": ["*"]}, [item(["A"])]),
     {"all_databases"}),
    (access(1, {"catalog": ["default_catalog"]}, [item(["A"], ["usage"])]),
     {"no_nova_equivalent"}),
    (access(1, {"catalog": ["default_catalog"], "database": ["sales"], "function": ["f"]},
            [item(["A"])]), {"no_nova_equivalent"}),
])
def test_inexpressible_access_policies_are_reported_whole(policy, expected):
    plan = translate([], [policy])
    assert reasons(plan) == expected
    assert plan.statements == []  # nothing from a reported policy, not even its good items
    assert all(e.name == "p1" and e.object_id == 1 for e in plan.report)


def test_excluded_resources_are_reported():
    policy = access(1, table(), [item(["A"])])
    policy["resources"]["table"]["isExcludes"] = True
    assert reasons(translate([], [policy])) == {"excludes"}


# ── Row access policies ──────────────────────────────────────────────────────


def row_filter(policy_id: int, items: list[tuple[list[str], str]], tbl="orders", **extra) -> dict:
    return {
        "id": policy_id, "name": f"rf{policy_id}", "policyType": 2,
        "resources": {k: {"values": v} for k, v in
                      {"catalog": ["default_catalog"], "database": ["sales"],
                       "table": [tbl]}.items()},
        "rowFilterPolicyItems": [
            {"roles": roles, "accesses": [{"type": "select"}],
             "rowFilterInfo": {"filterExpr": expr}}
            for roles, expr in items
        ],
        **extra,
    }


def test_row_filter_becomes_a_role_case_with_first_match_and_else_true():
    plan = translate([], [row_filter(5, [
        (["WEST"], "region = 'west'"),
        (["SALES", "WEST"], "region IN ('west', 'east') AND amount >= 10"),
    ])], column_types=TYPES)
    assert plan.report == []
    assert plan.policies == [
        "CREATE ROW ACCESS POLICY sales.public.rap_orders\n"
        "  ON (region VARCHAR, amount DECIMAL(12,2))\n"
        "  COMMENT = 'Migrated from Ranger policy 5'\n"
        "  AS CASE\n"
        "       WHEN CURRENT_ROLE() IN (west) THEN region = 'west'\n"
        "       WHEN CURRENT_ROLE() IN (sales) THEN region IN ('west', 'east') AND amount >= 10\n"
        "       ELSE TRUE\n"
        "     END;",
        "ALTER TABLE sales.public.orders ADD ROW ACCESS POLICY sales.public.rap_orders "
        "ON (region, amount);",
    ]
    assert any("west again" in note for note in plan.notes)  # folded


def test_nova_scope_filters_read_user_attributes_and_are_reported():
    policy = compile_row_filter_policy(
        role="WEST", catalog="default_catalog", database="sales", table="orders",
        bindings=[("region", "region", ["west"])],
    ).to_api()
    plan = translate([], [{**policy, "id": 9}], column_types=TYPES)
    assert reasons(plan) == {"user_attribute"}
    assert plan.statements == []


@pytest.mark.parametrize(("expr", "reason"), [
    ("upper(region) = 'WEST'", "function_call"),
    ("region IN (SELECT r FROM allowed)", "unsupported_expression"),
    ("current_user() = 'alice'", "unsupported_expression"),
    ('region = "west"', "unsupported_expression"),
    ("o.region = 'west'", "qualified_name"),
    ("region = 'west' /* note */", "comment_in_expression"),
    ("region = 'it\\'s'", "escaped_string"),
    ("`region` = 'west'", "unsupported_expression"),
    ("", "empty_expression"),
])
def test_expressions_outside_the_policy_form_are_refused(expr, reason):
    with pytest.raises(_Refused) as refused:
        check_expression(expr, "item 1")
    assert refused.value.reason == reason


def test_row_filter_needs_types_one_table_and_one_policy():
    assert reasons(translate([], [row_filter(1, [(["A"], "region = 'w'")])])) == {
        "column_type_unknown"
    }
    assert reasons(translate([], [row_filter(1, [(["A"], "region = 'w'")], tbl="*")],
                             column_types=TYPES)) == {"not_one_object"}
    two = translate([], [row_filter(1, [(["A"], "region = 'w'")]),
                         row_filter(2, [(["B"], "region = 'e'")])], column_types=TYPES)
    assert reasons(two) == {"several_policies"} and {e.object_id for e in two.report} == {1, 2}
    assert reasons(translate([], [row_filter(1, [(["A"], "TRUE")])], column_types=TYPES)) == {
        "no_column"
    }


# ── Masking policies ─────────────────────────────────────────────────────────


def mask(policy_id: int, items: list[tuple[list[str], str, str | None]], column="email") -> dict:
    return {
        "id": policy_id, "name": f"m{policy_id}", "policyType": 1,
        "resources": {k: {"values": v} for k, v in
                      {"catalog": ["default_catalog"], "database": ["sales"],
                       "table": ["customers"], "column": [column]}.items()},
        "dataMaskPolicyItems": [
            {"roles": roles, "accesses": [{"type": "select"}],
             "dataMaskInfo": {"dataMaskType": kind, **({"valueExpr": v} if v else {})}}
            for roles, kind, v in items
        ],
    }


def test_nova_managed_mask_round_trips():
    policy = compile_mask_policy(
        role="SUPPORT", catalog="default_catalog", database="sales", table="customers",
        column="email", mask_type="MASK",
    ).to_api()
    plan = translate([], [{**policy, "id": 4}], column_types=TYPES)
    assert plan.report == []
    assert plan.policies[0] == (
        "CREATE MASKING POLICY sales.public.mask_customers_email\n"
        "  ON (val VARCHAR)\n"
        "  COMMENT = 'Migrated from Ranger policy 4'\n"
        "  AS CASE\n"
        "       WHEN CURRENT_ROLE() IN (support) THEN MASK_SHAPE(val)\n"
        "       ELSE val\n"
        "     END;"
    )
    assert plan.policies[1] == (
        "ALTER TABLE sales.public.customers ALTER COLUMN email "
        "SET MASKING POLICY sales.public.mask_customers_email;"
    )


def test_every_exact_mask_type_and_custom_expressions():
    plan = translate([], [mask(1, [
        (["ADMIN"], "MASK_NONE", None),
        (["AUDIT"], "MASK_HASH", None),
        (["GUEST"], "MASK_NULL", None),
        (["OPS"], "CUSTOM", "{col} = 'x'"),
    ]), mask(2, [(["HR"], "MASK_DATE_SHOW_YEAR", None)], column="birth_date")],
        column_types=TYPES)
    assert plan.report == []
    body = "\n".join(plan.policies)
    for branch in ("THEN val\n", "THEN MASK_HASH(val)", "THEN NULL", "THEN val = 'x'",
                   "THEN MASK_YEAR(val)"):
        assert branch in body


@pytest.mark.parametrize(("column", "nova_type", "hashed"), [
    ("email", "VARCHAR", True),
    ("code", "CHAR(4)", True),
    ("score", "INT", False),
    ("amount", "DECIMAL(10,2)", False),
    ("birth_date", "DATE", False),
])
def test_mask_hash_on_a_column_that_is_not_text_is_null(column, nova_type, hashed):
    # StarRocks casts the 128-digit hash back to the column type: a number or
    # a date overflows to NULL. NULL keeps the type; LakeSpace's hash is text.
    plan = translate(
        [], [mask(7, [(["AUDIT"], "MASK_HASH", None), (["OPS"], "MASK_NULL", None)],
                  column=column)],
        column_types={f"sales.customers.{column}": nova_type},
    )
    assert plan.report == []
    body = plan.policies[0]
    assert ("THEN MASK_HASH(val)" in body) is hashed
    assert f"ON (val {nova_type})" in body
    if hashed:
        assert plan.info == []
    else:
        assert "IN (audit) THEN NULL" in body
        assert [(e.item, e.reason) for e in plan.info] == [("item 1", "mask_hash_as_null")]
        assert f"sales.customers.{column} ({nova_type})" in plan.info[0].detail
        assert plan.summary()["info"] == 1


def test_info_entries_are_in_the_report_and_do_not_fail_the_command(tmp_path, monkeypatch):
    async def read():
        return [], [mask(7, [(["AUDIT"], "MASK_HASH", None)], column="score")]

    monkeypatch.setattr(migrate, "_read_ranger", read)
    monkeypatch.setattr(migrate, "_service", lambda: "nova")
    types = tmp_path / "types.json"
    types.write_text(json.dumps({"sales.customers.score": "INT"}))
    assert migrate.main(["--out", str(tmp_path / "out"), "--column-types", str(types)]) == 0
    report = json.loads((tmp_path / "out" / "report.json").read_text())
    assert [e["reason"] for e in report["info"]] == ["mask_hash_as_null"]
    assert report["reported"] == []


@pytest.mark.parametrize(("items", "reason"), [
    ([(["A"], "MASK_SHOW_LAST_4", None)], "unmapped_mask_type"),
    ([(["A"], "CUSTOM", "concat({col}, 'x')")], "function_call"),
    ([(["A"], "CUSTOM", "CASE WHEN other = 1 THEN {col} END")], "unsupported_expression"),
    ([(["A"], "CUSTOM", "other")], "other_column"),
])
def test_inexact_masks_are_reported(items, reason):
    plan = translate([], [mask(1, items)], column_types=TYPES)
    assert reasons(plan) == {reason}
    assert plan.statements == []


# ── Output and command ───────────────────────────────────────────────────────


def test_rendered_script_is_in_apply_order_and_counts_the_report():
    plan = translate(
        [{"name": "ANALYST", "users": [{"name": "alice"}]}],
        [access(1, table(), [item(["ANALYST"])]), access(2, table(), [{**item(), "users": ["x"]}])],
    )
    script = render_sql(plan)
    order = [script.index(marker) for marker in (
        "CREATE ROLE", "GRANT ROLE", "GRANT USAGE ON DATABASE", "GRANT SELECT ON TABLE",
    )]
    assert order == sorted(order)
    assert "Reported, not migrated: 1 objects" in script


def test_command_writes_plan_and_report_and_fails_on_a_non_empty_report(tmp_path, monkeypatch):
    async def read():
        return ([{"name": "ANALYST"}],
                [access(1, table(), [item(["ANALYST"])]),
                 access(2, table(), [item(["ANALYST"])], denyPolicyItems=[item(["X"])])])

    monkeypatch.setattr(migrate, "_read_ranger", read)
    types = tmp_path / "types.json"
    types.write_text(json.dumps(TYPES), encoding="utf-8")
    status = migrate.main(["--out", str(tmp_path / "out"), "--column-types", str(types)])
    assert status == 3
    report = json.loads((tmp_path / "out" / "report.json").read_text(encoding="utf-8"))
    assert report["summary"]["reasons"] == {"deny_item": 1}
    assert report["reported"][0]["id"] == 2
    sql = (tmp_path / "out" / "nova_grants.sql").read_text(encoding="utf-8")
    assert "GRANT SELECT ON TABLE sales.public.orders TO ROLE analyst;" in sql


def test_command_succeeds_when_everything_translates(tmp_path, monkeypatch):
    async def read():
        return [{"name": "ANALYST"}], [access(1, table(), [item(["ANALYST"])])]

    monkeypatch.setattr(migrate, "_read_ranger", read)
    assert migrate.main(["--out", str(tmp_path)]) == 0


# ── Snapshots ────────────────────────────────────────────────────────────────


def _ranger(monkeypatch, roles, policies) -> list[int]:
    reads: list[int] = []

    async def read():
        reads.append(1)
        return roles, policies

    monkeypatch.setattr(migrate, "_read_ranger", read)
    return reads


def test_a_snapshot_records_what_was_read_and_replans_identically(tmp_path, monkeypatch):
    import hashlib
    import stat

    roles = [{"name": "ANALYST", "users": [{"name": "alice"}]}]
    policies = [access(1, table(), [item(["ANALYST"])]),
                access(2, table(), [item(["ANALYST"])], denyPolicyItems=[item(["X"])])]
    reads = _ranger(monkeypatch, roles, policies)
    snapshot = tmp_path / "snap" / "ranger.json"
    assert migrate.main(["--out", str(tmp_path / "live"), "--snapshot", str(snapshot)]) == 3
    assert stat.S_IMODE(snapshot.stat().st_mode) == 0o600  # governance data, owner only
    saved = json.loads(snapshot.read_text(encoding="utf-8"))
    assert (saved["format"], saved["version"]) == ("nova-ranger-snapshot", 1)
    assert (saved["roles"], saved["policies"]) == (roles, policies)
    digest = hashlib.sha256(snapshot.read_bytes()).hexdigest()

    # Offline: the same plan and report from the file, without reading Ranger.
    assert migrate.main(["--out", str(tmp_path / "offline"), "--from-snapshot",
                         str(snapshot)]) == 3
    assert len(reads) == 1
    for name in ("nova_grants.sql",):
        assert (tmp_path / "live" / name).read_text() == (tmp_path / "offline" / name).read_text()
    live = json.loads((tmp_path / "live" / "report.json").read_text())
    offline = json.loads((tmp_path / "offline" / "report.json").read_text())
    assert live["reported"] == offline["reported"] and live["summary"] == offline["summary"]
    assert live["source"]["snapshot_sha256"] == offline["source"]["snapshot_sha256"] == digest
    assert offline["source"]["service"] == saved["service"]
    assert offline["source"]["taken_at"] == saved["taken_at"]


def test_an_existing_snapshot_file_is_replaced_owner_only(tmp_path, monkeypatch):
    import stat

    _ranger(monkeypatch, [{"name": "ANALYST"}], [access(1, table(), [item(["ANALYST"])])])
    snapshot = tmp_path / "ranger.json"
    snapshot.write_text("old", encoding="utf-8")
    snapshot.chmod(0o644)
    assert migrate.main(["--out", str(tmp_path / "out"), "--snapshot", str(snapshot)]) == 0
    assert stat.S_IMODE(snapshot.stat().st_mode) == 0o600
    assert json.loads(snapshot.read_text(encoding="utf-8"))["format"] == "nova-ranger-snapshot"


@pytest.mark.parametrize(
    "content",
    [
        "not json",
        json.dumps([]),
        json.dumps({"format": "other", "version": 1}),
        json.dumps({"format": "nova-ranger-snapshot", "version": 2, "service": "s",
                    "roles": [], "policies": []}),
        json.dumps({"format": "nova-ranger-snapshot", "version": 1, "service": "s",
                    "roles": {}, "policies": []}),
        json.dumps({"format": "nova-ranger-snapshot", "version": 1, "service": "s",
                    "roles": [], "policies": ["p"]}),
        json.dumps({"format": "nova-ranger-snapshot", "version": 1,
                    "roles": [], "policies": []}),
    ],
)
def test_a_file_that_is_not_a_snapshot_is_refused(tmp_path, monkeypatch, content):
    reads = _ranger(monkeypatch, [], [])
    snapshot = tmp_path / "ranger.json"
    snapshot.write_text(content, encoding="utf-8")
    with pytest.raises(SystemExit) as refused:
        migrate.main(["--out", str(tmp_path / "out"), "--from-snapshot", str(snapshot)])
    assert refused.value.code == 2
    assert not reads and not (tmp_path / "out").exists()


def test_snapshot_and_from_snapshot_are_exclusive(tmp_path):
    with pytest.raises(SystemExit):
        migrate.main(["--out", str(tmp_path), "--snapshot", "a", "--from-snapshot", "b"])


# ── Role name case ───────────────────────────────────────────────────────────


def test_role_names_are_folded_to_lowercase_everywhere():
    plan = translate(
        [{"name": "Analyst", "users": [{"name": "alice"}], "roles": [{"name": "Senior"}]}],
        [access(1, table(), [item(["Analyst"])])],
    )
    script = render_sql(plan)
    assert "CREATE ROLE IF NOT EXISTS analyst;" in script
    assert "GRANT ROLE analyst TO ROLE" not in script  # a member role is reported
    assert "GRANT SELECT ON TABLE sales.public.orders TO ROLE analyst;" in script
    assert "Analyst" not in script and "Senior" not in script
    assert "GRANT ROLE analyst TO USER alice;" in script  # user names are kept


@pytest.mark.parametrize(
    ("roles", "policies", "collisions"),
    [
        ([{"name": "Analyst"}, {"name": "ANALYST"}], [], {"analyst": ["ANALYST", "Analyst"]}),
        # A policy item and a role, or a member role, are checked together.
        ([{"name": "ops"}], [access(1, table(), [item(["OPS"])])], {"ops": ["OPS", "ops"]}),
        ([{"name": "a", "roles": [{"name": "B"}]}, {"name": "b"}], [], {"b": ["B", "b"]}),
    ],
)
def test_roles_that_fold_to_one_name_are_refused(roles, policies, collisions):
    from app.integrations.ranger.migration import RoleNameCollision

    with pytest.raises(RoleNameCollision) as refused:
        translate(roles, policies)
    assert refused.value.collisions == collisions
    for names in collisions.values():
        assert all(name in str(refused.value) for name in names)


def test_the_command_fails_loudly_on_folding_roles_and_writes_no_plan(
    tmp_path, monkeypatch, capsys
):
    async def read():
        return [{"name": "Analyst"}, {"name": "ANALYST"}], []

    monkeypatch.setattr(migrate, "_read_ranger", read)
    assert migrate.main(["--out", str(tmp_path / "out")]) == 4
    assert not (tmp_path / "out").exists()
    error = capsys.readouterr().err
    assert "analyst: ANALYST, Analyst" in error and "rename them in Ranger" in error


# ── Object names as the gateway reads them ───────────────────────────────────


def test_plain_object_names_fold_to_lowercase_and_others_stay_quoted():
    # The gateway folds an unquoted name, so NOVA_DEMO is the database
    # nova_demo; a name that needs quotes keeps its case.
    plan = translate(
        [{"name": "ANALYST"}],
        [
            access(1, table("NOVA_DEMO", "Orders"), [item(["ANALYST"])]),
            access(2, table("NOVA_DEMO", "Q3-Sales"), [item(["ANALYST"])]),
        ],
    )
    assert plan.report == []
    assert plan.object_grants == [
        "GRANT SELECT ON TABLE nova_demo.public.orders TO ROLE analyst;",
        'GRANT SELECT ON TABLE nova_demo.public."Q3-Sales" TO ROLE analyst;',
    ]
    assert plan.usage_grants == [
        "GRANT USAGE ON DATABASE nova_demo TO ROLE analyst;",
        "GRANT USAGE ON SCHEMA nova_demo.public TO ROLE analyst;",
    ]


@pytest.mark.parametrize(
    ("policies", "collisions"),
    [
        (
            [access(1, table("Sales"), [item(["a"])]), access(2, table("SALES"), [item(["a"])])],
            {"sales": ["SALES", "Sales"], "sales.orders": ["SALES.orders", "Sales.orders"]},
        ),
        (
            [access(1, table(tbl="Orders"), [item(["a"])]),
             access(2, table(tbl="orders"), [item(["a"])])],
            {"sales.orders": ["sales.Orders", "sales.orders"]},
        ),
    ],
)
def test_object_names_that_fold_to_one_name_are_refused(policies, collisions):
    from app.integrations.ranger.migration import ObjectNameCollision

    with pytest.raises(ObjectNameCollision) as refused:
        translate([{"name": "a"}], policies)
    assert refused.value.collisions == collisions


def test_information_schema_grants_are_noted_not_migrated():
    # LakeSpace shows information_schema by its own rules; a Ranger grant on it
    # has no target, and is not a gap to decide either.
    plan = translate(
        [{"name": "ANALYST"}],
        [
            access(1, table("information_schema", "applicable_roles"), [item(["ANALYST"])]),
            access(2, {"catalog": ["default_catalog"],
                       "database": ["INFORMATION_SCHEMA", "sales"]},
                   [item(["ANALYST"], ["create table"])]),
        ],
    )
    assert plan.report == []
    assert plan.object_grants == [
        "GRANT CREATE TABLE, CREATE MODEL ON SCHEMA sales.public TO ROLE analyst;",
    ]
    assert not any("information_schema" in s.lower() for s in plan.statements)
    assert [n for n in plan.notes if "information_schema" in n] == [
        "p1: grants on information_schema are not migrated; LakeSpace serves information_schema "
        "by its own rules",
        "p2: grants on INFORMATION_SCHEMA are not migrated; LakeSpace serves information_schema "
        "by its own rules",
    ]


def test_the_command_fails_loudly_on_folding_objects_and_writes_no_plan(
    tmp_path, monkeypatch, capsys
):
    async def read():
        return [{"name": "a"}], [
            access(1, table("Sales"), [item(["a"])]), access(2, table("SALES"), [item(["a"])]),
        ]

    monkeypatch.setattr(migrate, "_read_ranger", read)
    assert migrate.main(["--out", str(tmp_path / "out")]) == 4
    assert not (tmp_path / "out").exists()
    assert "sales: SALES, Sales" in capsys.readouterr().err
