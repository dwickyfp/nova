"""ADR-003 D1.7: the Nova policy engine against Ranger on the governed corpus.

The run builds a corpus in StarRocks and Ranger for this test only: roles,
users, three tables, access grants (one schema-wide), two row filters and a
mask of each Ranger type the migration translates. Then it

1. reads Ranger with the migration tool and writes a snapshot (#372),
2. keeps the corpus's roles and policies and plans from that snapshot, with
   role names folded to lowercase (D1.6, #311),
3. exports the tables to Parquet as root,
4. runs a generated matrix of (user, role, table, column, statement) on both
   sides: StarRocks as the user with the role set and Ranger deciding, and
   the ``policy_eval`` example of ``nova-policy`` on the plan and the Parquet
   copies,
5. compares the outcome of each case (refused role, refused statement, error
   or rows) and the rows themselves, and groups every difference into a
   mismatch class.

The report goes to ``NOVA_EQUIVALENCE_REPORT`` (CI keeps it as an artifact)
or the test's temporary directory. The test fails while any mismatch class
exists outside ``ALLOWED``, the differences kept on purpose with their
reason; the failure lists them.

CI builds the runner and names it in ``NOVA_POLICY_EVAL_BIN``; locally a
missing runner skips the test, as the gateway E2E does.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import json
import os
import secrets
import subprocess
from collections import defaultdict
from contextlib import suppress
from dataclasses import dataclass
from decimal import Decimal
from pathlib import Path
from typing import Any
from uuid import uuid4

import asyncmy
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from app.core.config import settings
from app.integrations.ranger import migrate
from app.integrations.ranger.client import RangerClient
from app.integrations.ranger.schemas import RangerPolicy, RangerRole, RangerRoleMember
from tests.conftest import engine_host_ports, require_stack, root_password

pytestmark = pytest.mark.engine

ROOT = Path(__file__).resolve().parents[3]

#: StarRocks column definitions and the Arrow type of the Parquet copy.
TABLES: dict[str, list[tuple[str, str, pa.DataType]]] = {
    "orders": [
        ("id", "INT", pa.int32()),
        ("region", "VARCHAR(16)", pa.string()),
        ("amount", "DECIMAL(10,2)", pa.decimal128(10, 2)),
        ("owner", "VARCHAR(16)", pa.string()),
    ],
    "customers": [
        ("id", "INT", pa.int32()),
        ("name", "VARCHAR(32)", pa.string()),
        ("email", "VARCHAR(64)", pa.string()),
        ("birth", "DATE", pa.date32()),
        ("phone", "VARCHAR(16)", pa.string()),
        ("score", "INT", pa.int32()),
    ],
    "secrets": [
        ("id", "INT", pa.int32()),
        ("note", "VARCHAR(32)", pa.string()),
    ],
}

#: The Nova type the table migration gives each column (``--column-types``).
NOVA_TYPES = {"INT": "INT", "DATE": "DATE"}

ROWS: dict[str, list[tuple]] = {
    "orders": [
        (1, "north", Decimal("50.00"), "ana"),
        (2, "north", Decimal("150.00"), "bo"),
        (3, "south", Decimal("250.00"), "ana"),
        (4, "south", Decimal("75.50"), None),
        (5, None, Decimal("300.00"), "cy"),
    ],
    "customers": [
        (1, "Ana Lima", "ana@example.com", dt.date(1990, 5, 17), "555-0101", 80),
        (2, "bo", "Bo@Example.COM", dt.date(1985, 12, 31), "555-0102", 40),
        (3, "Cy 3rd", None, dt.date(2001, 1, 1), None, 55),
        (4, "Dee", "dee+x@example.org", None, "555-0104", None),
    ],
    "secrets": [(1, "launch code"), (2, "Lunch Menu")],
}


@dataclass(frozen=True)
class Corpus:
    database: str
    roles: dict[str, str]  # short name -> engine role
    users: dict[str, tuple[str, str]]  # short name -> (engine user, password)


def _role_names(suffix: str) -> dict[str, str]:
    return {short: f"nveq_{short}_{suffix}" for short in ("an", "rd", "sp", "no", "sub")}


def _policies(database: str, roles: dict[str, str]) -> list[dict[str, Any]]:
    """The corpus policies: one of each form the migration translates."""

    def resources(table: str, column: str | None = None) -> dict[str, Any]:
        found: dict[str, Any] = {
            "catalog": {"values": ["default_catalog"]},
            "database": {"values": [database]},
            "table": {"values": [table]},
        }
        if column is not None:
            found["column"] = {"values": [column]}
        return found

    select = [{"type": "select", "isAllowed": True}]

    def mask(column: str, *items: tuple[list[str], str, str | None]) -> dict[str, Any]:
        return {
            "name": f"{database}/mask/customers/{column}", "policyType": 1,
            "resources": resources("customers", column),
            "dataMaskPolicyItems": [
                {"roles": [roles[r] for r in item_roles], "accesses": select,
                 "dataMaskInfo": {"dataMaskType": kind,
                                  **({"valueExpr": expr} if expr else {})}}
                for item_roles, kind, expr in items
            ],
        }

    return [
        {"name": f"{database}/access/orders-customers", "policyType": 0,
         "resources": {**resources("orders"), "column": {"values": ["*"]}},
         "policyItems": [{"roles": [roles["an"], roles["sp"]], "accesses": select}]},
        {"name": f"{database}/access/customers", "policyType": 0,
         "resources": {**resources("customers"), "column": {"values": ["*"]}},
         "policyItems": [{"roles": [roles["an"], roles["sp"]], "accesses": select}]},
        # Every table in the database: Nova's ALL TABLES IN SCHEMA.
        {"name": f"{database}/access/all", "policyType": 0,
         "resources": {**resources("*"), "column": {"values": ["*"]}},
         "policyItems": [{"roles": [roles["rd"]], "accesses": select}]},
        # First match: analyst reads the first item, never the second.
        {"name": f"{database}/rows/orders", "policyType": 2,
         "resources": resources("orders"),
         "rowFilterPolicyItems": [
             {"roles": [roles["an"]], "accesses": select,
              "rowFilterInfo": {"filterExpr": "region = 'north'"}},
             {"roles": [roles["sp"], roles["an"]], "accesses": select,
              "rowFilterInfo": {"filterExpr": "amount > 100"}},
         ]},
        {"name": f"{database}/rows/customers", "policyType": 2,
         "resources": resources("customers"),
         "rowFilterPolicyItems": [
             {"roles": [roles["rd"]], "accesses": select,
              "rowFilterInfo": {"filterExpr": "score >= 50"}},
         ]},
        mask("email", (["an"], "MASK_HASH", None), (["sp"], "MASK_NULL", None),
             (["rd"], "MASK_NONE", None)),
        mask("name", (["an"], "MASK", None)),
        mask("birth", (["an", "rd"], "MASK_DATE_SHOW_YEAR", None)),
        mask("phone", (["sp"], "CUSTOM", "'***'")),
        mask("score", (["an"], "MASK", None), (["sp"], "CUSTOM", "0")),
    ]


#: The Ranger mask each role reads per customers column, to name a class.
def _mask_of(policies: list[dict[str, Any]], roles: dict[str, str]) -> dict[tuple, str]:
    by_engine = {engine: short for short, engine in roles.items()}
    found: dict[tuple, str] = {}
    for policy in policies:
        if policy["policyType"] != 1:
            continue
        column = policy["resources"]["column"]["values"][0]
        for item in policy["dataMaskPolicyItems"]:
            for role in item["roles"]:
                found.setdefault((column, by_engine[role]), item["dataMaskInfo"]["dataMaskType"])
    return found


# ── The matrix ──────────────────────────────────────────────────────────────


def _statements(table: str) -> list[tuple[str, str]]:
    """(label, SQL with ``{t}`` for the table) for one table."""
    columns = [name for name, _, _ in TABLES[table]]
    found = [("select_all", "SELECT * FROM {t}"), ("count", "SELECT count(*) FROM {t}")]
    found += [(f"column:{c}", f"SELECT {c} FROM {{t}}") for c in columns]
    if table == "orders":
        found.append(("group:region", "SELECT region, sum(amount) FROM {t} GROUP BY region"))
        found.append(("where:amount", "SELECT id FROM {t} WHERE amount > 100"))
    if table == "customers":
        found.append(("where:email", "SELECT id FROM {t} WHERE email IS NOT NULL"))
        found.append(("where:name", "SELECT id FROM {t} WHERE name LIKE 'A%'"))
        found.append(("where:score", "SELECT id FROM {t} WHERE score > 50"))
    return found


@dataclass(frozen=True)
class Case:
    id: str
    user: str
    role: str
    table: str
    label: str
    sql: str  # with {t}


def _cases(corpus: Corpus) -> list[Case]:
    cases = []
    for user_short in corpus.users:
        for role_short in corpus.roles:
            for table in TABLES:
                for label, sql in _statements(table):
                    cases.append(Case(
                        f"{user_short}/{role_short}/{table}/{label}",
                        user_short, role_short, table, label, sql,
                    ))
    return cases


# ── Outcomes ────────────────────────────────────────────────────────────────


def _text(value: Any) -> str | None:
    """A value as the runner prints it, so both sides compare as text."""
    if value is None:
        return None
    if isinstance(value, dt.datetime):
        return value.isoformat()
    if isinstance(value, dt.date):
        return value.isoformat()
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    return str(value)


def _outcome_of_error(error: Exception) -> dict[str, Any]:
    code = error.args[0] if error.args and isinstance(error.args[0], int) else None
    message = str(error.args[-1]) if error.args else str(error)
    if code in (1044, 1045, 1142, 1143, 1227) or "Access denied" in message:
        return {"outcome": "denied"}
    return {"outcome": "error", "code": code, "message": message[:300]}


async def _ranger_side(port: int, corpus: Corpus, cases: list[Case]) -> dict[str, dict]:
    results: dict[str, dict] = {}
    by_session: dict[tuple[str, str], list[Case]] = defaultdict(list)
    for case in cases:
        by_session[(case.user, case.role)].append(case)
    for (user_short, role_short), group in by_session.items():
        user, password = corpus.users[user_short]
        # No database at connect: the user has no role active until SET ROLE.
        connection = await asyncmy.connect(
            host="127.0.0.1", port=port, user=user, password=password,
        )
        try:
            async with connection.cursor() as cur:
                try:
                    await cur.execute(f"SET ROLE `{corpus.roles[role_short]}`")
                except Exception as refused:  # noqa: BLE001 - recorded as the outcome
                    for case in group:
                        results[case.id] = {"outcome": "denied_role",
                                            "detail": str(refused)[:200]}
                    continue
                for case in group:
                    try:
                        await cur.execute(case.sql.format(t=f"{corpus.database}.{case.table}"))
                        rows = await cur.fetchall()
                    except Exception as error:  # noqa: BLE001 - recorded as the outcome
                        results[case.id] = _outcome_of_error(error)
                    else:
                        results[case.id] = {
                            "outcome": "rows",
                            "rows": [[_text(v) for v in row] for row in rows],
                        }
        finally:
            connection.close()
    return results


def _runner() -> Path:
    configured = os.environ.get("NOVA_POLICY_EVAL_BIN")
    if configured:
        path = Path(configured)
        if not (path.is_file() and os.access(path, os.X_OK)):
            pytest.fail(f"NOVA_POLICY_EVAL_BIN is not an executable: {path}")
        return path
    for candidate in (
        ROOT / "engine/target/release/examples/policy_eval",
        ROOT / "engine/target/debug/examples/policy_eval",
    ):
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return candidate
    pytest.skip("policy_eval is not built "
                "(cargo build -p nova-policy --example policy_eval, or NOVA_POLICY_EVAL_BIN)")


def nova_side(
    runner: Path, script: str, tables: dict[str, Path], database: str,
    corpus: Corpus, cases: list[Case], work: Path,
) -> dict[str, dict]:
    """Every case under the Nova policy engine, by the ``policy_eval`` runner."""
    request = {
        "script": script,
        "tables": [{"name": f"{database}.public.{name}", "parquet": str(path)}
                   for name, path in tables.items()],
        "cases": [{
            "id": case.id,
            "user": corpus.users[case.user][0],
            "role": corpus.roles[case.role],
            "sql": case.sql.format(t=f"{database}.public.{case.table}"),
        } for case in cases],
    }
    path = work / "policy_eval_input.json"
    path.write_text(json.dumps(request), encoding="utf-8")
    finished = subprocess.run(
        [str(runner), str(path)], capture_output=True, text=True, timeout=600, check=False,
    )
    assert finished.returncode == 0, f"policy_eval failed: {finished.stderr[-2000:]}"
    results = {}
    for line in finished.stdout.splitlines():
        row = json.loads(line)
        results[row.pop("id")] = row
    return results


# ── Comparison ──────────────────────────────────────────────────────────────


def _sorted_rows(rows: list[list[str | None]]) -> list[list[str | None]]:
    return sorted(rows, key=lambda row: [(v is None, v or "") for v in row])


#: Roles that inherit another's grants and policies (``sub`` inherits ``an``).
INHERITS = {"sub": "an"}

#: Differences kept on purpose, with the reason; reported, not failed.
ALLOWED = {
    "value:customers.email:MASK_HASH": (
        "Nova's MASK_HASH is the canonical lower-case hex SHA-256 (64 characters); "
        "StarRocks' Ranger MASK_HASH is the upper-case hex of that hex text (128). "
        "Decided as an intentional difference (RANGER_POLICY_MIGRATION.md)."
    ),
}


def _mask(masks: dict[tuple, str], column: str, role: str) -> str:
    while True:
        if (column, role) in masks:
            return masks[(column, role)]
        if role not in INHERITS:
            return "unmasked"
        role = INHERITS[role]


def classify(
    case: Case, ranger: dict, nova: dict, masks: dict[tuple, str],
) -> list[str]:
    """The mismatch classes of one case; empty when both sides agree."""
    if ranger["outcome"] != nova["outcome"]:
        return [f"outcome:{ranger['outcome']}->{nova['outcome']}:{case.table}"]
    if ranger["outcome"] != "rows":
        return []
    left, right = _sorted_rows(ranger["rows"]), _sorted_rows(nova["rows"])
    if left == right:
        return []
    if len(left) != len(right):
        return [f"row_count:{case.table}:{case.label}"]
    if case.label.startswith("column:"):
        column = case.label.split(":", 1)[1]
        return [f"value:{case.table}.{column}:{_mask(masks, column, case.role)}"]
    if case.label == "select_all":
        # The first column is the id, unmasked and unique: rows pair by it.
        names = [name for name, _, _ in TABLES[case.table]]
        found = []
        for index, column in enumerate(names):
            if [r[index] for r in left] != [r[index] for r in right]:
                found.append(
                    f"value:{case.table}.{column}:{_mask(masks, column, case.role)}"
                )
        return found or [f"value:{case.table}:{case.label}"]
    return [f"value:{case.table}:{case.label}"]


def compare(
    cases: list[Case], ranger: dict[str, dict], nova: dict[str, dict],
    masks: dict[tuple, str],
) -> dict[str, Any]:
    classes: dict[str, dict[str, Any]] = {}
    outcomes: dict[str, int] = defaultdict(int)
    differing = 0
    for case in cases:
        left, right = ranger[case.id], nova[case.id]
        outcomes[left["outcome"]] += 1
        found = classify(case, left, right, masks)
        differing += bool(found)
        for name in found:
            entry = classes.setdefault(name, {"cases": 0, "example": None})
            entry["cases"] += 1
            if entry["example"] is None:
                entry["example"] = {"case": case.id, "ranger": left, "nova": right}
    allowed = {
        name: {**entry, "reason": ALLOWED[name]}
        for name, entry in classes.items() if name in ALLOWED
    }
    return {
        "cases": len(cases),
        "ranger_outcomes": dict(outcomes),
        "agreeing": len(cases) - differing,
        "mismatch_classes": {
            name: entry for name, entry in sorted(classes.items()) if name not in ALLOWED
        },
        "allowed_classes": dict(sorted(allowed.items())),
    }


# ── The run ─────────────────────────────────────────────────────────────────


async def _until_synced(port: int, corpus: Corpus) -> None:
    """Ranger syncs to the FE by polling; wait until the last policy applies."""
    user, password = corpus.users["alice"]
    last = "no response"
    try:
        async with asyncio.timeout(180):
            while True:
                try:
                    connection = await asyncmy.connect(
                        host="127.0.0.1", port=port, user=user, password=password,
                    )
                    try:
                        async with connection.cursor() as cur:
                            await cur.execute(f"SET ROLE `{corpus.roles['sp']}`")
                            await cur.execute(
                                f"SELECT score FROM {corpus.database}.customers WHERE id = 1"
                            )
                            last = repr(await cur.fetchall())
                    finally:
                        connection.close()
                    if last == "((0,),)":  # the score mask, the last policy put
                        return
                except Exception as error:  # noqa: BLE001 - not synced yet
                    last = str(error)[:200]
                await asyncio.sleep(2)
    except TimeoutError:
        pytest.fail(f"Ranger never applied the corpus policies; last probe: {last}")
    # Role membership syncs on its own schedule; one more poll interval.


def _export(rows: list[tuple], table: str, path: Path) -> None:
    schema = pa.schema([(name, kind) for name, _, kind in TABLES[table]])
    columns = list(zip(*rows, strict=True)) if rows else [[] for _ in schema]
    pq.write_table(pa.table([pa.array(list(c), t.type) for c, t in zip(
        columns, schema, strict=True)], schema=schema), path)


async def test_nova_policy_matches_ranger_on_the_governed_corpus(
    docker_services, tmp_path: Path
) -> None:
    require_stack(docker_services)
    runner = _runner()
    port = engine_host_ports()["starrocks-fe"]
    suffix = uuid4().hex[:10]
    database = f"nveq_{suffix}"
    roles = _role_names(suffix)
    users = {short: (f"nveq_{short}_{suffix}", secrets.token_urlsafe(18))
             for short in ("alice", "bob", "carol", "dave")}
    corpus = Corpus(database, roles, users)
    # Engine role grants: alice holds two roles, dave only the inheriting one.
    granted = {"alice": ["an", "sp"], "bob": ["rd"], "carol": ["no"], "dave": ["sub"]}
    policies = _policies(database, roles)
    ranger = RangerClient()
    root = await asyncmy.connect(host="127.0.0.1", port=port, user="root",
                                 password=root_password())
    put_policies: list[int] = []
    try:
        async with root.cursor() as cur:
            for role in roles.values():
                await cur.execute(f"CREATE ROLE `{role}`")
            # sub inherits analyst, in the engine and in Ranger.
            await cur.execute(f"GRANT `{roles['an']}` TO ROLE `{roles['sub']}`")
            for short, (user, password) in users.items():
                await cur.execute(f"CREATE USER '{user}' IDENTIFIED BY %s", (password,))
                for role in granted[short]:
                    await cur.execute(f"GRANT `{roles[role]}` TO USER '{user}'")
            await cur.execute(f"CREATE DATABASE `{database}`")
            for table, columns in TABLES.items():
                definition = ", ".join(f"`{name}` {kind}" for name, kind, _ in columns)
                await cur.execute(
                    f"CREATE TABLE `{database}`.`{table}` ({definition}) DUPLICATE KEY(id) "
                    "DISTRIBUTED BY HASH(id) BUCKETS 1 PROPERTIES('replication_num'='1')"
                )
                marks = ", ".join(["%s"] * len(columns))
                await cur.executemany(
                    f"INSERT INTO `{database}`.`{table}` VALUES ({marks})", ROWS[table]
                )
        for user, _ in users.values():
            await ranger.put_user_attributes(user, {})
        members: dict[str, list[str]] = defaultdict(list)
        for short, held in granted.items():
            for role in held:
                members[role].append(users[short][0])
        # sub first: analyst names it as a member role.
        for short, role in sorted(roles.items(), key=lambda item: item[0] != "sub"):
            await ranger.put_role(RangerRole(
                name=role,
                users=[RangerRoleMember(name=user) for user in members[short]],
                roles=[RangerRoleMember(name=roles["sub"])] if short == "an" else [],
            ))
        for policy in policies:
            put = await ranger.put_policy(RangerPolicy.model_validate(
                {"service": settings.RANGER_SERVICE_NAME, **policy}))
            put_policies.append(int(put["id"]))
        await _until_synced(port, corpus)
        await asyncio.sleep(6)  # one more poll interval for the role store

        # 1. The snapshot, as the migration tool takes it from Ranger.
        full = tmp_path / "ranger-snapshot.json"
        # Other suites' roles and policies may be reported (3) or collide
        # when folded (4); the snapshot is written first, and only the corpus
        # is planned.
        assert migrate.main(
            ["--out", str(tmp_path / "full-plan"), "--snapshot", str(full)]
        ) in (0, 3, 4)
        snapshot, _ = migrate.read_snapshot(full)
        corpus_roles = set(roles.values())
        kept_roles = [r for r in snapshot["roles"] if r.get("name") in corpus_roles]
        kept_policies = [
            p for p in snapshot["policies"]
            if (p.get("resources") or {}).get("database", {}).get("values") == [database]
        ]
        assert len(kept_roles) == len(roles) and len(kept_policies) == len(policies)
        corpus_snapshot = tmp_path / "corpus-snapshot.json"
        migrate.write_snapshot(corpus_snapshot, snapshot["service"], kept_roles, kept_policies)

        # 2. The plan, with the column types the table migration gives.
        column_types = {
            f"{database}.{table}.{name}": NOVA_TYPES.get(kind, kind)
            for table, columns in TABLES.items() for name, kind, _ in columns
        }
        types_file = tmp_path / "column-types.json"
        types_file.write_text(json.dumps(column_types), encoding="utf-8")
        plan = tmp_path / "plan"
        status = migrate.main(["--out", str(plan), "--from-snapshot", str(corpus_snapshot),
                               "--column-types", str(types_file)])
        report = json.loads((plan / "report.json").read_text(encoding="utf-8"))
        assert status == 0, f"the corpus did not translate completely: {report['reported']}"
        script = (plan / "nova_grants.sql").read_text(encoding="utf-8")

        # 3. The tables, exported as root.
        exported: dict[str, Path] = {}
        async with root.cursor() as cur:
            for table, columns in TABLES.items():
                names = ", ".join(f"`{name}`" for name, _, _ in columns)
                await cur.execute(f"SELECT {names} FROM `{database}`.`{table}` ORDER BY id")
                exported[table] = tmp_path / f"{table}.parquet"
                _export(list(await cur.fetchall()), table, exported[table])

        # 4. The matrix on both sides.
        cases = _cases(corpus)
        ranger_results = await _ranger_side(port, corpus, cases)
        nova_results = nova_side(runner, script, exported, database, corpus, cases, tmp_path)

        # 5. The comparison.
        result = compare(cases, ranger_results, nova_results, _mask_of(policies, roles))
        result["plan_notes"] = report["notes"]
        result["plan"] = script.replace(suffix, "<run>")
        target = Path(os.environ.get("NOVA_EQUIVALENCE_REPORT") or tmp_path / "equivalence.json")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(
            json.dumps(result, indent=2, sort_keys=True).replace(suffix, "<run>") + "\n",
            encoding="utf-8",
        )
        classes = result["mismatch_classes"]
        assert result["ranger_outcomes"].get("rows"), "Ranger allowed nothing: not a comparison"
        assert not classes, (
            f"{len(classes)} mismatch classes over {result['cases']} cases "
            f"({result['agreeing']} agree); report: {target}\n"
            + "\n".join(f"  {name}: {entry['cases']} cases, e.g. {entry['example']}"
                        for name, entry in classes.items()).replace(suffix, "<run>")
        )
    finally:
        for policy_id in reversed(put_policies):
            with suppress(Exception):
                await ranger.delete_policy(policy_id)
        for role in roles.values():
            with suppress(Exception):
                await ranger.delete_role(role)
        async with root.cursor() as cur:
            with suppress(Exception):
                await cur.execute(f"DROP DATABASE IF EXISTS `{database}` FORCE")
            for user, _ in users.values():
                with suppress(Exception):
                    await cur.execute(f"DROP USER IF EXISTS '{user}'")
            for role in roles.values():
                with suppress(Exception):
                    await cur.execute(f"DROP ROLE IF EXISTS `{role}`")
        root.close()
