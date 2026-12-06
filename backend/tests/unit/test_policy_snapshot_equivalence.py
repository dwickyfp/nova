"""W5 R4: policy equivalence of a Ranger snapshot before it is applied.

The command plans the snapshot, asks both decision runners and writes the
report. Here the runners are small programs that answer as told, so the tests
check what is asked, how answers are matched and what the report and exit
status say; the real runners are compared in tests/policy_equivalence.
"""

from __future__ import annotations

import json
import stat
import sys
from pathlib import Path

import pytest

from app.integrations.ranger import snapshot_equivalence as cmd

SERVICE = "nova_starrocks"


def _snapshot() -> dict:
    policy = {
        "id": 1, "name": "sales/access/orders", "service": SERVICE, "isEnabled": True,
        "isAuditEnabled": False, "policyType": 0,
        "resources": {"catalog": {"values": ["default_catalog"]},
                      "database": {"values": ["sales"]}, "table": {"values": ["orders"]},
                      "column": {"values": ["*"]}},
        "policyItems": [{"roles": ["Analyst"], "accesses": [{"type": "select",
                                                              "isAllowed": True}]}],
    }
    return {
        "format": "nova-ranger-snapshot", "version": 1, "service": SERVICE,
        "taken_at": "2026-12-06T00:00:00Z",
        "roles": [
            {"name": "Analyst", "users": [{"name": "ana", "isAdmin": False}], "groups": [],
             "roles": [{"name": "viewer", "isAdmin": False}]},
            {"name": "viewer", "users": [{"name": "vic", "isAdmin": False}], "groups": [],
             "roles": []},
        ],
        "policies": [policy],
    }


def _inventory() -> list[dict]:
    columns = [
        {"name": "id", "starrocks": "INT", "lakespace": "INT", "arrow": "Int32"},
        {"name": "Region", "starrocks": "VARCHAR(32)", "lakespace": "VARCHAR", "arrow": "Utf8"},
    ]
    return [
        {"database": "sales", "name": "orders", "kind": "table", "columns": columns},
        {"database": "sales", "name": "returns", "kind": "view", "columns": columns[:1]},
    ]


def _program(path: Path, body: str) -> Path:
    path.write_text(f"#!{sys.executable}\nimport json, sys\n{body}", encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR)
    return path


#: Ranger: `ana` reads orders with Region masked to NULL under Analyst.
RANGER = """
corpora = json.load(open(sys.argv[1]))["corpora"]
with open(sys.argv[2], "w") as out:
    for corpus in corpora:
        for c in corpus["cases"]:
            readable = c["role"] == "Analyst" and c["table"] == "orders"
            masks = {"Region": {"type": "MASK_NULL"}} if readable else {}
            out.write(json.dumps({
                "corpus": corpus["name"], "id": c["id"], "table": readable,
                "columns": {col["name"]: readable for col in c["columns"]},
                "row_filter": None, "masks": masks,
                "policy_ids": {"table": 1 if readable else None, "row_filter": None,
                               "columns": {}, "masks": {}},
            }) + "\\n")
"""

#: LakeSpace: the same, with folded names; `MASKLESS` drops the mask.
LAKESPACE = """
MASKLESS = {maskless}
corpora = json.load(open(sys.argv[1]))["corpora"]
held = {{("ana", "analyst"), ("vic", "viewer")}}
for corpus in corpora:
    assert "GRANT" in corpus["script"]
    for c in corpus["cases"]:
        readable = c["role"] == "analyst" and c["parts"][2] == "orders"
        line = {{"corpus": corpus["name"], "id": c["id"],
                "activate": (c["user"], c["role"]) in held, "table": readable}}
        if readable:
            line["row_filter"] = None
            line["masks"] = {{}} if MASKLESS else {{"region": "NULL"}}
        print(json.dumps(line))
"""


@pytest.fixture
def files(tmp_path: Path) -> dict[str, Path]:
    snapshot = tmp_path / "snapshot.json"
    snapshot.write_text(json.dumps(_snapshot()), encoding="utf-8")
    tables = tmp_path / "tables.json"
    tables.write_text(json.dumps(_inventory()), encoding="utf-8")
    return {"snapshot": snapshot, "tables": tables, "report": tmp_path / "out" / "report.json",
            "oracle": _program(tmp_path / "oracle", RANGER)}


def _main(files: dict[str, Path], decisions: Path, *extra: str) -> int:
    return cmd.main([
        "--snapshot", str(files["snapshot"]), "--tables", str(files["tables"]),
        "--report", str(files["report"]), "--oracle", str(files["oracle"]),
        "--decisions", str(decisions), *extra,
    ])


def test_held_roles_ask_about_every_table_and_the_others_once() -> None:
    tables, _ = cmd.read_inventory_rows(_inventory())
    asked = cmd.cases(_snapshot(), tables)
    pairs = [(c["user"], c["role"], c["table"].name, c["activate"]) for c in asked]
    assert pairs == [
        ("ana", "analyst", "orders", True),
        ("ana", "analyst", "returns", True),
        ("ana", "viewer", "orders", False),
        ("vic", "analyst", "orders", False),
        ("vic", "viewer", "orders", True),
        ("vic", "viewer", "returns", True),
    ]
    # Ranger is asked with its own spelling of the role.
    assert {c["ranger_role"] for c in asked} == {"Analyst", "viewer"}
    # viewer is a member role of Analyst, so viewer inherits Analyst: every
    # viewer case and vic's analyst case involve inheritance; ana's do not.
    assert all(c["inherits"] for c in asked if c["role"] == "viewer")
    assert [c["inherits"] for c in asked if c["role"] == "analyst"] == [False, False, True]
    assert asked[0]["text_columns"] == {"Region"}
    assert asked[0]["table"].parts == ("sales", "public", "orders")


def test_an_equivalent_snapshot_writes_a_private_report_and_exits_zero(files, tmp_path) -> None:
    decisions = _program(tmp_path / "decisions", LAKESPACE.format(maskless=False))
    assert _main(files, decisions, "--batch", "2") == 0
    report = json.loads(files["report"].read_text(encoding="utf-8"))
    assert report["status"] == "EQUIVALENT"
    assert report["mismatch_classes"] == {}
    assert report["counts"] == {"cases": 6, "activated": 4, "table_allowed": 1,
                                "masked_columns": 1, "row_filtered": 0}
    assert (report["users"], report["roles"], report["tables"]) == (2, 2, 2)
    source = report["source"]
    assert source["snapshot_sha256"] == cmd.hashlib.sha256(
        files["snapshot"].read_bytes()).hexdigest()
    assert source["inventory_sha256"] == cmd.hashlib.sha256(
        files["tables"].read_bytes()).hexdigest()
    # The member role is reported by the migration, as the plan has it.
    assert [e["reason"] for e in report["migration"]["reported"]] == ["member_role"]
    assert stat.S_IMODE(files["report"].stat().st_mode) == 0o600


def test_a_mismatch_is_a_class_with_an_example_and_exits_one(files, tmp_path) -> None:
    decisions = _program(tmp_path / "decisions", LAKESPACE.format(maskless=True))
    assert _main(files, decisions) == 1
    report = json.loads(files["report"].read_text(encoding="utf-8"))
    assert report["status"] == "MISMATCH"
    assert list(report["mismatch_classes"]) == ["mask:null->none"]
    example = report["mismatch_classes"]["mask:null->none"]
    assert example["cases"] == 1
    assert example["example"]["column"] == "sales.public.orders.Region"


def test_refused_input_exits_two_without_a_report(files, tmp_path, capsys) -> None:
    decisions = _program(tmp_path / "decisions", LAKESPACE.format(maskless=False))
    assert _main(files, tmp_path / "missing") == 2
    assert "policy_decisions is not an executable" in capsys.readouterr().err
    files["tables"].write_text("[]", encoding="utf-8")
    assert _main(files, decisions) == 2
    files["snapshot"].write_text(json.dumps({"format": "other"}), encoding="utf-8")
    assert _main(files, decisions) == 2
    assert not files["report"].exists()


def test_a_runner_that_fails_or_skips_cases_is_refused(files, tmp_path, capsys) -> None:
    failing = _program(tmp_path / "failing", "sys.exit(3)\n")
    assert _main(files, failing) == 2
    assert "decisions failed" in capsys.readouterr().err
    silent = _program(tmp_path / "silent", "pass\n")
    assert _main(files, silent) == 2
    assert "unanswered" in capsys.readouterr().err


@pytest.mark.parametrize(
    ("rows", "message"),
    [
        ({}, "nonempty list"),
        ([{"database": "s", "name": "t", "kind": "table", "columns": []}], "incomplete columns"),
        ([{"database": "s", "name": "t", "kind": "stream",
           "columns": [{"name": "a", "starrocks": "INT", "lakespace": "INT",
                        "arrow": "Int32"}]}], "table or view"),
        ([{"database": "s", "name": "t", "kind": "table",
           "columns": [{"name": n, "starrocks": "INT", "lakespace": "INT", "arrow": "Int32"}
                       for n in ("A", "a")]}], "fold together"),
        ([{"database": "s", "name": n, "kind": "table",
           "columns": [{"name": "a", "starrocks": "INT", "lakespace": "INT",
                        "arrow": "Int32"}]} for n in ("T", "t")], "twice"),
    ],
)
def test_an_inventory_that_cannot_be_compared_is_refused(rows, message) -> None:
    with pytest.raises(cmd.Refused, match=message):
        cmd.read_inventory_rows(rows)
