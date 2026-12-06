"""The object browser tree types relations in two statements per database."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager

import asyncmy.errors
import pytest

from app.core import database
from app.modules.objects import repository as repo_module
from app.modules.objects.repository import ObjectRepository

RELATIONS = {
    "sales": [("orders", "BASE TABLE"), ("v_orders", "VIEW"), ("mv_daily", "VIEW")],
    "empty": [],
}
MVS = {"sales": [(1, "sales", "mv_daily")]}


class Cursor:
    def __init__(self, log, opened):
        self.log = log
        self.description = None
        self._rows = []
        opened.append(self)

    async def execute(self, sql):
        self.log.append(sql)
        await asyncio.sleep(0)
        if sql.startswith("SET ROLE"):
            return
        name = sql.split("`")[1]
        if name not in RELATIONS:
            raise asyncmy.errors.OperationalError(5501, f"Unknown database '{name}'.")
        if sql.startswith("SHOW FULL TABLES"):
            self.description = [("Tables_in",), ("Table_type",)]
            self._rows = RELATIONS[name]
        else:
            self.description = [("id",), ("database_name",), ("name",)]
            self._rows = MVS.get(name, [])

    async def fetchall(self):
        return self._rows


@pytest.fixture
def engine(monkeypatch):
    log: list[str] = []
    opened: list[Cursor] = []

    @asynccontextmanager
    async def cursor(self, *, username, encrypted_password, role=None):
        cur = Cursor(log, opened)
        if role:
            await cur.execute(f"SET ROLE {role}")
        yield cur

    monkeypatch.setattr(ObjectRepository, "_user_cursor", cursor)
    return log, opened


async def test_relations_are_typed_without_a_statement_per_table(engine):
    log, _ = engine
    types = await ObjectRepository().list_table_types(
        "sales", username="u", encrypted_password="e", role="ANALYST",
    )
    assert [t["name"] for t in types["tables"]] == ["orders"]
    assert [v["name"] for v in types["views"]] == ["v_orders"]
    assert [m["name"] for m in types["materialized_views"]] == ["mv_daily"]
    assert log == ["SET ROLE ANALYST", "SHOW FULL TABLES FROM `sales`",
                   "SHOW MATERIALIZED VIEWS FROM `sales`"]


async def test_many_databases_share_a_few_connections_with_the_role(engine):
    log, opened = engine
    names = ["sales", "empty", "dropped_meanwhile"] * 4
    found = await ObjectRepository().table_types_by_database(
        names, username="u", encrypted_password="e", role="ANALYST", connections=3,
    )
    assert len(opened) == 3
    assert log.count("SET ROLE ANALYST") == 3
    assert found["dropped_meanwhile"] == {"tables": [], "views": [], "materialized_views": []}
    assert len(found["sales"]["tables"]) == 1


async def test_other_engine_failures_propagate(engine, monkeypatch):
    async def broken(cur, database):
        raise asyncmy.errors.OperationalError(2013, "Lost connection")

    monkeypatch.setattr(ObjectRepository, "_table_types", staticmethod(broken))
    with pytest.raises(asyncmy.errors.OperationalError):
        await ObjectRepository().table_types_by_database(
            ["sales"], username="u", encrypted_password="e",
        )


async def test_an_unsafe_role_is_refused_before_any_statement(monkeypatch):
    from app.common.identifiers import InvalidIdentifierError

    statements: list[str] = []

    class Conn:
        def cursor(self):
            return self

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def execute(self, sql):
            statements.append(sql)

    monkeypatch.setattr(repo_module, "session_password", lambda value: "pw")
    monkeypatch.setattr(database.db, "user_conn", lambda username, password: Conn())
    with pytest.raises(InvalidIdentifierError):
        await ObjectRepository().list_table_types(
            "sales", username="u", encrypted_password="e", role="ANALYST; DROP",
        )
    assert statements == []


# ── On the gateway engine ─────────────────────────────────────


class _Table:
    def __init__(self, database: str, schema: str, name: str, table_type: str) -> None:
        self.database, self.schema, self.name, self.table_type = (
            database, schema, name, table_type
        )


class _Caller:
    def __init__(self, tables, *, unreachable: bool = False) -> None:
        self._tables = tables
        self.unreachable = unreachable

    async def tables(self):
        return self._tables


def _on_gateway(monkeypatch, caller: _Caller) -> list[dict]:
    from app.modules.objects import service as service_module

    opened: list[dict] = []

    @asynccontextmanager
    async def metadata(user):
        opened.append(user)
        yield caller

    monkeypatch.setattr(service_module, "on_gateway", lambda: True)
    monkeypatch.setattr(service_module, "caller_metadata", metadata)
    return opened


USER = {"username": "alice", "active_role": "analyst", "session_id": "sid"}


async def test_on_the_gateway_the_tree_counts_what_the_callers_session_lists(monkeypatch):
    from app.modules.objects.service import ObjectService

    opened = _on_gateway(monkeypatch, _Caller([
        _Table("sales", "public", "orders", "TABLE"),
        _Table("sales", "q1", "lines", "TABLE"),
        _Table("sales", "public", "v_orders", "VIEW"),
        _Table("hr", "public", "emp", "TABLE"),
    ]))
    tree = await ObjectService().browse_tree(
        username="alice", encrypted_password="", user=USER
    )
    assert tree == [
        {"name": "hr", "table_count": 1, "view_count": 0, "mv_count": 0, "total_objects": 1},
        {"name": "sales", "table_count": 2, "view_count": 1, "mv_count": 0,
         "total_objects": 3},
    ]
    assert opened == [USER]  # the caller's own session, nothing else


async def test_on_the_gateway_another_role_is_refused_not_switched(monkeypatch):
    from app.core.exceptions import InsufficientRoleError
    from app.modules.objects.service import ObjectService

    opened = _on_gateway(monkeypatch, _Caller([]))
    with pytest.raises(InsufficientRoleError):
        await ObjectService().browse_tree(
            username="alice", encrypted_password="", role="admin", user=USER
        )
    with pytest.raises(InsufficientRoleError):
        await ObjectService().browse_tree(username="alice", encrypted_password="")
    assert opened == []


async def test_on_the_gateway_an_unreachable_listing_is_an_error_not_an_empty_tree(
    monkeypatch,
):
    from app.core.exceptions import StarRocksError
    from app.modules.objects.service import ObjectService

    _on_gateway(monkeypatch, _Caller([], unreachable=True))
    with pytest.raises(StarRocksError) as failed:
        await ObjectService().browse_tree(username="alice", encrypted_password="", user=USER)
    assert failed.value.status_code == 503


async def test_on_the_gateway_starrocks_metadata_statements_are_never_sent(monkeypatch):
    from app.core.exceptions import LakeSpaceException

    class IdentityEngine:
        signs_in_by_identity = True

        def connect_as_caller(self, *args, **kwargs):
            raise AssertionError("no session is opened")

    monkeypatch.setattr(repo_module, "current_engine", lambda: IdentityEngine())
    repo = ObjectRepository()
    with pytest.raises(LakeSpaceException) as refused:
        await repo.list_databases(username="alice", encrypted_password="")
    assert refused.value.status_code == 501
    with pytest.raises(LakeSpaceException):
        await repo.list_table_types("sales", username="alice", encrypted_password="")
    for detail in (repo.get_table_detail, repo.get_view_detail):
        with pytest.raises(LakeSpaceException):  # not read as a missing object
            await detail("sales", "orders", username="alice", encrypted_password="")
