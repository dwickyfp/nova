"""Governed corpora for the policy equivalence check (ADR-003 D1.7).

A corpus is what a LakeSpace Ranger snapshot holds (roles and policies) plus the
tables they govern. One corpus is written by hand with one of each form the
migration translates; the others are generated from a seed: random tables,
role inheritance, role membership, grants, row filters and masks. Every
generated form is one the migration translates, so its report must be
empty: an untranslated policy is the migration's finding, not a difference
between the engines.

Each corpus asks every user under every role about every table, granted or
not.
"""

from __future__ import annotations

import random
from dataclasses import dataclass, field
from typing import Any

#: The Ranger service the snapshot names; any name works offline.
SERVICE = "nova_starrocks"
CATALOG = "default_catalog"
#: The LakeSpace schema the migration puts every table in (NamespaceMap default).
NOVA_SCHEMA = "public"


@dataclass(frozen=True)
class Kind:
    """One column type, as StarRocks, the table migration and Arrow name it."""

    starrocks: str
    nova: str
    arrow: str
    family: str  # number, text or date: which filters and masks fit


INT = Kind("INT", "INT", "Int32", "number")
BIGINT = Kind("BIGINT", "BIGINT", "Int64", "number")
DECIMAL = Kind("DECIMAL(10,2)", "DECIMAL(10,2)", "Decimal128(10, 2)", "number")
TEXT = Kind("VARCHAR(32)", "VARCHAR", "Utf8", "text")
DATE = Kind("DATE", "DATE", "Date32", "date")
KINDS = (INT, BIGINT, DECIMAL, TEXT, DATE)

#: Row filters per column family; `{c}` is the column.
FILTERS = {
    "number": ("{c} > 10", "{c} BETWEEN 1 AND 50", "{c} IS NOT NULL", "{c} <> 0"),
    "text": ("{c} = 'north'", "{c} IN ('a', 'b')", "{c} LIKE 'a%'", "{c} IS NULL"),
    "date": ("{c} IS NOT NULL",),
}

#: CUSTOM mask expressions per column family; `{col}` is Ranger's placeholder.
#: No function calls: the migration allows none in a policy yet, and reports
#: them.
CUSTOM = {
    "number": ("0", "-1", "NULL", "{col}"),
    "text": ("'***'", "'hidden'", "NULL", "{col}"),
    "date": ("NULL", "{col}"),
}

#: The mask types each family may carry.
MASKS = {
    "number": ("MASK", "MASK_HASH", "MASK_NULL", "MASK_NONE", "CUSTOM"),
    "text": ("MASK", "MASK_HASH", "MASK_NULL", "MASK_NONE", "CUSTOM"),
    "date": ("MASK", "MASK_NULL", "MASK_NONE", "MASK_DATE_SHOW_YEAR", "CUSTOM"),
}

SELECT = [{"type": "select", "isAllowed": True}]


@dataclass
class Corpus:
    name: str
    database: str
    tables: dict[str, list[tuple[str, Kind]]]
    #: Role -> the users holding it directly.
    members: dict[str, list[str]]
    #: Role -> the roles it inherits (in Ranger: the parent lists it as a
    #: member role).
    inherits: dict[str, list[str]]
    policies: list[dict[str, Any]] = field(default_factory=list)

    @property
    def users(self) -> list[str]:
        return sorted({u for held in self.members.values() for u in held})

    @property
    def roles(self) -> list[str]:
        return list(self.members)

    def inherited(self, role: str) -> set[str]:
        """The roles `role` inherits, at any depth."""
        found: set[str] = set()
        pending = list(self.inherits.get(role, ()))
        while pending:
            parent = pending.pop()
            if parent not in found:
                found.add(parent)
                pending.extend(self.inherits.get(parent, ()))
        return found

    def resources(self, table: str, column: str | None = None) -> dict[str, Any]:
        found: dict[str, Any] = {
            "catalog": {"values": [CATALOG]},
            "database": {"values": [self.database]},
            "table": {"values": [table]},
        }
        if column is not None:
            found["column"] = {"values": [column]}
        return found

    def snapshot(self) -> dict[str, Any]:
        """The corpus as `migrate --snapshot` writes it."""
        member_roles: dict[str, list[str]] = {role: [] for role in self.members}
        for child, parents in self.inherits.items():
            for parent in parents:
                member_roles[parent].append(child)
        roles = [
            {
                "name": role,
                "users": [{"name": user, "isAdmin": False} for user in users],
                "groups": [],
                "roles": [{"name": r, "isAdmin": False} for r in member_roles[role]],
            }
            for role, users in self.members.items()
        ]
        policies = [
            {"id": number, "service": SERVICE, "isEnabled": True, "isAuditEnabled": False,
             **policy}
            for number, policy in enumerate(self.policies, start=1)
        ]
        return {
            "format": "nova-ranger-snapshot",
            "version": 1,
            "service": SERVICE,
            "taken_at": "2026-12-01T00:00:00Z",
            "roles": roles,
            "policies": policies,
        }

    def column_types(self) -> dict[str, str]:
        """`migrate --column-types`: the LakeSpace type of every column."""
        return {
            f"{self.database}.{table}.{column}": kind.nova
            for table, columns in self.tables.items()
            for column, kind in columns
        }

    def nova_table(self, table: str) -> str:
        return f"{self.database}.{NOVA_SCHEMA}.{table}"

    def cases(self) -> list[dict[str, Any]]:
        return [
            {"id": f"{user}/{role}/{table}", "user": user, "role": role, "table": table}
            for user in self.users
            for role in self.roles
            for table in self.tables
        ]


def _access(corpus: Corpus, name: str, table: str, roles: list[str]) -> dict[str, Any]:
    return {
        "name": f"{corpus.database}/access/{name}", "policyType": 0,
        "resources": {**corpus.resources(table), "column": {"values": ["*"]}},
        "policyItems": [{"roles": roles, "accesses": SELECT}],
    }


def _rows(corpus: Corpus, table: str, items: list[tuple[list[str], str]]) -> dict[str, Any]:
    return {
        "name": f"{corpus.database}/rows/{table}", "policyType": 2,
        "resources": corpus.resources(table),
        "rowFilterPolicyItems": [
            {"roles": roles, "accesses": SELECT, "rowFilterInfo": {"filterExpr": expr}}
            for roles, expr in items
        ],
    }


def _mask(
    corpus: Corpus, table: str, column: str, items: list[tuple[list[str], str, str | None]]
) -> dict[str, Any]:
    return {
        "name": f"{corpus.database}/mask/{table}/{column}", "policyType": 1,
        "resources": corpus.resources(table, column),
        "dataMaskPolicyItems": [
            {"roles": roles, "accesses": SELECT,
             "dataMaskInfo": {"dataMaskType": kind, **({"valueExpr": expr} if expr else {})}}
            for roles, kind, expr in items
        ],
    }


def fixed() -> Corpus:
    """One of each translated form, as the first version of this check had."""
    corpus = Corpus(
        name="fixed",
        database="nveq_fixed",
        tables={
            "orders": [("id", INT), ("region", TEXT), ("amount", DECIMAL), ("owner", TEXT)],
            "customers": [("id", INT), ("name", TEXT), ("email", TEXT), ("birth", DATE),
                          ("phone", TEXT), ("score", INT)],
            "secrets": [("id", INT), ("note", TEXT)],
        },
        # alice holds two roles; dave holds only sub, which inherits an.
        members={"an": ["alice"], "rd": ["bob"], "sp": ["alice"], "no": ["carol"],
                 "sub": ["dave"]},
        inherits={"sub": ["an"]},
    )
    corpus.policies = [
        _access(corpus, "orders", "orders", ["an", "sp"]),
        _access(corpus, "customers", "customers", ["an", "sp"]),
        # Every table in the database: LakeSpace's ALL TABLES IN SCHEMA.
        _access(corpus, "all", "*", ["rd"]),
        # First match: an reads the first item, never the second.
        _rows(corpus, "orders", [(["an"], "region = 'north'"), (["sp", "an"], "amount > 100")]),
        _rows(corpus, "customers", [(["rd"], "score >= 50")]),
        _mask(corpus, "customers", "email",
              [(["an"], "MASK_HASH", None), (["sp"], "MASK_NULL", None),
               (["rd"], "MASK_NONE", None)]),
        _mask(corpus, "customers", "name", [(["an"], "MASK", None)]),
        _mask(corpus, "customers", "birth", [(["an", "rd"], "MASK_DATE_SHOW_YEAR", None)]),
        _mask(corpus, "customers", "phone", [(["sp"], "CUSTOM", "'***'")]),
        _mask(corpus, "customers", "score", [(["an"], "MASK", None), (["sp"], "CUSTOM", "0")]),
    ]
    return corpus


def generated(seed: int) -> Corpus:
    """A random corpus; the same seed gives the same corpus."""
    rng = random.Random(seed)
    roles = [f"r{i}" for i in range(rng.randint(3, 6))]
    users = [f"u{i}" for i in range(rng.randint(2, 5))]
    members: dict[str, list[str]] = {role: [] for role in roles}
    for user in users:
        for role in rng.sample(roles, rng.randint(1, 2)):
            members[role].append(user)
    # Inheritance only from a later role to an earlier one: no cycles.
    inherits: dict[str, list[str]] = {}
    for i, role in enumerate(roles[1:], start=1):
        if rng.random() < 0.4:
            inherits[role] = rng.sample(roles[:i], rng.randint(1, min(2, i)))
    tables = {
        f"t{i}": [("id", INT)] + [
            (f"c{j}", rng.choice(KINDS)) for j in range(rng.randint(2, 5))
        ]
        for i in range(rng.randint(2, 4))
    }
    corpus = Corpus(f"seed-{seed}", f"nveq_s{seed}", tables, members, inherits)

    def some_roles(most: int) -> list[str]:
        return rng.sample(roles, rng.randint(1, min(most, len(roles))))

    for table, columns in tables.items():
        corpus.policies.append(_access(corpus, table, table, some_roles(3)))
        if rng.random() < 0.7:
            items = []
            for _ in range(rng.randint(1, 3)):
                column, kind = rng.choice(columns)
                expr = rng.choice(FILTERS[kind.family]).format(c=column)
                if rng.random() < 0.3:
                    other, other_kind = rng.choice(columns)
                    expr = f"{expr} AND {rng.choice(FILTERS[other_kind.family]).format(c=other)}"
                items.append((some_roles(2), expr))
            corpus.policies.append(_rows(corpus, table, items))
        for column, kind in columns[1:]:
            if rng.random() < 0.5:
                continue
            items = []
            for _ in range(rng.randint(1, 3)):
                mask = rng.choice(MASKS[kind.family])
                expr = rng.choice(CUSTOM[kind.family]) if mask == "CUSTOM" else None
                items.append((some_roles(2), mask, expr))
            corpus.policies.append(_mask(corpus, table, column, items))
    if rng.random() < 0.5:
        corpus.policies.append(_access(corpus, "all", "*", some_roles(2)))
    return corpus


def corpora(count: int, first_seed: int = 1) -> list[Corpus]:
    return [fixed()] + [generated(seed) for seed in range(first_seed, first_seed + count)]
