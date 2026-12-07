"""Unit tests for the migration preflight's access analysis.

Pure domain plus a fake ``role_allows`` for the service path. No engine, and
no native ``SHOW GRANTS``: the policy store decides what the active role may do.
"""

from __future__ import annotations

from contextlib import asynccontextmanager

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.modules.access_control.domain import AccessRequest
from app.modules.migration import router as migration_router
from app.modules.migration.preflight import (
    access_requests,
    analyze_access,
    flatten_requests,
    required_privileges,
)
from tests.unit.migration_inline_worker import install_inline_read_worker

TABLE_DDL = "CREATE TABLE `t` (`id` int) DUPLICATE KEY(`id`) DISTRIBUTED BY HASH(`id`) BUCKETS 1"
VIEW_DDL = "CREATE VIEW `v` AS SELECT 1"


class _Grants:
    """``role_allows`` answered from the accesses one role holds."""

    def __init__(self, held: set[str], *, role: str = "migrator"):
        self.held, self.role = held, role

    async def role_allows(self, *, principal, active_role, requests):
        del principal
        return [active_role.casefold() == self.role.casefold()
                and request.access in self.held for request in requests]


ALL_ACCESS = {"create database", "create table", "create view", "create materialized view",
              "create function", "insert", "select"}


async def _analyze(held: set[str], *, role: str = "migrator", **shape) -> object:
    plan = {
        "target_database": "tgt",
        "tables": ["t"],
        "create_database": True,
        "has_tables": True,
        "has_views": False,
        "has_materialized_views": False,
        "has_functions": False,
        "include_data": False,
        **shape,
    }
    required = access_requests(**plan)
    allowed = await _Grants(held).role_allows(
        principal="alice", active_role=role, requests=flatten_requests(required)
    )
    return analyze_access(required, allowed)


class TestAccessAnalysis:
    @pytest.mark.asyncio
    async def test_all_privileges_present_passes(self):
        result = await _analyze(ALL_ACCESS, has_views=True, has_materialized_views=True,
                                has_functions=True, include_data=True)
        assert result.ok
        assert result.missing == ()

    @pytest.mark.asyncio
    async def test_missing_create_table_is_reported(self):
        result = await _analyze(ALL_ACCESS - {"create table"})
        assert not result.ok
        assert "CREATE TABLE" in {check.privilege for check in result.missing}

    @pytest.mark.asyncio
    async def test_another_role_holds_nothing(self):
        result = await _analyze(ALL_ACCESS, role="analyst")
        assert not result.ok

    def test_answers_must_align_with_requests(self):
        required = access_requests(
            target_database="tgt",
            tables=[],
            create_database=True,
            has_tables=False,
            has_views=False,
            has_materialized_views=False,
            has_functions=False,
            include_data=False,
        )
        with pytest.raises(ValueError):
            analyze_access(required, [])

    def test_requests_carry_resource_levels(self):
        required = access_requests(
            target_database="tgt",
            tables=["t"],
            create_database=True,
            has_tables=True,
            has_views=False,
            has_materialized_views=False,
            has_functions=False,
            include_data=True,
        )
        assert flatten_requests(required) == [
            AccessRequest(access="create database", catalog="default_catalog"),
            AccessRequest(access="create table", catalog="default_catalog", database="tgt"),
            AccessRequest(
                access="insert", catalog="default_catalog", database="tgt", table="t"
            ),
            AccessRequest(
                access="select", catalog="default_catalog", database="tgt", table="t"
            ),
        ]

    def test_only_relevant_privileges_are_required(self):
        # A tables-only plan must not demand CREATE VIEW / CREATE FUNCTION.
        required = required_privileges(
            create_database=False,
            has_tables=True,
            has_views=False,
            has_materialized_views=False,
            has_functions=False,
            include_data=False,
        )
        assert {p for p, _, _ in required} == {"CREATE TABLE"}

    def test_data_movement_requires_insert_and_select(self):
        required = required_privileges(
            create_database=False,
            has_tables=True,
            has_views=False,
            has_materialized_views=False,
            has_functions=False,
            include_data=True,
        )
        names = {p for p, _, _ in required}
        assert {"CREATE TABLE", "INSERT", "SELECT"} <= names


# ── Service + HTTP ──────────────────────────────────────────────


class _FakeResult:
    def __init__(self, rows=None, error=None):
        self.rows = rows or []
        self.error = error
        self.affected_rows = 0


class _FakeRepo:
    async def get_source(self, name):
        if name != "local":
            return None
        return {
            "id": "id",
            "name": "local",
            "host": "h",
            "port": 9030,
            "username": "root",
            "secret_ref": "",
            "comment": "",
            "created_at": None,
            "created_by": "a",
        }

    async def list_sources(self):
        return [await self.get_source("local")]

    async def list_tables(self, conn, database):
        return [{"name": "t", "kind": "table"}]

    async def list_views(self, conn, database):
        return [{"name": "v", "kind": "view"}]

    async def list_materialized_views(self, conn, database):
        return []

    async def list_functions(self, conn, database):
        return []

    async def list_global_functions(self, conn):
        return []

    async def list_tasks(self, conn, database):
        return []

    async def list_pipes(self, conn, database):
        return []

    async def list_masking_policies(self, conn, database):
        return []

    async def list_row_access_policies(self, conn, database):
        return []

    async def get_table_ddl(self, conn, database, table):
        return TABLE_DDL

    async def get_view_ddl(self, conn, database, view):
        return VIEW_DDL

    async def target_replication_num(self):
        return 1


def _preflight_client(monkeypatch, held: set[str]):
    install_inline_read_worker(monkeypatch)
    from app.modules.migration import service as service_module

    async def _execute(**kwargs):
        if kwargs["sql"].strip().upper().startswith("SHOW GRANTS"):
            raise AssertionError("preflight must not read native grants")
        return _FakeResult()

    monkeypatch.setattr(service_module, "migration_repo", _FakeRepo())
    monkeypatch.setattr(service_module.query_service, "execute", _execute)
    monkeypatch.setattr(service_module, "access_control_service",
                        _Grants(held, role="ACCOUNTADMIN"))

    @asynccontextmanager
    async def _open(source):
        yield object()

    monkeypatch.setattr(service_module, "open_source_connection", _open)

    async def _audit(**kwargs):
        return "audit-id"

    monkeypatch.setattr(service_module, "write_audit_log", _audit)

    app = FastAPI()
    app.include_router(migration_router.router, prefix="/api/v1/migration")
    app.dependency_overrides[migration_router.get_current_user] = lambda: {
        "username": "alice",
        "session_id": "s1",
        "roles": ["ACCOUNTADMIN"],
        "active_role": "ACCOUNTADMIN",
        "encrypted_password": "enc",
    }
    return TestClient(app, raise_server_exceptions=False)


FULL_ACCESS = {"create database", "create table", "create view"}


class TestPreflightEndpoint:
    def test_ok_when_all_privileges_held(self, monkeypatch):
        client = _preflight_client(monkeypatch, FULL_ACCESS)
        resp = client.post(
            "/api/v1/migration/preflight",
            json={"source": "local", "database": "src", "target_database": "tgt"},
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["ok"] is True
        assert body["missing"] == []
        assert body["database_step_planned"] is True

    def test_reports_missing_privilege(self, monkeypatch):
        client = _preflight_client(monkeypatch, {"create database"})  # no CREATE TABLE
        resp = client.post(
            "/api/v1/migration/preflight",
            json={"source": "local", "database": "src", "target_database": "tgt"},
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["ok"] is False
        assert "CREATE TABLE" in body["missing"]
        # The reason is surfaced so the operator knows why it is needed.
        check = next(c for c in body["checks"] if c["privilege"] == "CREATE TABLE")
        assert check["reason"]
        assert check["satisfied"] is False

    def test_storage_reported_for_data_movement(self, monkeypatch):
        from app.modules.migration import service as service_module

        # No credentials configured → storage preflight fails.
        monkeypatch.setattr(service_module, "get_credential_params", lambda *a, **k: {})
        client = _preflight_client(monkeypatch, FULL_ACCESS)
        resp = client.post(
            "/api/v1/migration/preflight",
            json={
                "source": "local",
                "database": "src",
                "target_database": "tgt",
                "include_data": True,
            },
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["storage_checked"] is True
        assert body["storage_ok"] is False
        assert body["ok"] is False


@pytest.fixture(autouse=True)
def metadata_source_registry(monkeypatch, fake_metadata_db):
    from app.modules.migration import service as module

    class Registry:
        def __init__(self, connection, actor):
            self.actor = actor

        async def get_source(self, name):
            row = await module.migration_repo.get_source(name)
            return [row] if row else []

    monkeypatch.setattr(module, "MigrationMetadataRepository", Registry)
