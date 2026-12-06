"""Policy equivalence of a Ranger snapshot before it is applied (ADR-003 D1.7, W5 R4).

What: one command that writes ``policy-equivalence.json`` for a reviewed Ranger
snapshot (``migrate --snapshot``) and the table migration's column inventory
(the same inventory ``apply`` takes), with no StarRocks, no Ranger server and
no metadata database:

    uv run python -m app.integrations.ranger.snapshot_equivalence \\
        --snapshot snapshot.json --tables tables.json --report policy-equivalence.json

Why: R4's gate is that the production snapshot's equivalence report has no
mismatch class. The CI check (``tests/policy_equivalence``) proves the same
comparison on generated corpora; this runs it on the real snapshot.

How: the migration plans the snapshot into a governance script, exactly as
``migrate --from-snapshot`` writes it. The ``lakespace-policy`` example
``policy_decisions`` decides under that script; Ranger's own policy engine
(``engine/fixtures/ranger-oracle.sh``) decides under the snapshot. Both are
asked, for every user in the snapshot:

* under each role the user holds directly, about every inventory table: may the
  user activate the role, read the table and each column, which row filter
  applies and how each column is masked;
* under each role the user does not hold, once: activation must be refused.
  Without activation nothing else is compared, so one table is enough.

``app.integrations.ranger.equivalence.compare`` classifies the differences. The
report holds the snapshot's and the inventory's SHA-256, the migration's summary
and reported entries, the decision counts and each mismatch class with a case
count and one example. Examples quote filter and mask expressions, so the report
is written with mode 0600, like the snapshot.

Exit status: 0 no mismatch class; 1 mismatch classes; 2 refused input (snapshot,
inventory or a program); 4 role or object names that fold together (rename them
in Ranger first, as for ``migrate``).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from app.integrations.ranger.equivalence import compare
from app.integrations.ranger.migrate import SnapshotError, read_snapshot
from app.integrations.ranger.migration import (
    NamespaceMap,
    ObjectNameCollision,
    RoleNameCollision,
    _folded,
    render_sql,
    translate,
)

ROOT = Path(__file__).resolve().parents[4]
DECISIONS = ROOT / "engine/target/debug/examples/policy_decisions"
ORACLE = ROOT / "engine/fixtures/ranger-oracle.sh"
#: The catalog the patched FE names in every Ranger request.
CATALOG = "default_catalog"
#: Both runners load one corpus at a time; a corpus holds at most this many cases.
BATCH = 50_000
TEXT_TYPES = ("Utf8", "LargeUtf8", "Utf8View")
REPORT_FORMAT = "lakespace-policy-equivalence"


class Refused(Exception):
    """Input this command cannot compare; exit status 2."""


@dataclass(frozen=True)
class Table:
    """One inventory table: its source name and columns, and its LakeSpace parts."""

    database: str
    name: str
    columns: tuple[dict[str, str], ...]
    parts: tuple[str, str, str]

    @property
    def lakespace(self) -> str:
        return ".".join(self.parts)


def read_inventory(path: Path, schema: str) -> tuple[list[Table], str]:
    """The table migration's column inventory, and its SHA-256; refuses anything else."""
    body = path.read_bytes()
    try:
        rows = json.loads(body)
    except ValueError as error:
        raise Refused(f"{path} is not JSON") from error
    tables, _ = read_inventory_rows(rows, schema)
    return tables, hashlib.sha256(body).hexdigest()


def read_inventory_rows(rows: Any, schema: str = "public") -> tuple[list[Table], None]:
    """The inventory's tables; refuses an entry that cannot be compared."""
    if not isinstance(rows, list) or not rows:
        raise Refused("The table inventory must be a nonempty list")
    tables: list[Table] = []
    seen: set[tuple[str, str, str]] = set()
    for row in rows:
        if not isinstance(row, dict) or not all(
            isinstance(row.get(k), str) and row[k] for k in ("database", "name", "kind")
        ):
            raise Refused("Each inventory entry names its database, name and kind")
        if row["kind"] not in ("table", "view"):
            raise Refused(f"{row['database']}.{row['name']}: kind must be table or view")
        columns = row.get("columns")
        if (
            not isinstance(columns, list)
            or not columns
            or not all(
                isinstance(c, dict)
                and all(isinstance(c.get(k), str) and c[k]
                        for k in ("name", "starrocks", "lakespace", "arrow"))
                for c in columns
            )
        ):
            raise Refused(f"{row['database']}.{row['name']}: incomplete columns")
        if len({_folded(c["name"]) for c in columns}) != len(columns):
            raise Refused(f"{row['database']}.{row['name']}: column names fold together")
        parts = (_folded(row["database"]), _folded(schema), _folded(row["name"]))
        if parts in seen:
            raise Refused(f"{'.'.join(parts)} is in the inventory twice")
        seen.add(parts)
        tables.append(Table(row["database"], row["name"], tuple(columns), parts))
    return tables, None


def _program(path: Path, name: str) -> Path:
    if not (path.is_file() and os.access(path, os.X_OK)):
        raise Refused(f"{name} is not an executable: {path}")
    return path


def memberships(snapshot: dict[str, Any]) -> tuple[dict[str, str], set[tuple[str, str]],
                                                   dict[str, set[str]]]:
    """Roles by their LakeSpace name (to the Ranger spelling), the (user, role)
    pairs held directly, and each role's parents (it inherits them)."""
    roles = {_folded(r["name"]): r["name"] for r in snapshot["roles"]}
    held = {
        (member["name"], _folded(r["name"]))
        for r in snapshot["roles"]
        for member in r.get("users") or ()
    }
    parents: dict[str, set[str]] = {}
    for r in snapshot["roles"]:
        for child in r.get("roles") or ():
            parents.setdefault(_folded(child["name"]), set()).add(_folded(r["name"]))
    return roles, held, parents


def _ancestors(role: str, parents: dict[str, set[str]]) -> set[str]:
    found: set[str] = set()
    pending = list(parents.get(role, ()))
    while pending:
        parent = pending.pop()
        if parent not in found:
            found.add(parent)
            pending.extend(parents.get(parent, ()))
    return found


def cases(snapshot: dict[str, Any], tables: list[Table]) -> list[dict[str, Any]]:
    """Every user under every role: held roles about every table, the others once."""
    roles, held, parents = memberships(snapshot)
    users = sorted({user for user, _ in held})
    found: list[dict[str, Any]] = []
    for user in users:
        mine = {role for u, role in held if u == user}
        for role in sorted(roles):
            # Inheritance is involved when the role inherits, or the user holds
            # it only through another role.
            inherits = bool(parents.get(role)) or any(role in _ancestors(r, parents) for r in mine)
            for table in tables if (user, role) in held else tables[:1]:
                found.append({
                    "key": str(len(found)),
                    "user": user,
                    "role": role,
                    "ranger_role": roles[role],
                    "table": table,
                    "inherits": inherits,
                    "text_columns": {c["name"] for c in table.columns if c["arrow"] in TEXT_TYPES},
                    "activate": (user, role) in held,
                })
    return found


def _batches(items: list[dict[str, Any]], size: int) -> Iterable[tuple[int, list[dict[str, Any]]]]:
    for start in range(0, len(items), size):
        yield start // size, items[start : start + size]


def _decisions(output: str, corpus_names: set[str]) -> dict[str, dict[str, Any]]:
    rows: dict[str, dict[str, Any]] = {}
    for line in output.splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        if row.get("corpus") not in corpus_names or row.get("id") in rows:
            raise Refused("A decision runner answered a case it was not asked")
        rows[row["id"]] = row
    return rows


def decide(snapshot: dict[str, Any], script: str, tables: list[Table],
           asked: list[dict[str, Any]], decisions: Path, oracle: Path,
           batch: int = BATCH) -> tuple[dict[str, dict], dict[str, dict]]:
    """Ranger's and LakeSpace's answers to `asked`, by case key."""
    engine_input: list[dict[str, Any]] = []
    ranger_input: list[dict[str, Any]] = []
    by_name = {t.lakespace: t for t in tables}
    for number, chunk in _batches(asked, batch):
        name = f"snapshot-{number}"
        used = {c["table"].lakespace for c in chunk}
        engine_input.append({
            "name": name,
            "script": script,
            "tables": [
                {"name": t, "parts": list(by_name[t].parts),
                 "columns": [{"name": _folded(c["name"]), "type": c["arrow"]}
                             for c in by_name[t].columns]}
                for t in sorted(used)
            ],
            "cases": [{"id": c["key"], "user": c["user"], "role": c["role"],
                       "table": c["table"].lakespace, "parts": list(c["table"].parts)}
                      for c in chunk],
        })
        ranger_input.append({
            "name": name,
            "service": snapshot["service"],
            "roles": snapshot["roles"],
            "policies": snapshot["policies"],
            "cases": [{"id": c["key"], "user": c["user"], "role": c["ranger_role"],
                       "catalog": CATALOG, "database": c["table"].database,
                       "table": c["table"].name,
                       "columns": [{"name": col["name"], "type": col["starrocks"]}
                                   for col in c["table"].columns]}
                      for c in chunk],
        })
    names = {str(corpus["name"]) for corpus in engine_input}
    # Policy expressions and memberships stay in a private temporary directory.
    with tempfile.TemporaryDirectory() as scratch:
        path = Path(scratch)
        engine_file, ranger_file = path / "lakespace.json", path / "ranger.json"
        engine_file.write_text(json.dumps({"corpora": engine_input}), encoding="utf-8")
        ranger_file.write_text(json.dumps({"corpora": ranger_input}), encoding="utf-8")
        ranger_output = path / "ranger.jsonl"
        done = subprocess.run([str(oracle), str(ranger_file), str(ranger_output)],
                              capture_output=True, text=True, check=False)
        if done.returncode != 0:
            raise Refused(f"The Ranger oracle failed: {done.stderr[-2000:]}")
        done = subprocess.run([str(decisions), str(engine_file)], capture_output=True,
                              text=True, check=False)
        if done.returncode != 0:
            raise Refused(f"The LakeSpace policy decisions failed: {done.stderr[-2000:]}")
        ranger = _decisions(ranger_output.read_text(encoding="utf-8"), names)
        lakespace = _decisions(done.stdout, names)
    expected = {c["key"] for c in asked}
    if set(ranger) != expected or set(lakespace) != expected:
        raise Refused("A decision runner left cases unanswered")
    return ranger, lakespace


def compare_snapshot(asked: list[dict[str, Any]], ranger: dict[str, dict],
                     lakespace: dict[str, dict]) -> dict[str, Any]:
    """`compare` over the snapshot's cases; mask columns read in Ranger's spelling."""
    compared = []
    for case in asked:
        answer = lakespace[case["key"]]
        # Ranger keeps the source spelling of a column; the plan folds plain names.
        source = {_folded(c["name"]): c["name"] for c in case["table"].columns}
        answer["masks"] = {source.get(k, k): v for k, v in (answer.get("masks") or {}).items()}
        compared.append({**case, "table": case["table"].lakespace})
    return compare(compared, ranger, lakespace, {c["key"]: c["activate"] for c in asked})


def write_report(path: Path, report: dict[str, Any]) -> None:
    """Atomically, mode 0600: the report quotes policy expressions."""
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, name = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as out:
            json.dump(report, out, indent=2, sort_keys=True)
            out.write("\n")
            out.flush()
            os.fsync(out.fileno())
        os.chmod(name, 0o600)
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def run(args: argparse.Namespace) -> int:
    snapshot, snapshot_digest = read_snapshot(args.snapshot)
    tables, inventory_digest = read_inventory(args.tables, args.schema)
    decisions = _program(args.decisions, "policy_decisions")
    oracle = _program(args.oracle, "the Ranger oracle")
    types = {
        f"{t.database}.{t.name}.{c['name']}": c["lakespace"] for t in tables for c in t.columns
    }
    plan = translate(snapshot["roles"], snapshot["policies"],
                     namespace=NamespaceMap(schema=args.schema), column_types=types)
    asked = cases(snapshot, tables)
    if not asked:
        raise Refused("The snapshot grants no role to any user: nothing to compare")
    ranger, lakespace = decide(snapshot, render_sql(plan), tables, asked, decisions, oracle,
                               args.batch)
    result = compare_snapshot(asked, ranger, lakespace)
    report = {
        "format": REPORT_FORMAT,
        "version": 1,
        "generated_at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": {
            "snapshot_sha256": snapshot_digest,
            "inventory_sha256": inventory_digest,
            "service": snapshot["service"],
            "taken_at": snapshot.get("taken_at"),
            "schema": args.schema,
        },
        "migration": {
            "summary": plan.summary(),
            "reported": [entry.as_dict() for entry in plan.report],
        },
        "users": len({c["user"] for c in asked}),
        "roles": len({c["role"] for c in asked}),
        "tables": len(tables),
        **result,
        "status": "MISMATCH" if result["mismatch_classes"] else "EQUIVALENT",
    }
    write_report(args.report, report)
    print(json.dumps({"status": report["status"], **result["counts"],
                      "mismatch_classes": len(result["mismatch_classes"])}, sort_keys=True))
    return 1 if result["mismatch_classes"] else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--snapshot", required=True, type=Path,
                        help="the reviewed snapshot `migrate --snapshot` wrote")
    parser.add_argument("--tables", required=True, type=Path,
                        help="the table migration's column inventory (as for `apply`)")
    parser.add_argument("--report", required=True, type=Path,
                        help="where to write policy-equivalence.json")
    parser.add_argument("--schema", default="public",
                        help="LakeSpace schema for migrated tables (as for `migrate`)")
    parser.add_argument("--decisions", type=Path, default=DECISIONS,
                        help="the lakespace-policy `policy_decisions` example")
    parser.add_argument("--oracle", type=Path, default=ORACLE, help="the pinned Ranger oracle")
    parser.add_argument("--batch", type=int, default=BATCH, help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    try:
        return run(args)
    except (RoleNameCollision, ObjectNameCollision) as collision:
        print(f"error: {collision}", file=sys.stderr)
        return 4
    except (OSError, SnapshotError, Refused) as error:
        print(f"error: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
