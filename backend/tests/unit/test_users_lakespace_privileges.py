"""Privileges on the Access pages over the LakeSpace engine (W5 R2).

The Access Control request shape is read with the LakeSpace meaning (catalog =
database, database = schema, object_name = object) and written as one
``GRANT`` or ``REVOKE`` with every name quoted; ``SHOW GRANTS TO ROLE`` rows
come back in the Access Control response shape, and a listed row sent back as a
revoke names the same grant. Both run in the caller's own engine session.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from app.core.exceptions import StarRocksError
from app.modules.access_control.security_context import SecurityContext
from app.modules.users import lakespace_roles
from app.modules.users.lakespace_roles import (
    LakeSpaceRoleAdmin,
    RoleAdminError,
    _privilege,
    privilege_statement,
)
from app.modules.users.schemas import RolePrivilegeChange

ACTOR = SecurityContext("alice", "securityadmin")


def change(**kw) -> RolePrivilegeChange:
    return RolePrivilegeChange(**{"privilege": "SELECT", "selector_mode": "specific", **kw})


@pytest.mark.parametrize(("grant", "body", "sql"), [
    (True, change(scope="TABLE", catalog="Sales", database="public", object_name="orders",
                  with_grant_option=True),
     'GRANT SELECT ON TABLE "sales"."public"."orders" TO ROLE "analyst" WITH GRANT OPTION'),
    (False, change(scope="DYNAMIC TABLE", catalog="sales", database="s", object_name="daily"),
     'REVOKE SELECT ON DYNAMIC TABLE "sales"."s"."daily" FROM ROLE "analyst"'),
    (True, change(scope="SYSTEM", privilege="create database"),
     'GRANT CREATE DATABASE ON ACCOUNT TO ROLE "analyst"'),
    (True, change(scope="CATALOG", catalog="sales", privilege="USAGE"),
     'GRANT USAGE ON DATABASE "sales" TO ROLE "analyst"'),
    (True, change(scope="DATABASE", catalog="sales", database="Mixed Case", privilege="usage"),
     'GRANT USAGE ON SCHEMA "sales"."Mixed Case" TO ROLE "analyst"'),
    (True, change(scope="FUTURE TABLE", catalog="sales", database="public"),
     'GRANT SELECT ON FUTURE TABLES IN SCHEMA "sales"."public" TO ROLE "analyst"'),
    (False, change(scope="ALL VIEW", catalog="sales"),
     'REVOKE SELECT ON ALL VIEWS IN DATABASE "sales" FROM ROLE "analyst"'),
    (True, change(scope="TABLE", catalog="sales", database="public",
                  object_name='x"; DROP TABLE t; --'),
     'GRANT SELECT ON TABLE "sales"."public"."x""; DROP TABLE t; --" TO ROLE "analyst"'),
])
def test_a_request_is_one_quoted_statement(grant, body, sql) -> None:
    assert privilege_statement(grant, "Analyst", body) == sql


@pytest.mark.parametrize("body", [
    change(scope="TABLE", privilege="SELECT; DROP", catalog="d", database="s", object_name="t"),
    change(scope="TABLE", database="public", object_name="orders"),  # no catalog
    change(scope="MATERIALIZED VIEW", catalog="d", database="s", object_name="v"),
    change(scope="TABLE", selector_mode="all_in_database", catalog="d", database="s"),
])
def test_requests_lakespace_cannot_express_are_refused(body) -> None:
    with pytest.raises(RoleAdminError):
        privilege_statement(True, "analyst", body)


def test_all_and_future_scopes_name_a_database_and_no_object() -> None:
    with pytest.raises(ValidationError):
        change(scope="ALL TABLE")
    with pytest.raises(ValidationError):
        change(scope="FUTURE TABLE", catalog="d", object_name="t")
    with pytest.raises(ValidationError):
        change(scope="ALL TABLE", catalog="d", selector_mode="all_databases")


ROWS = [
    {"privilege": "SELECT", "granted_on": "table", "database": "sales", "schema": "public",
     "name": "orders", "grant_option": True, "grantee": "analyst"},
    {"privilege": "OPERATE", "granted_on": "dynamic_table", "database": "sales",
     "schema": "s", "name": "daily", "grant_option": False, "grantee": "analyst"},
    {"privilege": "INSERT", "granted_on": "future table", "database": "sales",
     "schema": "public", "name": None, "grant_option": False, "grantee": "analyst"},
    {"privilege": "SELECT", "granted_on": "all view", "database": "sales", "schema": None,
     "name": None, "grant_option": False, "grantee": "analyst"},
    {"privilege": "USAGE", "granted_on": "schema", "database": "sales", "schema": "public",
     "name": None, "grant_option": False, "grantee": "analyst"},
    {"privilege": "USAGE", "granted_on": "database", "database": "sales", "schema": None,
     "name": None, "grant_option": False, "grantee": "analyst"},
    {"privilege": "MONITOR", "granted_on": "account", "database": None, "schema": None,
     "name": None, "grant_option": False, "grantee": "analyst"},
]
REVOKES = [
    'REVOKE SELECT ON TABLE "sales"."public"."orders" FROM ROLE "analyst"',
    'REVOKE OPERATE ON DYNAMIC TABLE "sales"."s"."daily" FROM ROLE "analyst"',
    'REVOKE INSERT ON FUTURE TABLES IN SCHEMA "sales"."public" FROM ROLE "analyst"',
    'REVOKE SELECT ON ALL VIEWS IN DATABASE "sales" FROM ROLE "analyst"',
    'REVOKE USAGE ON SCHEMA "sales"."public" FROM ROLE "analyst"',
    'REVOKE USAGE ON DATABASE "sales" FROM ROLE "analyst"',
    'REVOKE MONITOR ON ACCOUNT FROM ROLE "analyst"',
]


def test_a_listed_row_sent_back_revokes_the_same_grant() -> None:
    listed = [_privilege(row) for row in ROWS]
    assert set(listed[0]) == {
        "GRANTEE", "OBJECT_CATALOG", "OBJECT_DATABASE", "OBJECT_NAME", "OBJECT_TYPE",
        "PRIVILEGE_TYPE", "IS_GRANTABLE", "POLICY_NAME", "AUTHORIZATION_PROVIDER"}
    assert [p["OBJECT_TYPE"] for p in listed] == [
        "TABLE", "DYNAMIC TABLE", "FUTURE TABLE", "ALL VIEW", "DATABASE", "CATALOG", "SYSTEM"]
    assert listed[0]["IS_GRANTABLE"] == "YES"
    for p, sql in zip(listed, REVOKES, strict=True):
        # As the role page sends a listed privilege back to revoke it.
        body = RolePrivilegeChange(
            privilege=p["PRIVILEGE_TYPE"], scope=p["OBJECT_TYPE"] or "TABLE",
            selector_mode="specific", catalog=p["OBJECT_CATALOG"] or None,
            database=p["OBJECT_DATABASE"] or None, object_name=p["OBJECT_NAME"] or None,
        )
        assert privilege_statement(False, p["GRANTEE"], body) == sql


class _Session:
    """The caller's engine session: records statements, answers SHOW GRANTS."""

    def __init__(self, ran: list, fail: Exception | None) -> None:
        self.ran, self.fail = ran, fail

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self, dicts: bool = False):
        return self

    async def execute(self, sql: str) -> None:
        if self.fail is not None:
            raise self.fail
        self.ran.append(sql)

    async def fetchall(self):
        return ROWS[:1]


@pytest.fixture
def engine(monkeypatch):
    state = SimpleNamespace(ran=[], callers=[], fail=None)

    def connect_as_caller(user, password, *, identity):
        state.callers.append((user, password, identity))
        return _Session(state.ran, state.fail)

    import app.sql_frontend.engine as engines
    monkeypatch.setattr(engines, "current_engine",
                        lambda: SimpleNamespace(connect_as_caller=connect_as_caller))
    return state


async def test_privileges_run_in_the_callers_engine_session(engine) -> None:
    admin = LakeSpaceRoleAdmin()
    listed = await admin.privileges(ACTOR, "Analyst")
    assert listed == [_privilege(ROWS[0])]
    sql = await admin.change_privilege(
        ACTOR, "analyst", change(scope="CATALOG", catalog="sales", privilege="USAGE"),
        grant=True)
    assert engine.ran == ['SHOW GRANTS TO ROLE "analyst"', sql]
    assert engine.callers == [("alice", "", ACTOR)] * 2


async def test_engine_refusals_and_accountadmin(engine) -> None:
    admin = LakeSpaceRoleAdmin()
    with pytest.raises(PermissionError):
        await admin.change_privilege(ACTOR, "ACCOUNTADMIN", change(scope="SYSTEM"), grant=False)
    assert engine.callers == []
    engine.fail = StarRocksError(
        "SQL error: the active role cannot change these privileges "
        "(LAKESPACE_PERMISSION_DENIED, SQLSTATE 42501)")
    with pytest.raises(PermissionError):
        await admin.change_privilege(ACTOR, "analyst", change(scope="SYSTEM"), grant=True)
    engine.fail = StarRocksError("SQL error: table does not exist (LAKESPACE_OBJECT_NOT_FOUND)")
    with pytest.raises(RoleAdminError):
        await admin.privileges(ACTOR, "analyst")
    unavailable = StarRocksError("SQL error: gateway unreachable", overloaded=True)
    engine.fail = unavailable
    with pytest.raises(StarRocksError) as kept:
        await admin.privileges(ACTOR, "analyst")
    assert kept.value is unavailable
    assert lakespace_roles._PROTECTED == "accountadmin"
