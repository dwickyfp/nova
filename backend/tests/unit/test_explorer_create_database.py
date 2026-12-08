"""Unit tests for the explorer's Create Database endpoint.

``POST /explorer/catalogs/{catalog}/databases`` runs DDL on the caller's
StarRocks connection. Here that connection is a fake whose cursor records the
statement instead of executing it, and the authenticated user is supplied
through a dependency override, so no engine or Redis is involved. The assertions
are on the *assembled SQL*, on the identifier allow-list, and on the refusal
paths — the boundary this endpoint owns.

The engine-side behaviour (does StarRocks accept the statement?) is an L3
concern and belongs with the engine stack, not here.
"""

from __future__ import annotations

from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.modules.explorer import router as explorer_router
from tests.unit.single_engine import starrocks_path

USER = {
    "username": "alice",
    "roles": [],
    "session_id": "s-1",
    "encrypted_password": "enc",
}


class FakeCursor:
    def __init__(self, error: Exception | None = None, notice: str | None = None):
        self.executed: list[str] = []
        self._error = error
        self.notice = notice

    async def execute(self, sql: str, *args: Any) -> None:
        if self._error is not None:
            raise self._error
        self.executed.append(sql)

    async def __aenter__(self) -> FakeCursor:
        return self

    async def __aexit__(self, *exc: Any) -> None:
        return None


class FakeConnection:
    def __init__(self, cursor: FakeCursor):
        self._cursor = cursor

    def cursor(self, *_args: Any, **_kwargs: Any) -> FakeCursor:
        return self._cursor

    async def run_with_notice(self, sql: str) -> str | None:
        """A statement on the query path, with the gateway's notice."""
        await self._cursor.execute(sql)
        return self._cursor.notice


class AuditSink:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    async def __call__(self, **kwargs: Any) -> str:
        self.calls.append(kwargs)
        return "qid"


def make_client(
    *,
    cursor: FakeCursor | None = None,
    audit: AuditSink | None = None,
    monkeypatch: pytest.MonkeyPatch | None = None,
) -> tuple[TestClient, FakeCursor, AuditSink]:
    cursor = cursor or FakeCursor()
    audit = audit or AuditSink()
    if monkeypatch is not None:
        monkeypatch.setattr(explorer_router, "write_audit_log", audit)

    app = FastAPI()
    from app.core.exceptions import register_exception_handlers

    register_exception_handlers(app)
    app.include_router(explorer_router.router, prefix="/api/v1/explorer")
    app.dependency_overrides[explorer_router.get_current_user] = lambda: USER
    app.dependency_overrides[explorer_router.get_user_connection] = lambda: FakeConnection(cursor)
    return TestClient(app, raise_server_exceptions=False), cursor, audit


class TestCreateDatabase:
    @starrocks_path
    def test_creates_on_internal_catalog(self, monkeypatch) -> None:
        client, cursor, audit = make_client(monkeypatch=monkeypatch)

        response = client.post(
            "/api/v1/explorer/catalogs/default_catalog/databases",
            json={"name": "analytics"},
        )

        assert response.status_code == 200
        body = response.json()
        assert body["success"] is True
        assert body["name"] == "analytics"
        assert cursor.executed == ["CREATE DATABASE `analytics`"]

        status = [c["status"] for c in audit.calls]
        assert status == ["SUCCESS"]
        assert audit.calls[0]["object_name"] == "analytics"

    @starrocks_path
    def test_comment_is_ignored(self, monkeypatch) -> None:
        # StarRocks' CREATE DATABASE takes no COMMENT clause, so an extra field
        # in the request must not leak into the statement.
        client, cursor, _ = make_client(monkeypatch=monkeypatch)

        response = client.post(
            "/api/v1/explorer/catalogs/default_catalog/databases",
            json={"name": "analytics", "comment": "it's data"},
        )

        assert response.status_code == 200
        assert cursor.executed == ["CREATE DATABASE `analytics`"]

    @pytest.mark.parametrize(
        "bad_name",
        ["1abc", "has space", "semi;colon", "back`tick", "drop table x"],
    )
    def test_rejects_invalid_identifier(self, monkeypatch, bad_name) -> None:
        client, cursor, _ = make_client(monkeypatch=monkeypatch)

        response = client.post(
            "/api/v1/explorer/catalogs/default_catalog/databases",
            json={"name": bad_name},
        )

        assert response.status_code == 400
        assert cursor.executed == []

    def test_rejects_empty_name_at_schema_boundary(self, monkeypatch) -> None:
        # ``min_length=1`` means an empty name never reaches the handler, so the
        # contract is FastAPI's 422 rather than the allow-list's 400.
        client, cursor, _ = make_client(monkeypatch=monkeypatch)

        response = client.post(
            "/api/v1/explorer/catalogs/default_catalog/databases",
            json={"name": ""},
        )

        assert response.status_code == 422
        assert cursor.executed == []

    @starrocks_path
    def test_rejects_external_catalog(self, monkeypatch) -> None:
        client, cursor, _ = make_client(monkeypatch=monkeypatch)

        response = client.post(
            "/api/v1/explorer/catalogs/iceberg_lake/databases",
            json={"name": "analytics"},
        )

        assert response.status_code == 400
        assert "external catalog" in response.json()["detail"]
        assert cursor.executed == []

    def test_engine_error_is_audited_as_error(self, monkeypatch) -> None:
        cursor = FakeCursor(error=RuntimeError("table exists"))
        client, _, audit = make_client(cursor=cursor, monkeypatch=monkeypatch)

        response = client.post(
            "/api/v1/explorer/catalogs/default_catalog/databases",
            json={"name": "analytics"},
        )

        assert response.status_code == 400
        assert [c["status"] for c in audit.calls] == ["ERROR"]
        assert audit.calls[0]["error_message"] == "table exists"


class TestCreateOnTheGateway:
    """On the gateway engine the tree's catalogs are gateway databases, and
    the "database" the dialog creates is a schema in one of them."""

    @pytest.fixture(autouse=True)
    def gateway(self, monkeypatch) -> None:
        monkeypatch.setattr(explorer_router, "on_gateway", lambda: True, raising=False)

    def test_creates_a_schema_in_the_gateway_database(self, monkeypatch) -> None:
        client, cursor, audit = make_client(monkeypatch=monkeypatch)

        response = client.post(
            "/api/v1/explorer/catalogs/sales/databases", json={"name": "Q1"}
        )

        assert response.status_code == 200
        assert cursor.executed == ['CREATE SCHEMA "sales"."Q1"']
        [entry] = audit.calls
        assert (entry["status"], entry["object_type"], entry["object_name"],
                entry["database_name"]) == ("SUCCESS", "SCHEMA", "Q1", "sales")

    @pytest.mark.parametrize("bad_catalog", ["has space", "semi;colon", 'quo"te'])
    def test_rejects_an_invalid_catalog_name(self, monkeypatch, bad_catalog) -> None:
        client, cursor, _ = make_client(monkeypatch=monkeypatch)

        response = client.post(
            f"/api/v1/explorer/catalogs/{bad_catalog}/databases", json={"name": "q1"}
        )

        assert response.status_code == 400
        assert cursor.executed == []

    def test_a_refusal_is_audited_as_error(self, monkeypatch) -> None:
        cursor = FakeCursor(error=RuntimeError("LAKESPACE_PERMISSION_DENIED"))
        client, _, audit = make_client(cursor=cursor, monkeypatch=monkeypatch)

        response = client.post(
            "/api/v1/explorer/catalogs/sales/databases", json={"name": "q1"}
        )

        assert response.status_code == 400
        assert [c["status"] for c in audit.calls] == ["ERROR"]


class TestCreateInternalCatalog:
    """``POST /explorer/catalogs`` makes a LakeSpace (internal) catalog: one
    ``CREATE DATABASE`` on the caller's session, from a name only."""

    def test_creates_an_engine_database_from_a_name(self, monkeypatch) -> None:
        client, cursor, audit = make_client(monkeypatch=monkeypatch)
        bumps: list[bool] = []

        async def bump() -> None:
            bumps.append(True)

        monkeypatch.setattr(explorer_router.catalog_visibility, "bump", bump)

        response = client.post("/api/v1/explorer/catalogs", json={"name": "sales_2026"})

        assert response.status_code == 201
        assert response.json() == {"success": True, "name": "sales_2026", "warning": None}
        assert cursor.executed == ['CREATE DATABASE "sales_2026"']
        [entry] = audit.calls
        assert (entry["status"], entry["object_type"], entry["object_name"]) == (
            "SUCCESS", "CATALOG", "sales_2026")
        # The tree's cached listings are retired, so the catalog shows at once.
        assert bumps == [True]

    def test_the_engines_notice_reaches_the_caller(self, monkeypatch) -> None:
        notice = (
            "database sales was created, but USAGE and CREATE SCHEMA on it could not "
            "be granted to role analyst; ask an administrator to grant them"
        )
        client, cursor, audit = make_client(
            cursor=FakeCursor(notice=notice), monkeypatch=monkeypatch)

        response = client.post("/api/v1/explorer/catalogs", json={"name": "sales"})

        # The catalog exists, and the person who made it is told what is missing.
        assert response.status_code == 201
        assert response.json() == {"success": True, "name": "sales", "warning": notice}
        assert cursor.executed == ['CREATE DATABASE "sales"']
        assert [c["status"] for c in audit.calls] == ["SUCCESS"]

    @pytest.mark.parametrize(
        "bad_name", ["Sales", "1abc", "has space", 'quo"te', "a-b", "x" * 64])
    def test_refuses_a_name_the_engine_would_not_keep_as_written(
        self, monkeypatch, bad_name
    ) -> None:
        client, cursor, audit = make_client(monkeypatch=monkeypatch)

        response = client.post("/api/v1/explorer/catalogs", json={"name": bad_name})

        assert response.status_code == 400
        assert "lower-case letters" in response.json()["detail"]
        assert cursor.executed == [] and audit.calls == []

    @pytest.mark.parametrize("field", ["uri", "endpoint", "credentials", "warehouse"])
    def test_takes_no_address_storage_or_credential(self, monkeypatch, field) -> None:
        client, cursor, _ = make_client(monkeypatch=monkeypatch)

        response = client.post(
            "/api/v1/explorer/catalogs", json={"name": "sales", field: "x"})

        assert response.status_code == 422
        assert cursor.executed == []

    def test_without_an_internal_catalog_says_so(self, monkeypatch) -> None:
        cursor = FakeCursor(error=RuntimeError(
            "LAKESPACE_FEATURE_UNSUPPORTED: CREATE DATABASE is not served: this "
            "deployment has no internal catalog configured"))
        client, _, audit = make_client(cursor=cursor, monkeypatch=monkeypatch)

        response = client.post("/api/v1/explorer/catalogs", json={"name": "sales"})

        assert response.status_code == 400
        assert "no internal catalog set up" in response.json()["detail"]
        assert [c["status"] for c in audit.calls] == ["ERROR"]

    def test_a_refusal_by_the_engine_is_passed_on(self, monkeypatch) -> None:
        cursor = FakeCursor(error=RuntimeError(
            "role analyst does not hold CREATE DATABASE on the account"))
        client, _, _ = make_client(cursor=cursor, monkeypatch=monkeypatch)

        response = client.post("/api/v1/explorer/catalogs", json={"name": "sales"})

        assert response.status_code == 400
        assert "does not hold CREATE DATABASE" in response.json()["detail"]
