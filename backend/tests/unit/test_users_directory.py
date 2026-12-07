"""The people and role directory (0125) as callers see it."""

from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest

from app.modules.access_control.security_context import SecurityContext
from app.modules.users import directory

ALICE = SecurityContext("alice", "analyst", session_id="s1")
USERS = ["alice", "bob"]
ROLES = {"accountadmin": 1, "analyst": 2, "public": 0}
HELD = {"bob": ["accountadmin", "analyst"], "alice": []}


class Cursor:
    def __init__(self, rows):
        self.rows = rows

    async def fetchall(self):
        return self.rows

    async def fetchone(self):
        return self.rows[0] if self.rows else None


class Connection:
    def __init__(self) -> None:
        self.statements: list[str] = []

    async def execute(self, sql, params=()):
        self.statements.append(sql)
        if "directory_users()" in sql and "EXISTS" in sql:
            return Cursor([{"known": params[0] in USERS}])
        if "directory_users()" in sql:
            return Cursor([{"user_name": name} for name in USERS])
        if "directory_roles()" in sql:
            return Cursor([{"role_name": r, "member_count": n} for r, n in ROLES.items()])
        return Cursor([{"role_name": r} for r in HELD[params[0]]])


@pytest.fixture
def scopes(monkeypatch):
    opened: list[tuple[SecurityContext, bool]] = []
    connection = Connection()

    @asynccontextmanager
    async def transaction(actor, *, read_only=False):
        opened.append((actor, read_only))
        yield SimpleNamespace(connection=connection)

    monkeypatch.setattr(directory, "metadata_transaction", transaction)
    return opened, connection


async def test_names_are_read_as_the_caller_in_a_read_only_transaction(scopes):
    opened, connection = scopes
    assert await directory.user_names(ALICE) == {"alice", "bob"}
    assert opened == [(ALICE, True)]
    # Only the directory function, never the user or role tables.
    assert all("lakespace_meta.directory_" in sql for sql in connection.statements)


async def test_roles_carry_their_session_names_and_member_counts(scopes):
    assert await directory.roles(ALICE) == {"ACCOUNTADMIN": 1, "analyst": 2, "public": 0}


async def test_a_recipients_roles_or_none_for_an_unknown_person(scopes):
    assert await directory.user_roles(ALICE, "bob") == ["ACCOUNTADMIN", "analyst"]
    assert await directory.user_roles(ALICE, "alice") == []
    assert await directory.user_roles(ALICE, "nobody") is None


@pytest.mark.parametrize(
    ("given", "named"),
    [("ACCOUNTADMIN", "ACCOUNTADMIN"), (" accountadmin ", "ACCOUNTADMIN"),
     ("Analyst", "analyst")],
)
def test_a_shared_role_is_named_as_a_session_names_it(given, named):
    assert directory.role_name(given) == named
