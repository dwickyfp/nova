"""A stage file read into a chat attachment (LakeStudio frames F4 and M3).

On LakeSpace the file is read with ``LIST`` and ``GET`` in the caller's own
gateway session under the active role; the app's stage registrations and
storage are never reached. On StarRocks the stage is the registration the gateway
lets the caller read. Both refuse a type or size the composer does not take.
"""

from __future__ import annotations

import io
from contextlib import asynccontextmanager
from datetime import UTC, datetime

import pytest
from fastapi import HTTPException

from app.core.exceptions import StarRocksError
from app.modules.access_control.security_context import SecurityContext
from app.modules.query.repository import QueryResult
from app.modules.stages import router
from app.modules.stages.access import StageAccessDenied

USER = {
    "username": "alice",
    "encrypted_password": "never-used-on-the-gateway",
    "session_id": "sid-1",
    "active_role": "ANALYST",
    "assigned_roles": ["ANALYST"],
    "roles": ["ANALYST"],
    "default_role": "ANALYST",
    "security_context_version": 4,
}
ACTOR = SecurityContext.from_session(USER)
STAGE_COLUMNS = [
    "name",
    "database_name",
    "schema_name",
    "type",
    "connection",
    "path",
    "format",
    "revision",
    "owner_role",
    "created_at",
    "comment",
    "object_id",
]
CREATED = datetime(2026, 12, 7, 8, 0, tzinfo=UTC)
STAGE = [
    "sales_stage",
    "sales",
    "public",
    "INTERNAL",
    None,
    None,
    None,
    1,
    "ANALYST",
    CREATED,
    None,
    "stg-1",
]
PDF = b"%PDF-1.7 quarterly terms"


def engine_error(message: str, code: str, sqlstate: str) -> StarRocksError:
    """A gateway failure as the engine session reports it (``nova.py`` ``_engine_error``)."""
    return StarRocksError(f"SQL error: {message} ({code}, SQLSTATE {sqlstate})")


class Gateway:
    name = "nova"
    signs_in_by_identity = True

    def __init__(self) -> None:
        self.statements: list[tuple[str, str]] = []
        self.opened: list[tuple[str, str, SecurityContext | None]] = []
        self.stages = [STAGE]
        self.files = [["terms/q4.pdf", len(PDF), CREATED, "e1"]]
        self.content = PDF
        self.get_error: Exception | None = None
        self.capabilities: dict | Exception = {
            "format": "lakespace-capabilities/1",
            "stage_get": True,
            "stage_get_max_bytes": 2_097_152,
        }

    def connect_as_caller(self, username, password, *, database=None, identity=None):
        self.opened.append((username, password, identity))

        @asynccontextmanager
        async def session():
            yield self

        return session()

    async def gateway_capabilities(self) -> dict:
        if isinstance(self.capabilities, Exception):
            raise self.capabilities
        return self.capabilities

    async def execute(self, sql: str, *, role: str, **_: object) -> QueryResult:
        self.statements.append((sql, role))
        result = QueryResult(executed_sql=sql)
        if sql.startswith("SHOW STAGES"):
            result.columns, result.rows = STAGE_COLUMNS, self.stages
        elif sql.startswith("LIST "):
            result.columns, result.rows = ["name", "size", "last_modified", "etag"], self.files
        elif sql.startswith("GET "):
            if self.get_error:
                raise self.get_error
            result.columns, result.rows = (
                ["name", "size", "content"],
                [["terms/q4.pdf", len(self.content), self.content]],
            )
        return result

    def admin(self, purpose):  # pragma: no cover - must never be reached
        raise AssertionError(f"admin({purpose}) on LakeSpace")


class NoStageService:
    def __getattr__(self, name: str):
        raise AssertionError(f"stage_service.{name} on LakeSpace")


@pytest.fixture
def gateway(monkeypatch) -> Gateway:
    from app.sql_frontend import engine as engine_package

    fake = Gateway()
    monkeypatch.setattr(engine_package, "current_engine", lambda: fake)
    monkeypatch.setattr(router, "stage_service", NoStageService())
    return fake


async def refused(call) -> HTTPException:
    with pytest.raises(HTTPException) as caught:
        await call
    return caught.value


async def test_an_allowed_file_is_read_with_list_and_get_as_the_caller(gateway) -> None:
    response = await router.read_attachment("stg-1", "terms/q4.pdf", USER)
    assert response.body == PDF
    assert response.media_type == "application/pdf"
    assert {opened[0] for opened in gateway.opened} == {"alice"}
    assert all(identity == ACTOR for *_, identity in gateway.opened)
    assert gateway.statements == [
        ("SHOW STAGES IN ACCOUNT", "ANALYST"),
        ('LIST @"sales"."public"."sales_stage" LIKE \'terms/q4.pdf\'', "ANALYST"),
        ('GET @"sales"."public"."sales_stage"/terms/q4.pdf', "ANALYST"),
    ]


async def test_a_stage_the_role_cannot_see_is_not_found_and_nothing_is_read(gateway) -> None:
    gateway.stages = []
    error = await refused(router.read_attachment("stg-1", "terms/q4.pdf", USER))
    assert error.status_code == 404
    assert [sql for sql, _ in gateway.statements] == ["SHOW STAGES IN ACCOUNT"]


async def test_a_role_without_read_is_refused_with_the_gateways_reason(gateway) -> None:
    gateway.get_error = engine_error(
        "role analyst lacks READ on stage sales.public.sales_stage",
        "LAKESPACE_INSUFFICIENT_PRIVILEGE",
        "42501",
    )
    error = await refused(router.read_attachment("stg-1", "terms/q4.pdf", USER))
    assert error.status_code == 403
    assert "lacks READ" in error.detail


async def test_a_file_over_the_limit_is_refused_before_get(gateway) -> None:
    gateway.files = [["terms/q4.pdf", 2_097_153, CREATED, "e1"]]
    error = await refused(router.read_attachment("stg-1", "terms/q4.pdf", USER))
    assert error.status_code == 413
    assert error.detail == "q4.pdf is larger than 2 MB, the limit for a chat attachment"
    assert not any(sql.startswith("GET ") for sql, _ in gateway.statements)


async def test_text_has_the_composers_32_kb_limit(gateway) -> None:
    gateway.files = [["notes.csv", 32_769, CREATED, "e1"]]
    error = await refused(router.read_attachment("stg-1", "notes.csv", USER))
    assert (error.status_code, error.detail) == (
        413,
        "notes.csv is larger than 32 KB, the limit for a chat attachment",
    )


async def test_content_larger_than_listed_is_still_refused(gateway) -> None:
    gateway.content = b"x" * 2_097_153
    error = await refused(router.read_attachment("stg-1", "terms/q4.pdf", USER))
    assert error.status_code == 413


async def test_a_type_the_composer_does_not_take_is_refused_before_any_statement(gateway) -> None:
    error = await refused(router.read_attachment("stg-1", "loads/batch.parquet", USER))
    assert error.status_code == 415
    assert gateway.statements == []


async def test_a_missing_file_is_not_found(gateway) -> None:
    gateway.files = []
    error = await refused(router.read_attachment("stg-1", "terms/q4.pdf", USER))
    assert error.status_code == 404
    assert not any(sql.startswith("GET ") for sql, _ in gateway.statements)


async def test_an_engine_without_get_says_the_read_is_unavailable(gateway) -> None:
    gateway.get_error = engine_error("unexpected GET", "LAKESPACE_SYNTAX_ERROR", "42601")
    error = await refused(router.read_attachment("stg-1", "terms/q4.pdf", USER))
    assert error.status_code == 501
    assert error.detail == "Files cannot be read from a stage into a chat on this workspace yet"


async def test_get_answers_not_found_for_a_file_the_gateway_cannot_find(gateway) -> None:
    gateway.get_error = engine_error(
        "stage sales.public.sales_stage has no file terms/q4.pdf",
        "LAKESPACE_OBJECT_NOT_FOUND",
        "42704",
    )
    error = await refused(router.read_attachment("stg-1", "terms/q4.pdf", USER))
    assert error.status_code == 404


async def test_the_gateways_smaller_limit_is_the_cap(gateway) -> None:
    gateway.capabilities = {
        "format": "lakespace-capabilities/1",
        "stage_get": True,
        "stage_get_max_bytes": 1_048_576,
    }
    gateway.files = [["terms/q4.pdf", 1_500_000, CREATED, "e1"]]
    error = await refused(router.read_attachment("stg-1", "terms/q4.pdf", USER))
    assert (error.status_code, error.detail) == (
        413,
        "q4.pdf is larger than 1 MB, the limit for a chat attachment",
    )
    assert await router.attach_availability(USER) == {
        "available": True,
        "max_bytes": 1_048_576,
        "reason": None,
    }


async def test_a_gateway_that_does_not_serve_get_reads_nothing(gateway) -> None:
    gateway.capabilities = {
        "format": "lakespace-capabilities/1",
        "stage_get": False,
        "stage_get_max_bytes": None,
    }
    assert await router.attach_availability(USER) == {
        "available": False,
        "max_bytes": None,
        "reason": "Files cannot be read from a stage into a chat on this workspace yet",
    }
    error = await refused(router.read_attachment("stg-1", "terms/q4.pdf", USER))
    assert error.status_code == 501
    assert not any(sql.startswith(("LIST", "GET")) for sql, _ in gateway.statements)


async def test_a_gateway_without_the_capabilities_action_is_unavailable(gateway) -> None:
    gateway.capabilities = engine_error("unknown action", "LAKESPACE_UNSUPPORTED", "0A000")
    assert (await router.attach_availability(USER))["available"] is False
    assert all(identity == ACTOR for *_, identity in gateway.opened)


class Body(io.BytesIO):
    def __init__(self, content: bytes) -> None:
        super().__init__(content)
        self.asked: list[int] = []

    def read(self, size: int | None = -1) -> bytes:
        self.asked.append(size if size is not None else -1)
        return super().read(size)


class RegisteredStages:
    """StarRocks: the registration the gateway lets the caller read, and its storage."""

    def __init__(self, content: bytes, *, denied: bool = False) -> None:
        self.body = Body(content)
        self.denied = denied
        self.asked: list[tuple[str, str]] = []

    @staticmethod
    def _safe_relative_path(value: str, field: str = "filename") -> str:
        return value

    async def get_stage(self, stage_id, actor, action="read"):
        self.asked.append((stage_id, action))
        if self.denied:
            raise StageAccessDenied("no read")
        return {
            "id": stage_id,
            "name": "sales_stage",
            "database_name": "sales",
            "schema_name": "public",
        }

    async def open_file(self, stage, filename):
        return self.body


@pytest.fixture
def starrocks(monkeypatch):
    from app.modules.stages import attachments, service

    class StarRocks:
        name = "starrocks"

    monkeypatch.setattr(router.gateway, "on_gateway", lambda: False)

    def install(stages: RegisteredStages) -> RegisteredStages:
        monkeypatch.setattr(router, "stage_service", stages)
        monkeypatch.setattr(service, "stage_service", stages)
        return stages

    assert attachments  # read_registered imports the service's stage owner at call time
    return install


async def test_starrocks_reads_an_allowed_file_no_further_than_the_limit(starrocks) -> None:
    stages = starrocks(RegisteredStages(PDF))
    assert await router.attach_availability(USER) == {
        "available": True,
        "max_bytes": 2_097_152,
        "reason": None,
    }
    response = await router.read_attachment("stg-1", "terms/q4.pdf", USER)
    assert response.body == PDF
    assert stages.asked == [("stg-1", "read")]
    assert stages.body.asked == [2_097_153]


async def test_starrocks_refuses_a_file_over_the_limit(starrocks) -> None:
    starrocks(RegisteredStages(b"x" * 2_097_153))
    error = await refused(router.read_attachment("stg-1", "terms/q4.pdf", USER))
    assert error.status_code == 413


async def test_starrocks_refuses_a_stage_policy_does_not_let_the_role_read(starrocks) -> None:
    stages = starrocks(RegisteredStages(PDF, denied=True))
    error = await refused(router.read_attachment("stg-1", "terms/q4.pdf", USER))
    assert error.status_code == 403
    assert stages.body.asked == []


def _flight_session(answer: bytes, asked: list[str]):
    """A gateway session whose Flight client answers one action with ``answer``."""
    from types import SimpleNamespace

    from app.sql_frontend.engine.gateway import GatewaySession

    def do_action(action, options):
        asked.append(action.type)
        return [SimpleNamespace(body=SimpleNamespace(to_pybytes=lambda: answer))]

    session = object.__new__(GatewaySession)
    session._client = SimpleNamespace(
        _flight=SimpleNamespace(do_action=do_action),
        _call=lambda ask, first: ask(),
    )
    session._options = lambda: None
    return session


def test_the_capabilities_action_is_read_from_the_session() -> None:
    asked: list[str] = []
    body = b'{"format": "lakespace-capabilities/1", "stage_get": true, "stage_get_max_bytes": 1024}'
    assert _flight_session(body, asked).capabilities() == {
        "format": "lakespace-capabilities/1",
        "stage_get": True,
        "stage_get_max_bytes": 1024,
    }
    assert asked == ["Capabilities"]
    assert _flight_session(b"[]", []).capabilities() == {}
