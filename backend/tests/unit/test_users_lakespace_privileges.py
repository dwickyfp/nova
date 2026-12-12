"""Privileges on the Access pages over the LakeSpace engine (W5 R2).

The Access Control request shape is read with the LakeSpace meaning (catalog =
database, database = schema, object_name = object) and written as one
``GRANT`` or ``REVOKE`` with every name quoted; ``SHOW GRANTS TO ROLE`` rows
come back in the Access Control response shape, and a listed row sent back as a
revoke names the same grant. Both run in the caller's own engine session.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID

import pytest
from pydantic import ValidationError

from app.core.exceptions import StarRocksError
from app.modules.access_control.policy_store import Snapshot, StoreGrant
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
    # Grants on single models come from the store (tests below), not the engine.
    monkeypatch.setattr(LakeSpaceRoleAdmin, "_model_privileges",
                        staticmethod(AsyncMock(return_value=[])))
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


# ── Grants on one model (decision B): written to the store by model ID ──

CHURN = "6f1c1d1e-0000-4000-8000-000000000001"
OTHER_CHURN = "6f1c1d1e-0000-4000-8000-000000000002"
MODELS = [
    {"model_id": CHURN, "model_name": "churn", "created_by": "ana",
     "database_name": "sales", "schema_name": None, "tenant_name": "default"},
    {"model_id": OTHER_CHURN, "model_name": "churn", "created_by": "bo",
     "database_name": "sales", "schema_name": None, "tenant_name": "default"},
    {"model_id": "imported-7", "model_name": "legacy", "created_by": "ana",
     "database_name": "sales", "schema_name": None, "tenant_name": "default"},
]


@pytest.fixture
def model_store(monkeypatch):
    """The store and the ML registry in one administrator transaction."""
    state = SimpleNamespace(models=list(MODELS), grants=[], changes=[], transactions=[])

    class Policy:
        def __init__(self, connection, actor):
            self.actor = actor

        async def grants(self):
            return Snapshot(revision=4, grants=tuple(state.grants))

        async def grant_on_object(self, object_id, kind, privilege, role, *, grant_option=False):
            state.changes.append(("grant", object_id, kind, privilege, role, grant_option))
            return True

        async def revoke_on_object(self, object_id, privilege, role, *, grant_option_only=False):
            state.changes.append(("revoke", object_id, privilege, role))
            return True

    class Registry:
        def __init__(self, connection, actor):
            pass

        async def models_matching(self, reference, *, database, schema):
            exact = [m for m in state.models if m["model_id"] == reference]
            return exact or [m for m in state.models if m["model_name"] == reference
                             and m["database_name"] == database
                             and (schema is None or m["schema_name"] == schema)]

        async def models_by_id(self, ids):
            return [m for m in state.models if m["model_id"] in ids]

    class Database:
        @asynccontextmanager
        async def transaction(self, actor, read_only=False):
            state.transactions.append((actor, read_only))
            yield object()

    monkeypatch.setattr(lakespace_roles, "LakeSpacePolicyRepository", Policy)
    monkeypatch.setattr(lakespace_roles, "MLMetadataRepository", Registry)
    monkeypatch.setattr(lakespace_roles, "metadata_db", lambda: Database())
    return state


def _model_change(**kw) -> RolePrivilegeChange:
    return change(**{"scope": "MODEL", "privilege": "USAGE", "catalog": "sales", **kw})


def test_a_model_grant_names_a_model_and_takes_no_other_mode() -> None:
    with pytest.raises(ValidationError):
        change(scope="MODEL", catalog="sales")  # no model
    with pytest.raises(ValidationError):
        change(scope="MODEL", object_name="churn", selector_mode="all_in_database")


async def test_usage_on_one_model_is_written_to_the_store_by_its_id(model_store) -> None:
    sql = await LakeSpaceRoleAdmin().change_privilege(
        ACTOR, "Analyst", _model_change(object_name=CHURN), grant=True)
    assert model_store.changes == [("grant", UUID(CHURN), "model", "USAGE", "analyst", False)]
    assert sql == 'GRANT USAGE ON MODEL "sales"."churn" TO ROLE "analyst"'
    # In the administrator's own transaction, which the store checks again.
    assert model_store.transactions == [(ACTOR, False)]


async def test_a_name_two_owners_use_is_refused_and_an_unknown_one_too(model_store) -> None:
    admin = LakeSpaceRoleAdmin()
    with pytest.raises(RoleAdminError, match="by its ID"):
        await admin.change_privilege(ACTOR, "analyst", _model_change(object_name="churn"),
                                     grant=True)
    with pytest.raises(RoleAdminError, match="does not exist"):
        await admin.change_privilege(ACTOR, "analyst", _model_change(object_name="nothing"),
                                     grant=True)
    with pytest.raises(RoleAdminError, match="USAGE"):
        await admin.change_privilege(
            ACTOR, "analyst", _model_change(object_name=CHURN, privilege="SELECT"), grant=True)
    # An imported model without a UUID cannot be granted.
    with pytest.raises(RoleAdminError, match="imported"):
        await admin.change_privilege(ACTOR, "analyst", _model_change(object_name="legacy"),
                                     grant=True)
    assert model_store.changes == []


async def test_accountadmin_receives_and_loses_nothing_here(model_store) -> None:
    with pytest.raises(PermissionError):
        await LakeSpaceRoleAdmin().change_privilege(
            ACTOR, "ACCOUNTADMIN", _model_change(object_name=CHURN), grant=True)
    assert model_store.changes == [] and model_store.transactions == []


async def test_a_listed_model_grant_sent_back_revokes_the_one_the_role_holds(model_store) -> None:
    model_store.grants = [
        StoreGrant(scope="object", privilege="USAGE", grantee_role="analyst", grant_option=False,
                   object_id=UUID(OTHER_CHURN), object_kind="model"),
        # Another role's grant and a grant on a model that is gone are not listed.
        StoreGrant(scope="object", privilege="USAGE", grantee_role="steward", grant_option=False,
                   object_id=UUID(CHURN), object_kind="model"),
        StoreGrant(scope="object", privilege="USAGE", grantee_role="analyst", grant_option=True,
                   object_id=UUID("6f1c1d1e-0000-4000-8000-0000000000ff"), object_kind="model"),
    ]
    admin = LakeSpaceRoleAdmin()
    [listed] = await admin._model_privileges(ACTOR, "analyst")
    assert listed["OBJECT_TYPE"] == "MODEL" and listed["MODEL_ID"] == OTHER_CHURN
    assert (listed["OBJECT_CATALOG"], listed["OBJECT_DATABASE"], listed["OBJECT_NAME"]) == (
        "sales", "", "churn")
    body = RolePrivilegeChange(
        privilege=listed["PRIVILEGE_TYPE"], scope=listed["OBJECT_TYPE"], selector_mode="specific",
        catalog=listed["OBJECT_CATALOG"] or None, database=listed["OBJECT_DATABASE"] or None,
        object_name=listed["OBJECT_NAME"] or None)
    sql = await admin.change_privilege(ACTOR, "analyst", body, grant=False)
    # Two owners have a "churn" in sales; the revoke picks the one analyst holds.
    assert model_store.changes == [("revoke", UUID(OTHER_CHURN), "USAGE", "analyst")]
    assert sql == 'REVOKE USAGE ON MODEL "sales"."churn" FROM ROLE "analyst"'
