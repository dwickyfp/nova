"""The first accountadmin (W5 step 4): created once with a temporary password
that only an owner-only file receives, refused while another holder exists,
and a rerun that changes nothing."""

from __future__ import annotations

import json
from contextlib import asynccontextmanager

import pytest

from app.modules.auth import first_admin as fa


class FakePolicies:
    def __init__(self):
        self.held = set()

    async def grant_by_name(self, scope, privilege, role, *, database=None):
        key = (scope, privilege, role, database)
        changed = key not in self.held
        self.held.add(key)
        return changed


class FakeStore:
    def __init__(self, users=None, fail_after_create=False):
        self.policies = FakePolicies()
        self.users = dict(users or {})
        self.created = []
        self.actors = []
        self.fail_after_create = fail_after_create

    def transaction(self, actor):
        store = self
        store.actors.append(actor)

        class Repo:
            async def user(self, name):
                u = store.users.get(name)
                return None if u is None else dict(u)

            async def accountadmin_holders(self):
                return sorted(n for n, u in store.users.items()
                              if "accountadmin" in u["roles"] and not u["locked"])

            async def create_user(self, name, *, roles, default_role, password,
                                  must_change_password):
                store.created.append((name, roles, default_role, password, must_change_password))
                store.pending = {name: {"roles": roles, "locked": False}}

            policies = store.policies

        @asynccontextmanager
        async def tx():
            store.pending = {}
            yield Repo()
            store.users.update(store.pending)  # committed only on success

        return tx()


@pytest.fixture(autouse=True)
def fake_policies(monkeypatch):
    monkeypatch.setattr(fa, "_policies", lambda users: users.policies)


ENGINE_GRANTS = ["USAGE to accountadmin", "CREATE SCHEMA to accountadmin",
                 "USAGE to ai_search", "CREATE SCHEMA to ai_search"]


async def test_the_first_admin_gets_a_temporary_password_in_an_owner_only_file(tmp_path):
    store = FakeStore()
    out = tmp_path / "first-admin.secret"
    row = await fa.create_first_admin("lakespace_admin", out, store.transaction, database="lake")
    assert row == {"user": "lakespace_admin", "status": "created", "password_file": str(out),
                   "database": "lake", "granted": ENGINE_GRANTS}
    assert store.policies.held == {
        ("database", privilege, role, "lake") for role, privilege in fa.ENGINE_DATABASE_GRANTS}
    [(name, roles, default, password, must_change)] = store.created
    assert (name, roles, default, must_change) == ("lakespace_admin", ["accountadmin"],
                                                   "accountadmin", True)
    assert out.read_text().strip() == password and len(password) >= 24
    assert out.stat().st_mode & 0o777 == 0o600
    assert store.actors[0].principal == "lakespace_admin"
    assert store.actors[0].active_role == "ACCOUNTADMIN"

    # A rerun changes nothing and writes no file.
    again = tmp_path / "again.secret"
    assert await fa.create_first_admin("lakespace_admin", again, store.transaction,
                                       database="lake") == {
        "user": "lakespace_admin", "status": "present", "database": "lake", "granted": []}
    assert len(store.created) == 1 and not again.exists()


async def test_a_rerun_adds_a_missing_grant_and_the_database_comes_from_settings(
    tmp_path, monkeypatch,
):
    from app.core.config import settings

    monkeypatch.setattr(settings, "LAKESPACE_ENGINE_DATABASE", "warehouse")
    store = FakeStore(users={"admin": {"roles": ["accountadmin"], "locked": False}})
    store.policies.held.add(("database", "USAGE", "accountadmin", "warehouse"))
    row = await fa.create_first_admin("admin", tmp_path / "x", store.transaction)
    assert row["status"] == "present" and row["database"] == "warehouse"
    assert row["granted"] == ENGINE_GRANTS[1:]
    assert not (tmp_path / "x").exists()


async def test_it_refuses_while_another_admin_exists_or_the_user_is_not_one(tmp_path):
    store = FakeStore(users={"boss": {"roles": ["accountadmin"], "locked": False},
                             "ana": {"roles": ["analyst"], "locked": False}})
    with pytest.raises(fa.FirstAdminRefused, match="already held .boss."):
        await fa.create_first_admin("lakespace_admin", tmp_path / "a", store.transaction)
    with pytest.raises(fa.FirstAdminRefused, match="ana exists without"):
        await fa.create_first_admin("ana", tmp_path / "b", store.transaction)
    locked = FakeStore(users={"old": {"roles": ["accountadmin"], "locked": True}})
    with pytest.raises(fa.FirstAdminRefused, match="old exists without"):
        await fa.create_first_admin("old", tmp_path / "c", locked.transaction)
    # A locked holder does not block a new first administrator.
    await fa.create_first_admin("lakespace_admin", tmp_path / "d", locked.transaction)
    for name in ("", " x", "a,b", "root"):
        with pytest.raises(fa.FirstAdminRefused, match="not a user name"):
            await fa.create_first_admin(name, tmp_path / "e", store.transaction)
    assert store.created == [] and not (tmp_path / "a").exists()


async def test_an_existing_file_is_never_overwritten(tmp_path):
    out = tmp_path / "taken"
    out.write_text("keep")
    store = FakeStore()
    with pytest.raises(fa.FirstAdminRefused, match="exists; name a new file"):
        await fa.create_first_admin("lakespace_admin", out, store.transaction)
    assert out.read_text() == "keep" and store.created == [] and store.users == {}


def test_the_command_prints_no_password(tmp_path, monkeypatch, capsys):
    store = FakeStore()

    async def with_store(run):
        return await run(store.transaction)

    monkeypatch.setattr(fa, "_with_store", with_store)
    out = tmp_path / "secret"
    assert fa.main(["--user", "lakespace_admin", "--password-out", str(out)]) == 0
    printed = capsys.readouterr()
    report = json.loads(printed.out)
    assert report["format"] == fa.REPORT_FORMAT and report["status"] == "created"
    password = out.read_text().strip()
    assert password not in printed.out and password not in printed.err
    assert fa.main(["--user", "root", "--password-out", str(tmp_path / "x")]) == 1


def test_a_generated_password_without_a_digit_is_drawn_again(monkeypatch):
    from app.modules.auth import first_admin
    from app.modules.auth.passwords import PasswordRefused, validate_new_password

    draws = iter(["a" * 32, "b-c_" * 8, "abc1" * 8])
    monkeypatch.setattr(first_admin.secrets, "token_urlsafe", lambda _n: next(draws))
    password = first_admin.generate_password()
    assert password == "abc1" * 8
    validate_new_password(password)
    with pytest.raises(PasswordRefused):
        validate_new_password("a" * 32)
