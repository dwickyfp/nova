"""ADR-003 D1.7: the LakeSpace policy engine decides as Ranger does.

Both engines answer the same questions on the same governance, without
StarRocks and without a Ranger server:

* Ranger: its own policy engine (``ranger-plugins-common``, the version the
  pinned StarRocks FE bundles) in a JVM, loaded with the corpus snapshot and
  the pinned StarRocks service definition, asked as the patched FE asks in
  ``active_role`` mode (``engine/fixtures/ranger-oracle.sh``).
* LakeSpace: the migration tool plans the snapshot into a governance script, and
  ``nova-policy`` decides under it (the ``policy_decisions`` example).

Corpora: one written by hand and ``LAKESPACE_POLICY_EQUIVALENCE_SEEDS`` (default
25) generated from seeds. Every user asks under every role about every
table. The report is written to ``LAKESPACE_EQUIVALENCE_REPORT`` when set. The
test fails on any mismatch class; see ``app.integrations.ranger.equivalence`` for what is compared.

CI (the gateway job) names both programs and never skips:
``LAKESPACE_POLICY_DECISIONS_BIN`` and ``LAKESPACE_RANGER_ORACLE``.
"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from typing import Any

import pytest

from app.integrations.ranger import migrate
from app.integrations.ranger.equivalence import compare
from tests.policy_equivalence.corpus import CATALOG, Corpus, corpora

pytestmark = pytest.mark.policy_equivalence

ROOT = Path(__file__).resolve().parents[3]


def _program(variable: str, *candidates: Path) -> Path:
    configured = os.environ.get(variable)
    if configured:
        path = Path(configured)
        if not (path.is_file() and os.access(path, os.X_OK)):
            pytest.fail(f"{variable} is not an executable: {path}")
        return path
    for candidate in candidates:
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return candidate
    pytest.skip(f"{candidates[0].name} is not available ({variable})")


def _plan(corpus: Corpus, directory: Path) -> str:
    """The governance script the migration tool writes for the corpus."""
    snapshot = directory / "snapshot.json"
    snapshot.write_text(json.dumps(corpus.snapshot()), encoding="utf-8")
    types = directory / "column-types.json"
    types.write_text(json.dumps(corpus.column_types()), encoding="utf-8")
    out = directory / "plan"
    status = migrate.main(["--out", str(out), "--from-snapshot", str(snapshot),
                           "--column-types", str(types)])
    report = json.loads((out / "report.json").read_text(encoding="utf-8"))
    # Every other corpus form is one the migration translates; a member role
    # is reported, one entry per nesting, and not granted.
    reported = sorted((e["name"], e["item"], e["reason"]) for e in report["reported"])
    nested = sorted((parent, f"member role {child}", "member_role")
                    for child, parents in corpus.inherits.items() for parent in parents)
    assert reported == nested, f"{corpus.name}: the migration reported {report}"
    assert status == (3 if nested else 0)
    return (out / "nova_grants.sql").read_text(encoding="utf-8")


def _run(command: list[str], output: Path | None = None) -> list[dict[str, Any]]:
    done = subprocess.run(command, capture_output=True, text=True, timeout=900, check=False)
    assert done.returncode == 0, f"{command[0]} failed: {done.stderr[-4000:]}"
    text = output.read_text(encoding="utf-8") if output else done.stdout
    return [json.loads(line) for line in text.splitlines() if line.strip()]


def test_nova_policy_decides_as_ranger(tmp_path: Path) -> None:
    decisions = _program(
        "LAKESPACE_POLICY_DECISIONS_BIN", ROOT / "engine/target/debug/examples/policy_decisions"
    )
    oracle = _program("LAKESPACE_RANGER_ORACLE", ROOT / "engine/fixtures/ranger-oracle.sh")
    if not os.environ.get("LAKESPACE_RANGER_ORACLE") and not (ROOT / "engine/.tools/m2").is_dir():
        pytest.skip("the Ranger jars are not downloaded (engine/fixtures/ranger-oracle.sh)")
    seeds = int(os.environ.get("LAKESPACE_POLICY_EQUIVALENCE_SEEDS", "25"))

    nova_input: list[dict[str, Any]] = []
    ranger_input: list[dict[str, Any]] = []
    cases: list[dict[str, Any]] = []
    activation: dict[str, bool] = {}
    for corpus in corpora(seeds):
        directory = tmp_path / corpus.name
        directory.mkdir()
        snapshot = corpus.snapshot()
        own = corpus.cases()
        nova_input.append({
            "name": corpus.name,
            "script": _plan(corpus, directory),
            "tables": [
                {"name": corpus.nova_table(table),
                 "columns": [{"name": c, "type": kind.arrow} for c, kind in columns]}
                for table, columns in corpus.tables.items()
            ],
            "cases": [{**case, "table": corpus.nova_table(case["table"])} for case in own],
        })
        ranger_input.append({
            "name": corpus.name,
            "service": snapshot["service"],
            "roles": snapshot["roles"],
            "policies": snapshot["policies"],
            "cases": [
                {**case, "catalog": CATALOG, "database": corpus.database,
                 "columns": [{"name": c, "type": kind.starrocks}
                             for c, kind in corpus.tables[case["table"]]]}
                for case in own
            ],
        })
        for case in own:
            key = f"{corpus.name}:{case['id']}"
            # Inheritance is involved when the role inherits, or the user
            # holds the role only through another role.
            inherited = bool(corpus.inherits.get(case["role"])) or any(
                case["role"] in corpus.inherited(held)
                for held, users in corpus.members.items() if case["user"] in users
            )
            text_columns = {c for c, kind in corpus.tables[case["table"]] if kind.family == "text"}
            cases.append({**case, "key": key, "inherits": inherited,
                          "text_columns": text_columns})
            # StarRocks' SET ROLE: a role granted to the user directly.
            activation[key] = case["user"] in corpus.members[case["role"]]

    nova_file, ranger_file = tmp_path / "nova-input.json", tmp_path / "ranger-input.json"
    nova_file.write_text(json.dumps({"corpora": nova_input}), encoding="utf-8")
    ranger_file.write_text(json.dumps({"corpora": ranger_input}), encoding="utf-8")
    ranger_output = tmp_path / "ranger-decisions.jsonl"
    nova = {f"{d['corpus']}:{d['id']}": d for d in _run([str(decisions), str(nova_file)])}
    ranger = {f"{d['corpus']}:{d['id']}": d
              for d in _run([str(oracle), str(ranger_file), str(ranger_output)], ranger_output)}
    assert set(nova) == set(ranger) == set(activation), "both engines answer every case"

    report = {"corpora": len(nova_input), **compare(cases, ranger, nova, activation)}
    destination = os.environ.get("LAKESPACE_EQUIVALENCE_REPORT")
    if destination:
        Path(destination).write_text(json.dumps(report, indent=2, sort_keys=True) + "\n",
                                     encoding="utf-8")
    assert report["counts"]["table_allowed"] > 0 and report["counts"]["masked_columns"] > 0
    assert not report["mismatch_classes"], json.dumps(report["mismatch_classes"], indent=2)
