"""Access Control requests name a table in three levels (QA D4).

The Data Access dialogs and the row preview send ``database``, ``schema`` and
``table``. Earlier callers send ``catalog`` (the LakeSpace database),
``database`` (the schema) and ``table``, or leave ``catalog`` out; both reach
the service as the same three levels.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from unittest.mock import AsyncMock, Mock

import pytest
from pydantic import ValidationError

from app.modules.access_control import preview
from app.modules.access_control import router as access_router
from app.modules.access_control.schemas import (
    AccessPolicyRequest,
    NamedMaskRequest,
    NamedRowConditionRequest,
    PreviewRowsRequest,
)
from app.modules.access_control.service import DEFAULT_CATALOG, AccessControlService
from app.modules.query.repository import QueryResult

ADMIN = {
    "username": "sara", "roles": ["SECURITYADMIN", "SALES"], "active_role": "SECURITYADMIN",
    "security_context_version": 3, "session_id": "s", "encrypted_password": "e",
}


def test_a_schema_makes_the_database_the_lakespace_database():
    body = AccessPolicyRequest(role="analyst", database="lake", schema="sales",
                               table="orders", accesses=["SELECT"])
    assert body.target() == {"catalog": "lake", "database": "sales", "table": "orders"}
    assert AccessControlService.access_statements(
        True, role="analyst", accesses=body.accesses, **body.target()) == [
        'GRANT SELECT ON TABLE "lake"."sales"."orders" TO ROLE "analyst"']


@pytest.mark.parametrize("body", [
    {"database": "sales", "table": "orders"},
    {"catalog": "lake", "database": "sales", "table": "orders"},
])
def test_earlier_callers_keep_their_meaning(body):
    request = NamedRowConditionRequest(name="apac", role="analyst", condition="region IN (3)",
                                       **body)
    assert request.target() == {"catalog": body.get("catalog", DEFAULT_CATALOG),
                                "database": "sales", "table": "orders"}


def test_a_schema_and_a_catalog_together_are_refused():
    with pytest.raises(ValidationError):
        AccessPolicyRequest(role="analyst", catalog="lake", database="lake", schema="sales",
                            table="orders", accesses=["SELECT"])


def test_a_mask_with_a_schema_stores_the_database_as_catalog():
    body = NamedMaskRequest(name="email_mask", database="lake", schema="sales", table="orders",
                            column="email", roles=["analyst"], mask_type="MASK")
    assert (body.catalog, body.database, body.table) == ("lake", "sales", "orders")
    assert "schema_name" not in body.model_dump(exclude={"expected_revision", "schema_name"})
    with pytest.raises(ValidationError):
        NamedMaskRequest(name="m", database="lake", schema="sales;drop", table="orders",
                         column="email", roles=["analyst"], mask_type="MASK")


async def test_grant_and_row_condition_routes_send_three_levels(monkeypatch):
    grant = AsyncMock(return_value={"status": "ACTIVE"})
    condition = AsyncMock(return_value={"status": "ACTIVE"})
    monkeypatch.setattr(access_router.access_control_service, "grant_access", grant)
    monkeypatch.setattr(access_router.access_control_service, "add_row_condition", condition)
    monkeypatch.setattr(access_router, "_require_security_admin", lambda user: None)
    await access_router.grant_access(AccessPolicyRequest(
        role="analyst", database="lake", schema="sales", table="orders",
        accesses=["SELECT"]), ADMIN)
    assert grant.await_args.kwargs == {"role": "analyst", "accesses": ["SELECT"],
                                       "catalog": "lake", "database": "sales", "table": "orders"}
    await access_router.add_row_condition(NamedRowConditionRequest(
        name="apac", role="analyst", database="lake", schema="sales", table="orders",
        condition="region IN (3)"), ADMIN)
    assert condition.await_args.kwargs == {"name": "apac", "role": "analyst",
                                           "condition": "region IN (3)", "catalog": "lake",
                                           "database": "sales", "table": "orders"}


async def test_preview_route_passes_the_schema(monkeypatch):
    rows = AsyncMock(return_value=None)
    monkeypatch.setattr(preview, "live_rows", rows)
    monkeypatch.setattr(access_router, "_require_security_admin", lambda user: None)
    body = PreviewRowsRequest(principal="sara", role="SALES", database="lake", schema="sales",
                              table="orders")
    assert await access_router.preview_rows(body, ADMIN, Mock(headers={})) == {"preview": None}
    assert rows.await_args.args[1:] == ("sara", "SALES", "lake", "orders")
    assert rows.await_args.kwargs == {"schema": "sales", "include_count": False,
                                      "condition": None}


@pytest.mark.parametrize(("schema", "relation"), [
    ("sales", '"lake"."sales"."orders"'),
    (None, '"lake"."orders"'),
])
async def test_preview_reads_the_named_table(monkeypatch, schema, relation):
    connection = Mock()
    connection.activate_role = AsyncMock(return_value=("SALES", []))

    @asynccontextmanager
    async def connect(principal, password, *, identity):
        yield connection

    monkeypatch.setattr(preview, "session_password", lambda encrypted: "pw")
    monkeypatch.setattr(preview, "current_engine", lambda: Mock(connect_as_caller=connect))
    execute = AsyncMock(return_value=QueryResult(columns=["id"], rows=[[1]]))
    monkeypatch.setattr(preview.query_service, "execute", execute)
    result = await preview.live_rows(ADMIN, "sara", "SALES", "lake", "orders", schema=schema)
    assert result == {"columns": ["id"], "rows": [[1]]}
    assert execute.await_args.args[0] == f"SELECT * FROM {relation} LIMIT 3"
    assert execute.await_args.kwargs["database"] == "lake"
