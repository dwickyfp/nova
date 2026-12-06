"""Run the two pinned decision engines against the same complete migration inventory."""

from __future__ import annotations

import json
import subprocess
from itertools import product
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from app.integrations.ranger.applied_store import (
    ApplyRefused,
    CatalogObject,
    Readback,
    governance,
)
from app.integrations.ranger.equivalence import classify
from app.integrations.ranger.migration import GrantTarget, MigrationPlan, NamespaceMap, _folded


def tables_for_gate(
    inventory: list[dict[str, Any]],
    catalog: dict[GrantTarget, CatalogObject],
    namespace: NamespaceMap,
) -> dict[str, dict[str, Any]]:
    result = {}
    for table in inventory:
        database, name = table["database"], table["name"]
        target = GrantTarget(
            table["kind"], _folded(database), _folded(namespace.schema), _folded(name)
        )
        obj = catalog.get(target)
        if obj is None or obj.kind not in ("table", "view") or obj.object_id in result:
            raise ApplyRefused(f"Unknown or duplicate inventory target {target.sql()}")
        columns = table["columns"]
        names = {c["name"] for c in columns}
        if (
            not columns
            or len(columns) != len({_folded(n) for n in names})
            or any(
                not isinstance(c[k], str) or not c[k]
                for c in columns
                for k in ("name", "arrow", "starrocks", "lakespace")
            )
        ):
            raise ApplyRefused(f"Incomplete columns for {obj.object_id}")
        result[obj.object_id] = table
    expected = {obj.object_id for obj in catalog.values() if obj.kind in ("table", "view")}
    if not expected or expected != set(result):
        raise ApplyRefused(
            f"Inventory differs from the live relations: {sorted(expected ^ set(result))}"
        )
    return result


def _lines(output: str, expected: set[str]) -> dict[str, dict[str, Any]]:
    rows = {}
    for line in output.splitlines():
        row = json.loads(line)
        key = row["id"]
        if row["corpus"] != "applied" or key in rows or key not in expected:
            raise ApplyRefused("Decision runner returned unexpected cases")
        rows[key] = row
    if rows.keys() != expected:
        raise ApplyRefused("Decision runner omitted cases")
    return rows


def compare_grants(
    plan: MigrationPlan, store: Readback, catalog: dict[GrantTarget, CatalogObject]
) -> list[dict[str, Any]]:
    # D1.7's decision oracle checks SELECT. Also verify every planned DDL/DML privilege.
    persisted = {
        (
            p["scope"],
            p["object_id"],
            p["database_name"],
            p["schema_name"],
            p["object_kind"],
            p["privilege"],
            p["grantee_role"],
        )
        for p in store.privileges
    }
    mismatches = []
    planned = set()
    for grant in [*plan.usage, *plan.grants]:
        target = grant.target
        key: tuple[str, str | None, str | None, str | None, str | None]
        if target.kind == "database":
            key = ("database", None, target.database, None, None)
        elif target.all_in_schema:
            key = ("all", None, target.database, target.schema, target.kind)
        else:
            obj = catalog.get(target)
            key = ("object", obj.object_id if obj else None, None, None, target.kind)
        for privilege in grant.privileges:
            row = (*key, privilege, grant.role.lower())
            planned.add(row)
            if row not in persisted:
                mismatches.append(
                    {
                        "mismatch": "missing_grant",
                        "ranger_policy_id": grant.policy_id,
                        "object_id": key[1],
                        "target": target.sql(),
                        "privilege": privilege,
                        "role": grant.role.lower(),
                    }
                )
    for item in store.privileges:
        row = (item["scope"], item["object_id"], item["database_name"], item["schema_name"],
               item["object_kind"], item["privilege"], item["grantee_role"])
        if row not in planned or item["grant_option"]:
            mismatches.append({"mismatch": "unexpected_grant", "ranger_policy_id": None,
                               **{k: v for k, v in item.items() if k != "store_revision"}})
    return mismatches


def check(
    snapshot: dict[str, Any],
    plan: MigrationPlan,
    store: Readback,
    catalog: dict[GrantTarget, CatalogObject],
    inventory: dict[str, dict[str, Any]],
    engine: Path,
    oracle: Path,
) -> dict[str, Any]:
    role_names = {r["name"].lower(): r["name"] for r in snapshot["roles"]}
    members = {
        (member["name"], r["name"].lower())
        for r in snapshot["roles"]
        for member in r.get("users", [])
    }
    users = {user for user, _ in members} | {m["user"] for m in store.memberships}
    roles = role_names.keys() | {r["role_name"] for r in store.roles}
    cases: dict[str, dict[str, Any]] = {}
    engine_cases = []
    ranger_cases = []
    tables = []
    for obj in sorted(catalog.values(), key=lambda o: o.object_id):
        if obj.object_id not in inventory:
            continue
        table = inventory[obj.object_id]
        parts = [obj.database, obj.schema, obj.name]
        columns = table["columns"]
        tables.append(
            {
                "name": ".".join(parts),
                "parts": parts,
                "columns": [{"name": _folded(c["name"]), "type": c["arrow"]} for c in columns],
            }
        )
        for user, role in product(sorted(users), sorted(roles)):
            key = str(len(cases))
            cases[key] = {
                "table": table["name"],
                "user": user,
                "role": role,
                "object_id": obj.object_id,
                "text_columns": {c["name"] for c in columns if c["arrow"] in ("Utf8", "LargeUtf8")},
            }
            common = {"id": key, "user": user}
            engine_cases.append({**common, "role": role, "table": ".".join(parts), "parts": parts})
            ranger_cases.append(
                {
                    **common,
                    "role": role_names.get(role, role),
                    "catalog": "default_catalog",
                    "database": table["database"],
                    "table": table["name"],
                    "columns": [{"name": c["name"], "type": c["starrocks"]} for c in columns],
                }
            )
    if not cases:
        raise ApplyRefused("No policy decisions to compare")
    left_input = {
        "name": "applied",
        "service": snapshot["service"],
        "roles": snapshot["roles"],
        "policies": snapshot["policies"],
        "cases": ranger_cases,
    }
    right_input = {
        "name": "applied",
        "script": governance(store, catalog, plan.policies),
        "tables": tables,
        "cases": engine_cases,
    }
    # Keep expressions and membership in the operator's private temporary directory.
    with TemporaryDirectory() as scratch:
        path = Path(scratch)
        left_file, right_file = path / "source.json", path / "target.json"
        left_file.write_text(json.dumps({"corpora": [left_input]}))
        right_file.write_text(json.dumps({"corpora": [right_input]}))
        output = path / "decisions.jsonl"
        subprocess.run([oracle, left_file, output], check=True, capture_output=True, timeout=900)
        target_run = subprocess.run(
            [engine, right_file], check=True, capture_output=True, timeout=900, text=True
        )
        left = _lines(output.read_text(), set(cases))
        right = _lines(target_run.stdout, set(cases))

    policies = {p["id"]: p.get("name") for p in snapshot["policies"]}
    mismatches = compare_grants(plan, store, catalog)
    for key, case in cases.items():
        decision = left[key]
        actual = right[key]
        # Ranger retains the source column spelling. The translator folds plain names.
        reverse = {_folded(c["name"]): c["name"] for c in inventory[case["object_id"]]["columns"]}
        actual["masks"] = {reverse[k]: v for k, v in actual.get("masks", {}).items()}
        ids = decision["policy_ids"]
        if set(decision["columns"]) != set(reverse.values()):
            raise ApplyRefused("Ranger returned an incomplete column decision")
        held = (case["user"], case["role"]) in members
        for name, detail in classify(case, decision, actual, held):
            policy_id = None
            if name.startswith("mask:") or name.startswith("column_access:"):
                column = detail["column"][len(case["table"]) + 1 :]
                group = "masks" if name.startswith("mask:") else "columns"
                policy_id = ids[group].get(column)
            elif name == "row_filter" or name.startswith("table_access:"):
                policy_id = ids["row_filter" if name == "row_filter" else "table"]
            mismatches.append(
                {
                    "object_id": case["object_id"],
                    "user": case["user"],
                    "role": case["role"],
                    "mismatch": name,
                    "ranger_policy_id": policy_id,
                    "ranger_table_policy_id": ids["table"],
                    "policy": policies.get(policy_id),
                    **detail,
                }
            )
    return {
        "cases": len(cases),
        "mismatches": mismatches,
        "status": "MISMATCH" if mismatches else "VERIFIED",
    }
