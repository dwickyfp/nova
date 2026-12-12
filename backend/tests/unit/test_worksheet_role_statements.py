"""Role statements in the worksheet refresh the affected users' open sessions."""

from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest

from app.modules.query import worksheet_roles
from app.modules.query.worksheet_roles import affected_users, changes_role_membership, role_fence
from app.sql_frontend.engine.analysis import RoleStatement


def _stmt(role: RoleStatement | None, kind: str = "grant") -> SimpleNamespace:
    return SimpleNamespace(kind=kind, objects=(), role=role)


GRANT_TO_USER = RoleStatement("grant", "analyst", "user", "ana")
REVOKE_FROM_USER = RoleStatement("revoke", "analyst", "user", "ana")
GRANT_TO_ROLE = RoleStatement("grant", "analyst", "role", "lead")
CREATE = RoleStatement("create", "fresh")
DROP = RoleStatement("drop", "lead")


@pytest.mark.parametrize("role", [GRANT_TO_USER, REVOKE_FROM_USER, GRANT_TO_ROLE, CREATE, DROP])
def test_role_statements_are_recognised(role):
    assert changes_role_membership(_stmt(role))


def test_privilege_grants_and_other_statements_change_no_membership():
    # The gateway names no role detail for GRANT SELECT ... TO ROLE.
    assert not changes_role_membership(_stmt(None))
    assert not changes_role_membership(SimpleNamespace(kind="query", objects=()))


class _Store:
    def __init__(self, holders: dict[str, set[str]] | None = None, fail: bool = False):
        self.holders = holders or {}
        self.fail = fail
        self.read: list[str] = []

    def metadata_db(self):
        store = self

        class _Db:
            @asynccontextmanager
            async def transaction(self, actor, read_only=False):
                assert read_only
                if store.fail:
                    raise PermissionError("the caller cannot read role holders")
                yield object()

        return _Db()

    async def users_reaching(self, connection, actor, role):
        self.read.append(role)
        return set(self.holders.get(role, set()))


@pytest.fixture
def store(monkeypatch):
    s = _Store({"analyst": {"bo"}, "lead": {"cy", "di"}})
    monkeypatch.setattr("app.core.metadata_runtime.metadata_db", s.metadata_db)
    monkeypatch.setattr("app.modules.auth.session_roles.users_reaching", s.users_reaching)
    return s


async def test_a_user_grantee_is_the_only_affected_user(store):
    assert await affected_users(SimpleNamespace(), _stmt(GRANT_TO_USER)) == {"ana"}
    assert await affected_users(SimpleNamespace(), _stmt(REVOKE_FROM_USER)) == {"ana"}
    assert store.read == []


async def test_a_role_grantee_affects_everyone_who_reaches_it(store):
    assert await affected_users(SimpleNamespace(), _stmt(GRANT_TO_ROLE)) == {"cy", "di"}
    assert store.read == ["lead"]


async def test_a_dropped_role_affects_its_holders_and_a_new_one_nobody(store):
    assert await affected_users(SimpleNamespace(), _stmt(DROP)) == {"cy", "di"}
    assert await affected_users(SimpleNamespace(), _stmt(CREATE)) == set()


async def test_an_unreadable_store_fences_nobody_and_the_statement_still_runs(monkeypatch):
    s = _Store(fail=True)
    monkeypatch.setattr("app.core.metadata_runtime.metadata_db", s.metadata_db)
    assert await affected_users(SimpleNamespace(), _stmt(DROP)) == set()


class _Change:
    def __init__(self, log):
        self.log = log

    async def affect(self, users):
        self.log.append(("affect", sorted(users)))


@pytest.fixture
def changes(monkeypatch):
    log: list = []

    @asynccontextmanager
    async def role_change(actor):
        log.append(("begin", actor.principal))
        try:
            yield _Change(log)
        finally:
            log.append(("publish",))

    monkeypatch.setattr("app.modules.auth.session_roles.role_change", role_change)
    return log


async def test_a_role_grant_is_fenced_before_it_runs_and_published_after(store, changes):
    async with await role_fence(SimpleNamespace(principal="admin"), _stmt(GRANT_TO_USER)):
        changes.append(("run",))
    assert changes == [("begin", "admin"), ("affect", ["ana"]), ("run",), ("publish",)]


async def test_a_failed_statement_still_publishes(store, changes):
    fence = await role_fence(SimpleNamespace(principal="admin"), _stmt(DROP, "drop role"))
    with pytest.raises(RuntimeError):
        async with fence:
            raise RuntimeError("the gateway refused it")
    assert changes[1] == ("affect", ["cy", "di"])
    assert changes[-1] == ("publish",)


async def test_other_statements_and_a_new_role_are_not_fenced(store, changes):
    identity = SimpleNamespace(principal="admin")
    for stmt in (_stmt(None, "query"), _stmt(None), _stmt(CREATE, "create role")):
        async with await role_fence(identity, stmt):
            pass
    assert changes == []


def test_the_module_names_its_owner():
    assert "session_roles" in (worksheet_roles.__doc__ or "")
