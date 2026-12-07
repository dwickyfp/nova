"""Access Control on the policy store: the statements it sends to the engine.

Permissions become ``GRANT``/``REVOKE`` statements, row conditions one row
access policy per table and named masks one masking policy per column, all
run in the administrator's own gateway session. These tests pin the
statement text and the refusals that happen before anything is sent.
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.modules.access_control.schemas import NamedMaskRequest
from app.modules.access_control.security_context import SecurityContext
from app.modules.access_control.service import (
    DEFAULT_CATALOG,
    AccessControlError,
    AccessControlService,
    stored_statement,
)

ADMIN = SecurityContext("sara", "securityadmin")
ANALYST = SecurityContext("ana", "analyst")
statements = AccessControlService.access_statements


def test_permissions_become_one_statement_per_privilege():
    assert statements(True, role="Analyst", catalog="lake", database="sales",
                      table="orders", accesses=["select", "insert"]) == [
        'GRANT INSERT ON TABLE "lake"."sales"."orders" TO ROLE "analyst"',
        'GRANT SELECT ON TABLE "lake"."sales"."orders" TO ROLE "analyst"',
    ]
    assert statements(False, role="analyst", catalog=DEFAULT_CATALOG, database="sales",
                      table="orders", accesses=["SELECT"]) == [
        'REVOKE SELECT ON TABLE "sales"."orders" FROM ROLE "analyst"']


@pytest.mark.parametrize(("catalog", "database", "table", "kind", "target"), [
    ("lake", "*", "*", None, 'DATABASE "lake"'),
    ("lake", "sales", "*", None, 'SCHEMA "lake"."sales"'),
    (DEFAULT_CATALOG, "sales", "*", "table", 'ALL TABLES IN SCHEMA "sales"'),
    ("lake", "sales", "net", "function", 'FUNCTION "lake"."sales"."net"'),
])
def test_the_target_follows_the_level_named(catalog, database, table, kind, target):
    assert statements(True, role="analyst", catalog=catalog, database=database, table=table,
                      accesses=["USAGE"], resource_type=kind) == [
        f'GRANT USAGE ON {target} TO ROLE "analyst"']


@pytest.mark.parametrize(("change", "message"), [
    ({"accesses": []}, "Choose one or more privileges"),
    ({"accesses": ["SELECT; DROP"]}, "Choose one or more privileges"),
    ({"catalog": DEFAULT_CATALOG, "database": "*", "table": "*"}, "Name the LakeSpace database"),
    ({"table": "orders; DROP"}, "plain name"),
    ({"resource_type": "stage"}, "not available"),
])
def test_unsafe_or_unclear_permissions_are_refused(change, message):
    arguments = {"role": "analyst", "catalog": "lake", "database": "sales", "table": "orders",
                 "accesses": ["SELECT"], **change}
    with pytest.raises(AccessControlError, match=message):
        statements(True, **arguments)


def test_row_conditions_make_one_case_per_role():
    body = AccessControlService.row_policy_body(
        {"region_id": "BIGINT", "store_id": "INT"},
        {"analyst/eu": {"name": "eu", "role": "analyst", "column": "region_id", "values": [2, 1]},
         "analyst/big": {"name": "big", "role": "analyst", "column": "store_id", "values": [9]},
         "auditor/eu": {"name": "eu", "role": "auditor", "column": "region_id", "values": [1]}})
    assert body == (
        'ON ("region_id" BIGINT, "store_id" INT) AS CASE '
        'WHEN CURRENT_ROLE() = "analyst" THEN ("store_id" IN (9)) AND ("region_id" IN (2, 1)) '
        'WHEN CURRENT_ROLE() = "auditor" THEN ("region_id" IN (1)) ELSE TRUE END')
    assert AccessControlService.row_policy("lake", "sales", "orders") == (
        '"lake"."sales"."lakespace_rows_orders"')


def test_named_masks_share_one_policy_per_column():
    body = AccessControlService.mask_policy_body("VARCHAR", [
        {"name": "z_hash", "mask_type": "MASK_HASH", "roles": ["support"], "except_roles": []},
        {"name": "a_shape", "mask_type": "MASK", "roles": ["analyst", "steward"],
         "except_roles": ["steward"]},
    ])
    assert body == (
        'ON ("val" VARCHAR) AS CASE '
        'WHEN CURRENT_ROLE() IN ("analyst") THEN MASK_SHAPE("val") '
        'WHEN CURRENT_ROLE() IN ("support") THEN MASK_HASH("val") ELSE "val" END')
    assert AccessControlService.mask_policy(DEFAULT_CATALOG, "sales", "orders", "email") == (
        '"sales"."lakespace_mask_orders_email"')
    assert AccessControlService.mask_policy("lake", "sales", "orders", "email") == (
        '"lake"."sales"."lakespace_mask_orders_email"')


def test_masks_in_another_database_never_share_a_key():
    key = AccessControlService.mask_key
    assert key(DEFAULT_CATALOG, "sales", "orders") == "lakespace/mask/sales.orders."
    assert key("lake", "sales", "orders") == "lakespace/mask/lake/sales.orders."
    assert not key("lake", "sales", "orders").startswith(key(DEFAULT_CATALOG, "lake", "sales"))


@pytest.mark.parametrize(("resource", "parsed"), [
    ("sales.orders", (DEFAULT_CATALOG, "sales", "orders")),
    ("lake.sales.orders", ("lake", "sales", "orders")),
    ("lake.sales.*", ("lake", "sales", None)),
])
def test_resources_name_a_table_or_a_schema(resource, parsed):
    assert AccessControlService._parse_resource(resource) == parsed


def test_an_unparseable_resource_is_refused():
    with pytest.raises(AccessControlError, match="Resource must be"):
        AccessControlService._parse_resource("orders")


@pytest.mark.parametrize(("grant", "catalog", "database", "covers"), [
    ({"granted_on": "schema", "database": "lake", "schema": "Sales"}, "lake", "sales", True),
    ({"granted_on": "all table", "database": "lake", "schema": "sales"}, "lake", "sales", True),
    ({"granted_on": "table", "database": "lake", "schema": "sales"}, "lake", "sales", False),
    ({"granted_on": "schema", "database": "other", "schema": "sales"}, "lake", "sales", False),
    ({"granted_on": "schema", "database": "other", "schema": "sales"}, DEFAULT_CATALOG,
     "sales", True),
    ({"granted_on": "database", "database": "lake", "schema": None}, "lake", None, True),
    ({"granted_on": "schema", "database": "lake", "schema": "sales"}, "lake", None, False),
])
def test_a_grant_covers_its_schema_or_database(grant, catalog, database, covers):
    assert AccessControlService._grant_covers(grant, catalog, database) is covers


def test_a_pending_change_carries_its_statement():
    assert stored_statement({"mask_definition": {"statement": "ALTER TABLE t ..."}}) == (
        "ALTER TABLE t ...")
    with pytest.raises(AccessControlError, match="no statement"):
        stored_statement({"row_filter_definitions": {"named": {}}})


async def test_only_a_security_administrator_changes_access():
    service = AccessControlService()
    with pytest.raises(AccessControlError):
        await service.grant_access(ANALYST, role="analyst", catalog="lake", database="sales",
                                   table="orders", accesses=["SELECT"])
    with pytest.raises(AccessControlError):
        await service.put_data_scope(ANALYST)


async def test_accountadmin_privileges_are_protected():
    service = AccessControlService()
    with pytest.raises(AccessControlError, match="protected"):
        await service.grant_access(ADMIN, role="ACCOUNTADMIN", catalog="lake",
                                   database="sales", table="orders", accesses=["SELECT"])


async def test_per_person_row_scopes_are_not_available():
    with pytest.raises(AccessControlError, match="row condition for the role"):
        await AccessControlService().put_data_scope(ADMIN)


def _mask(**change):
    body = {"name": "email_mask", "catalog": DEFAULT_CATALOG, "database": "sales",
            "table": "orders", "column": "email", "mask_type": "MASK",
            "roles": ["analyst"], "except_roles": [], **change}
    return NamedMaskRequest(**body)


@pytest.mark.parametrize(("change", "message"), [
    ({"roles": ["ACCOUNTADMIN"]}, "protected"),
    ({"roles": ["analyst"], "except_roles": ["analyst"]}, "applies to no role"),
    ({"roles": ["retired"]}, "no longer exist"),
    ({"roles": ["analyst"], "except_roles": ["lead"]}, "inherits a masked role"),
])
async def test_masks_are_refused_before_anything_is_sent(monkeypatch, change, message):
    service = AccessControlService()
    monkeypatch.setattr(service, "role_inheritance", AsyncMock(return_value={
        "analyst": (), "lead": ("analyst",), "accountadmin": ()}))
    sent = AsyncMock(side_effect=AssertionError("a statement was sent"))
    monkeypatch.setattr(service, "_prepare", sent)
    with pytest.raises(AccessControlError, match=message):
        await service.save_named_mask(ADMIN, _mask(**change))


async def test_health_reports_the_store_and_unconfirmed_changes(monkeypatch):
    from contextlib import asynccontextmanager

    from app.modules.access_control import service as module

    class Connection:
        async def execute(self, sql, params=()):
            return SimpleNamespace(fetchone=AsyncMock(return_value={"failed": 2}))

    class Database:
        @asynccontextmanager
        async def transaction(self, security, read_only=False):
            yield Connection()

    monkeypatch.setattr(module, "metadata_db", lambda: Database())
    monkeypatch.setattr(module, "LakeSpacePolicyRepository", lambda c, s: SimpleNamespace(
        roles=AsyncMock(return_value=SimpleNamespace(revision=41, roles=()))))
    monkeypatch.setattr(module, "AccessControlMetadataRepository", lambda c, s: SimpleNamespace(
        health_counts=AsyncMock(return_value={"pending_propagation": 1})))
    health = await AccessControlService().health(ADMIN)
    assert health["healthy"] is True
    assert (health["store_revision"], health["pending_propagation"], health["drift_count"]) == (
        41, 1, 2)
    assert set(health) == {"healthy", "service_name", "store_revision",
                           "pending_propagation", "drift_count"}
