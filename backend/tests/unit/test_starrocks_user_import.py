"""StarRocks users into the PG user store (W5 R5, ADR-003 D3.6): the plan maps
or holds each user, apply only creates and never moves a password, verify
compares the store with the export, and reports carry no credential."""

from __future__ import annotations

import json
from contextlib import asynccontextmanager

import pytest

from app.core.metadata_db import MetadataPermissionDenied
from app.modules.access_control.security_context import SecurityContext
from app.modules.auth import starrocks_import as imp

ADMIN = SecurityContext("alice_admin", "ACCOUNTADMIN", session_id="s")


def user(name, roles, defaults=(), host="%"):
    return {"user": name, "host": host, "roles": list(roles), "default_roles": list(defaults)}


def statuses(planned):
    return {p.source: (p.status, [f.code for f in p.findings]) for p in planned}


def test_the_plan_maps_roles_and_one_default_role_or_holds_the_user():
    planned = imp.plan(
        [
            user("root", ["root"]),
            user("ana", ["Analyst", "public"], ["ANALYST"]),
            user("solo", ["reader"]),
            user("boss", ["ACCOUNTADMIN", "db_admin"], ["accountadmin"]),
            user("multi", ["a", "b"], ["a", "b"]),
            user("none", ["a", "b"]),
            user("sys", ["cluster_admin"]),
            user("twin", ["a"], host="10.0.0.1"),
            user("twin", ["a"], host="%"),
            user("far", ["a"], host="10.0.0.2"),
            user("bad", ["all"]),
        ],
        {},
    )
    assert statuses(planned) == {
        "root@%": ("skipped", []),
        "ana@%": ("ready", []),
        "solo@%": ("ready", []),
        "boss@%": ("ready", []),
        "multi@%": ("held", ["default_role_ambiguous"]),
        "none@%": ("held", ["default_role_missing"]),
        "sys@%": ("held", ["no_role"]),
        "twin@10.0.0.1": ("held", ["host_collision"]),
        "twin@%": ("held", ["host_collision"]),
        "far@10.0.0.2": ("ready", []),
        "bad@%": ("held", ["invalid_role"]),
    }
    by = {p.source: p for p in planned}
    assert by["ana@%"].roles == ["analyst", "public"] and by["ana@%"].default_role == "analyst"
    assert by["solo@%"].default_role == "reader"
    assert [i.code for i in by["solo@%"].info] == ["default_role_inferred"]
    # StarRocks' own administration roles are dropped, never carried over.
    assert by["boss@%"].roles == ["accountadmin"]
    assert [i.code for i in by["boss@%"].info] == ["system_role_dropped"]
    assert [i.code for i in by["far@10.0.0.2"].info] == ["host_dropped", "default_role_inferred"]


def test_service_principals_are_skipped_not_imported():
    users = [user("nova_task_worker", ["nova_task_worker_role"]),
             user("Nova_Stream_Writer", ["nova_stream_writer_role"]), user("ana", ["analyst"])]
    planned = imp.plan(users, {}, ["nova_task_worker", "nova_stream_writer", ""])
    assert statuses(planned) == {
        "nova_task_worker@%": ("skipped", []),
        "Nova_Stream_Writer@%": ("skipped", []),
        "ana@%": ("ready", []),
    }
    assert [i.code for i in planned[0].info] == ["service_principal"]
    # Without the names they are ordinary users.
    assert statuses(imp.plan(users, {}))["nova_task_worker@%"] == ("ready", [])


def test_the_command_skips_the_configured_service_accounts(tmp_path, capsys, monkeypatch):
    from app.core.config import settings

    path = tmp_path / "users.json"
    path.write_text(json.dumps({"format": imp.EXPORT_FORMAT, "users": [
        user("svc_task", ["r"]), user("svc_stream", ["r"]), user("ana", ["r"])]}))
    monkeypatch.setattr(settings, "WORKER_IMPERSONATION_USER", "svc_task")
    monkeypatch.setattr(settings, "STREAM_WRITER_USER", "svc_stream")
    assert imp.main(["plan", "--export", str(path)]) == 0
    assert json.loads(capsys.readouterr().out)["counts"] == {"ready": 1, "skipped": 2}
    # Named on the command line, only those are skipped.
    assert imp.main(["plan", "--export", str(path), "--service-principal", "svc_task"]) == 0
    assert json.loads(capsys.readouterr().out)["counts"] == {"ready": 2, "skipped": 1}


def test_an_owner_choice_settles_an_ambiguous_default_and_must_be_granted():
    users = [user("multi", ["a", "b"], ["a", "b"]), user("other", ["a", "b"])]
    planned = imp.plan(users, {"multi": "B", "other": "c"})
    assert planned[0].status == "ready" and planned[0].default_role == "b"
    assert statuses(planned)["other@%"] == ("held", ["default_role_not_held"])


class FakeStore:
    """The user store's calls the import makes, with its refusals."""

    def __init__(self, users=None, refuse=(), roles=("accountadmin", "analyst", "public",
                                                       "reader", "a", "b")):
        self.users = dict(users or {})
        self.refuse = set(refuse)
        self.roles = set(roles)
        self.created = []

    def transaction(self, actor):
        store = self

        class Repo:
            async def known_roles(self):
                return set(store.roles)

            async def user(self, name):
                u = store.users.get(name)
                return None if u is None else dict(u)

            async def create_user(self, name, *, roles, default_role, password,
                                  must_change_password):
                if name in store.refuse:
                    raise MetadataPermissionDenied()
                assert actor is ADMIN
                store.created.append((name, password, must_change_password))
                store.users[name] = {
                    "roles": sorted(roles), "default_role": default_role,
                    "has_password": password is not None, "locked": False,
                }

        @asynccontextmanager
        async def tx():
            yield Repo()

        return tx()


async def test_apply_creates_users_without_a_password_and_never_changes_one():
    store = FakeStore(users={
        "boss": {"roles": ["accountadmin"], "default_role": "accountadmin", "has_password": True},
        "ana": {"roles": ["analyst"], "default_role": "analyst", "has_password": False},
    }, refuse={"denied"})
    planned = imp.plan(
        [
            user("ana", ["analyst", "public"], ["analyst"]),  # exists, differs
            user("boss", ["ACCOUNTADMIN"], ["ACCOUNTADMIN"]),  # exists, same
            user("new", ["reader"]),
            user("denied", ["reader"]),
            user("multi", ["a", "b"], ["a", "b"]),
        ],
        {},
    )
    rows = await imp.apply(planned, store.transaction, ADMIN)
    result, ok = imp.report("apply", rows)
    assert not ok and result["result"] == "NOT_APPLIED"
    status = {r["user"]: r["status"] for r in rows}
    assert status == {"ana": "mismatch", "boss": "present", "new": "created",
                      "denied": "error", "multi": "held"}
    # Created without a password and with a forced change; nothing else touched.
    assert store.created == [("new", None, True)]
    assert store.users["ana"]["roles"] == ["analyst"]
    assert store.users["boss"]["has_password"] is True
    ana = next(r for r in rows if r["user"] == "ana")
    assert [f["code"] for f in ana["findings"]] == ["roles_differ"]
    assert next(r for r in rows if r["user"] == "denied")["error"] == "MetadataPermissionDenied"
    assert result["accountadmin_holders"] == ["boss"]


async def test_a_role_the_policy_store_lacks_holds_a_new_user_only():
    # The role migration plan creates roles; the import never does. A stored user is
    # still compared, whatever roles the store has.
    store = FakeStore(users={
        "ana": {"roles": ["ghost"], "default_role": "ghost", "has_password": False},
    }, roles=("accountadmin", "analyst"))
    planned = imp.plan(
        [user("new", ["analyst", "ghost", "spirit"], ["analyst"]), user("ana", ["ghost"]),
         user("fine", ["analyst"])],
        {},
    )
    rows = await imp.apply(planned, store.transaction, ADMIN)
    result, ok = imp.report("apply", rows)
    assert not ok and result["counts"] == {"created": 1, "held": 1, "present": 1}
    held = next(r for r in rows if r["user"] == "new")
    assert held["status"] == "held"
    assert [f["code"] for f in held["findings"]] == ["role_not_in_store"]
    assert "ghost, spirit" in held["findings"][0]["detail"]
    assert store.created == [("fine", None, True)]


async def test_a_rerun_creates_nothing_and_verify_compares_with_the_export():
    store = FakeStore()
    planned = imp.plan([user("root", ["root"]), user("new", ["reader"]),
                        user("two", ["a", "b"], ["b"])], {})
    first, ok = imp.report("apply", await imp.apply(planned, store.transaction, ADMIN))
    assert ok and first["result"] == "APPLIED"
    again, ok = imp.report("apply", await imp.apply(planned, store.transaction, ADMIN))
    assert ok and again["counts"] == {"present": 2, "skipped": 1}
    assert len(store.created) == 2

    verified, ok = imp.report("verify", await imp.verify(planned, store.transaction, ADMIN))
    assert ok and verified["result"] == "VERIFIED"

    # A password set later is noted; a changed role or a missing user is not verified.
    store.users["new"]["has_password"] = True
    rows = await imp.verify(planned, store.transaction, ADMIN)
    new = next(r for r in rows if r["user"] == "new")
    assert new["status"] == "verified"
    assert [i["code"] for i in new["info"]] == ["default_role_inferred", "password_set"]

    store.users["two"]["default_role"] = "a"
    del store.users["new"]
    rows = await imp.verify(planned, store.transaction, ADMIN)
    result, ok = imp.report("verify", rows)
    assert not ok and result["result"] == "NOT_VERIFIED"
    assert {r["user"]: r["status"] for r in rows} == {
        "root": "skipped", "new": "missing", "two": "mismatch",
    }


async def test_the_actor_must_be_a_stored_unlocked_accountadmin():
    for stored in (None, {"roles": ["analyst"], "locked": False},
                   {"roles": ["accountadmin"], "locked": True}):
        store = FakeStore(users={} if stored is None else {"alice_admin": stored})
        with pytest.raises(imp.ImportRefused, match="must be an unlocked user"):
            await imp.check_actor(store.transaction, ADMIN)
    store = FakeStore(users={"alice_admin": {"roles": ["accountadmin"], "locked": False}})
    await imp.check_actor(store.transaction, ADMIN)


async def test_the_export_holds_names_and_roles_only(tmp_path):
    async def list_users():
        return [{
            "username": "ana", "host": "%", "identity": "'ana'@'%'",
            "roles": ["public", "analyst"], "default_roles": ["analyst"],
            "auth_plugin": "MYSQL_NATIVE_PASSWORD", "password_enabled": True,
            "properties": {"max_user_connections": "100"}, "last_login": "x",
        }]

    data = await imp.export_users(list_users)
    assert data == {"format": imp.EXPORT_FORMAT, "users": [
        {"user": "ana", "host": "%", "roles": ["analyst", "public"],
         "default_roles": ["analyst"]},
    ]}
    path = tmp_path / "users.json"
    path.write_text(json.dumps(data))
    assert imp.read_export(path) == data["users"]


def test_inputs_that_are_not_users_files_are_refused(tmp_path, capsys):
    path = tmp_path / "users.json"
    for body, wants in [
        ("{", "JSONDecodeError"),
        (json.dumps({"format": "other", "users": []}), "not a lakespace-starrocks-users/1"),
        (json.dumps({"format": imp.EXPORT_FORMAT, "users": [{"user": 1}]}), "entry 0"),
    ]:
        path.write_text(body)
        assert imp.main(["plan", "--export", str(path)]) == 1
        assert wants in capsys.readouterr().err
    bad = tmp_path / "defaults.json"
    bad.write_text(json.dumps({"ana": ["a"]}))
    path.write_text(json.dumps({"format": imp.EXPORT_FORMAT, "users": []}))
    assert imp.main(["plan", "--export", str(path), "--default-roles", str(bad)]) == 1


def test_plan_prints_a_report_and_exits_by_its_result(tmp_path, capsys):
    path = tmp_path / "users.json"
    path.write_text(json.dumps({"format": imp.EXPORT_FORMAT, "users": [
        user("ana", ["analyst"]), user("multi", ["a", "b"], ["a", "b"]),
    ]}))
    assert imp.main(["plan", "--export", str(path)]) == 2
    result = json.loads(capsys.readouterr().out)
    assert result["format"] == imp.REPORT_FORMAT and result["result"] == "NOT_READY"
    assert result["counts"] == {"held": 1, "ready": 1}
    defaults = tmp_path / "defaults.json"
    defaults.write_text(json.dumps({"multi": "a"}))
    assert imp.main(["plan", "--export", str(path), "--default-roles", str(defaults)]) == 0
    assert json.loads(capsys.readouterr().out)["result"] == "READY"


class FakeStarRocks:
    """Root connections: one for the user and role listing, then one per user."""

    def __init__(self, users, edges, activated):
        self.users, self.edges, self.activated = users, edges, activated
        self.statements = []
        self.closed = 0

    async def connect(self):
        fake = self

        class Cursor:
            def __init__(self):
                self.rows = []
                self.user = None

            async def __aenter__(self):
                return self

            async def __aexit__(self, *exc):
                return False

            async def execute(self, sql):
                fake.statements.append(sql)
                if sql == "SHOW USERS":
                    self.rows = [{"User": u} for u in fake.users]
                elif sql.startswith("SELECT FROM_ROLE"):
                    self.rows = [{"FROM_ROLE": r, "TO_USER": u} for r, u in fake.edges]
                elif sql.startswith("EXECUTE AS "):
                    self.user = sql.removeprefix("EXECUTE AS ").removesuffix(" WITH NO REVERT")
                elif sql == "SELECT CURRENT_ROLE()":
                    self.rows = [(fake.activated[self.user],)]

            async def fetchall(self):
                return self.rows

            async def fetchone(self):
                return self.rows[0]

        class Connection:
            def cursor(self, *args):
                return Cursor()

            def close(self):
                fake.closed += 1

        return Connection()


async def test_the_export_reads_default_roles_from_starrocks_without_metadata(monkeypatch):
    from app.modules.users import service as users

    def no_metadata(*args, **kwargs):
        raise AssertionError("the export must not read LakeSpace metadata")

    starrocks = FakeStarRocks(
        users=["'root'@'%'", "'alice'@'%'", "'bob'@'%'", "'svc'@'10.0.0.1'"],
        edges=[("root", "'root'@'%'"), ("finance", "'alice'@'%'"),
               ("marketing", "'alice'@'%'"), ("analyst", "'bob'@'%'"),
               ("reader", "'svc'@'10.0.0.1'")],
        activated={"'root'@'%'": "root", "'alice'@'%'": "marketing, finance",
                   "'bob'@'%'": "NONE", "'svc'@'10.0.0.1'": "reader"},
    )
    monkeypatch.setattr(users, "scoped_transaction", no_metadata)
    monkeypatch.setattr(users.UserService, "_root_connect", staticmethod(starrocks.connect))

    data = await imp.export_users(users.UserService().list_identities)
    assert data["users"] == [
        {"user": "root", "host": "%", "roles": ["root"], "default_roles": ["root"]},
        {"user": "alice", "host": "%", "roles": ["finance", "marketing"],
         "default_roles": ["finance", "marketing"]},
        {"user": "bob", "host": "%", "roles": ["analyst"], "default_roles": []},
        {"user": "svc", "host": "10.0.0.1", "roles": ["reader"], "default_roles": ["reader"]},
    ]
    # One connection lists, then one per user becomes that user and is closed.
    assert starrocks.closed == 5
    assert "EXECUTE AS 'svc'@'10.0.0.1' WITH NO REVERT" in starrocks.statements


async def test_the_export_fails_when_a_users_roles_cannot_be_read(monkeypatch):
    from app.modules.users import service as users

    starrocks = FakeStarRocks(users=["'ana'@'%'"], edges=[], activated={})
    monkeypatch.setattr(users.UserService, "_root_connect", staticmethod(starrocks.connect))
    with pytest.raises(KeyError):
        await imp.export_users(users.UserService().list_identities)
    assert starrocks.closed == 2


def test_the_export_file_is_owner_only_from_creation(tmp_path, monkeypatch, capsys):
    from app.modules.users import service as users

    async def identities(self):
        return [{"username": "ana", "host": "%", "roles": ["a"], "default_roles": ["a"]}]

    monkeypatch.setattr(users.UserService, "list_identities", identities)
    out = tmp_path / "users.json"
    assert imp.main(["export", "--out", str(out)]) == 0
    assert out.stat().st_mode & 0o777 == 0o600
    assert json.loads(out.read_text())["users"][0]["user"] == "ana"
    assert json.loads(capsys.readouterr().out)["result"] == "EXPORTED"
