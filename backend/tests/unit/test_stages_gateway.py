"""Stages on the LakeSpace engine: the gateway's stages, served by the Stages API.

Every request runs ``SHOW STAGES``, the stage DDL, ``LIST`` or ``REMOVE`` in the
caller's own gateway session under the active role. The app's stage
registrations and storage client are never reached, and the API never sees
a storage location.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import UTC, datetime
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.core.exceptions import StarRocksError
from app.modules.access_control.security_context import SecurityContext
from app.modules.query.repository import QueryResult
from app.modules.stages import gateway, router
from app.modules.stages.gateway import GatewayStageError
from app.modules.stages.schemas import StageCreate

USER = {
    "username": "alice",
    "encrypted_password": "never-used-on-the-gateway",
    "session_id": "sid-1",
    "active_role": "LOADER",
    "assigned_roles": ["LOADER"],
    "roles": ["LOADER"],
    "default_role": "LOADER",
    "security_context_version": 4,
}
ACTOR = SecurityContext.from_session(USER)
# The columns of SHOW STAGES (lakespace-sql plan/stages.rs `schema`).
STAGE_COLUMNS = [
    "name", "database_name", "schema_name", "type", "connection", "path", "format",
    "revision", "owner_role", "created_at", "comment", "object_id",
]
# The columns of LIST (lakespace-sql plan/stages.rs `files_batch`).
FILE_COLUMNS = ["name", "size", "last_modified", "etag"]
CREATED = datetime(2026, 12, 7, 8, 0, tzinfo=UTC)


def stage_row(name: str, object_id: str, *, connection: str | None = None) -> list:
    kind = "EXTERNAL" if connection else "INTERNAL"
    return [
        name, "sales", "public", kind, connection, None, None, 1, "LOADER", CREATED, None,
        object_id,
    ]


class Session:
    def __init__(self, engine: Engine) -> None:
        self.engine = engine

    async def execute(self, sql: str, *, role: str, **_: object) -> QueryResult:
        self.engine.statements.append((sql, role))
        if self.engine.refuse and not sql.startswith("SHOW STAGES"):
            raise StarRocksError(self.engine.refuse)
        result = QueryResult(executed_sql=sql)
        if sql.startswith("SHOW STAGES"):
            result.columns = STAGE_COLUMNS
            result.rows = self.engine.stages
        elif sql.startswith("LIST "):
            result.columns = FILE_COLUMNS
            result.rows = self.engine.files
        elif sql.startswith("REMOVE "):
            result.columns = ["files_removed"]
            result.rows = [[self.engine.removed]]
        elif sql.startswith("CREATE STAGE"):
            self.engine.stages.append(stage_row("landing", "stg-new"))
        return result

    async def gateway_capabilities(self) -> dict:
        return self.engine.capabilities

    async def put_file(self, sql: str, content: bytes, *, role: str) -> int:
        self.engine.statements.append((sql, role))
        self.engine.uploaded.append(content)
        if self.engine.put_refusal is not None:
            raise self.engine.put_refusal
        return 1


class Engine:
    name = "lakespace"
    signs_in_by_identity = True

    def __init__(self) -> None:
        self.statements: list[tuple[str, str]] = []
        self.opened: list[tuple[str, str, SecurityContext | None]] = []
        self.stages: list[list] = []
        self.files: list[list] = []
        self.removed = 1
        self.refuse = ""
        self.capabilities: dict = {
            "format": "lakespace-capabilities/1", "stage_put": True,
            "stage_put_max_bytes": 16,
        }
        self.uploaded: list[bytes] = []
        self.put_refusal: Exception | None = None

    def connect_as_caller(self, username, password, *, database=None, identity=None):
        self.opened.append((username, password, identity))

        @asynccontextmanager
        async def session():
            yield Session(self)

        return session()

    def admin(self, purpose):  # pragma: no cover - must never be reached
        raise AssertionError(f"admin({purpose}) on LakeSpace")


class NoStageService:
    """The app's stage registrations and storage: never reached on LakeSpace."""

    def __getattr__(self, name: str):
        raise AssertionError(f"stage_service.{name} on LakeSpace")


@pytest.fixture
def engine(monkeypatch) -> Engine:
    from app.sql_frontend import engine as engine_package

    fake = Engine()
    monkeypatch.setattr(engine_package, "current_engine", lambda: fake, raising=False)
    monkeypatch.setattr(router, "stage_service", NoStageService(), raising=False)
    return fake


@pytest.fixture
def audit(monkeypatch) -> AsyncMock:
    recorded = AsyncMock()
    monkeypatch.setattr(router, "write_audit_log", recorded)
    return recorded


@pytest.fixture
def configured(monkeypatch) -> None:
    """``production`` is a storage connection of the server configuration."""
    from app.core import config

    def require(name: str):
        if name != "production":
            raise ValueError("Storage connection is not configured")
        return object()

    monkeypatch.setattr(config, "require_storage_connection", require)


async def test_the_list_is_the_callers_show_stages_without_a_location(engine) -> None:
    engine.stages = [
        stage_row("landing", "stg-1"),
        stage_row("vendor_feed", "stg-2", connection="vendor_s3"),
    ]
    listed = await router.list_stages(USER)
    assert engine.opened == [("alice", "", ACTOR)]
    assert engine.statements == [("SHOW STAGES IN ACCOUNT", "LOADER")]
    assert listed.count == 2
    first, second = listed.stages
    assert (first.id, first.name, first.database_name, first.schema_name) == (
        "stg-1", "landing", "sales", "public"
    )
    assert first.storage_connection == ""
    assert second.storage_connection == "vendor_s3"
    assert first.created_at == CREATED
    assert "location" not in first.model_dump()


async def test_a_stage_the_role_cannot_see_is_not_found(engine) -> None:
    engine.stages = [stage_row("landing", "stg-1")]
    assert (await router.get_stage("stg-1", USER)).name == "landing"
    with pytest.raises(HTTPException) as missing:
        await router.get_stage("stg-other", USER)
    assert missing.value.status_code == 404


async def test_create_runs_create_stage_as_the_caller_and_audits_it(
    engine, audit, configured
) -> None:
    body = StageCreate(
        name="landing", database_name="sales", schema_name="public",
        storage_connection="production",
    )
    created = await router.create_stage(body, USER)
    assert engine.statements[0] == ('CREATE STAGE "sales"."public"."landing"', "LOADER")
    assert engine.statements[1] == (
        """SHOW STAGES LIKE 'landing' IN SCHEMA "sales"."public\"""", "LOADER"
    )
    assert (created.id, created.name) == ("stg-new", "landing")
    assert [call.kwargs["status"] for call in audit.await_args_list] == [
        "ATTEMPTED", "SUCCESS"
    ]
    assert audit.await_args.kwargs["action"] == "CREATE_STAGE"
    assert audit.await_args.kwargs["user_name"] == "alice"
    assert audit.await_args.kwargs["active_role"] == "LOADER"


def test_an_account_connection_makes_an_external_stage_with_its_path(configured) -> None:
    sql = gateway.create_statement(
        {
            "name": "vendor_feed", "database_name": "sales", "schema_name": "public",
            "storage_connection": "vendor_s3", "base_prefix": "/daily/orders/",
        }
    )
    assert sql == (
        'CREATE STAGE "sales"."public"."vendor_feed" CONNECTION = "vendor_s3" '
        "PATH = 'daily/orders'"
    )


async def test_the_gateways_refusal_is_returned_and_audited_as_an_error(
    engine, audit, configured
) -> None:
    engine.refuse = "role LOADER does not hold CREATE STAGE on sales.public"
    body = StageCreate(
        name="landing", database_name="sales", schema_name="public",
        storage_connection="production",
    )
    with pytest.raises(GatewayStageError, match="does not hold CREATE STAGE"):
        await router.create_stage(body, USER)
    assert audit.await_args.kwargs["status"] == "ERROR"
    assert audit.await_args.kwargs["error_message"] == "GatewayStageError"


async def test_delete_drops_the_stage_named_by_its_object_id(engine, audit) -> None:
    engine.stages = [stage_row("landing", "stg-1")]
    answer = await router.delete_stage("stg-1", USER)
    assert engine.statements[-1] == ('DROP STAGE "sales"."public"."landing"', "LOADER")
    assert answer["success"] is True
    assert audit.await_args.kwargs["action"] == "DELETE_STAGE"
    assert audit.await_args.kwargs["status"] == "SUCCESS"


async def test_files_are_listed_one_folder_at_a_time(engine) -> None:
    engine.stages = [stage_row("landing", "stg-1")]
    engine.files = [
        ["incoming/2026/a.csv", 10, CREATED, "e1"],
        ["incoming/b.csv", 20, CREATED, "e2"],
        ["incoming_old/c.csv", 30, CREATED, "e3"],
        ["top.csv", 5, None, "e4"],
    ]
    root = await router.list_files("stg-1", prefix="", user=USER)
    assert engine.statements[-1] == ('LIST @"sales"."public"."landing"', "LOADER")
    assert [(f["name"], f["is_dir"]) for f in root["files"]] == [
        ("incoming", True), ("incoming_old", True), ("top.csv", False)
    ]

    inside = await router.list_files("stg-1", prefix="incoming", user=USER)
    assert engine.statements[-1] == (
        "LIST @\"sales\".\"public\".\"landing\" LIKE 'incoming/%'", "LOADER"
    )
    assert inside["files"] == [
        {"name": "2026", "size": 0, "last_modified": None, "is_dir": True},
        {
            "name": "b.csv", "size": 20, "last_modified": CREATED.isoformat(),
            "is_dir": False,
        },
    ]


async def test_remove_deletes_one_file_and_audits_it(engine, audit) -> None:
    engine.stages = [stage_row("landing", "stg-1")]
    answer = await router.delete_file("stg-1", "incoming/b.csv", USER)
    assert engine.statements[-1] == (
        'REMOVE @"sales"."public"."landing"/incoming/b.csv', "LOADER"
    )
    assert answer["success"] is True
    assert audit.await_args.kwargs["action"] == "DELETE_STAGE_FILE"
    assert audit.await_args.kwargs["object_name"] == "stg-1/incoming/b.csv"
    assert audit.await_args.kwargs["status"] == "SUCCESS"

    engine.removed = 0
    with pytest.raises(HTTPException) as missing:
        await router.delete_file("stg-1", "incoming/gone.csv", USER)
    assert missing.value.status_code == 404
    assert audit.await_args.kwargs["status"] == "ERROR"


@pytest.mark.parametrize(
    "path", ["../other/x.csv", "a b.csv", "x.csv;DROP", "a/(b).csv", "@s/x", "'q'.csv", "/"]
)
async def test_a_path_the_gateway_cannot_name_is_refused_before_any_statement(
    engine, path
) -> None:
    engine.stages = [stage_row("landing", "stg-1")]
    with pytest.raises(GatewayStageError, match="Invalid filename"):
        await router.delete_file("stg-1", path, USER)
    assert not any(sql.startswith("REMOVE") for sql, _ in engine.statements)


class Upload:
    def __init__(self, filename: str, content: bytes) -> None:
        self.filename = filename
        self._content = content

    async def read(self, size: int = -1) -> bytes:
        size = len(self._content) if size < 0 else size
        chunk, self._content = self._content[:size], self._content[size:]
        return chunk


def test_put_names_the_file_and_the_folder_below_the_stage() -> None:
    stage = {"database_name": "sales", "schema_name": "public", "name": "landing"}
    assert gateway.put_statement(stage, "2026/q4/a_1.csv", overwrite=False) == (
        "PUT 'file://a_1.csv' @\"sales\".\"public\".\"landing\"/2026/q4 OVERWRITE = FALSE"
    )
    assert gateway.put_statement(stage, "a.csv", overwrite=True) == (
        "PUT 'file://a.csv' @\"sales\".\"public\".\"landing\" OVERWRITE = TRUE"
    )
    for unsafe in ("../a.csv", "it's.csv", ""):
        with pytest.raises(GatewayStageError, match="Invalid filename"):
            gateway.put_statement(stage, unsafe, overwrite=False)


async def test_upload_puts_the_file_as_the_caller_and_audits_it(engine, audit) -> None:
    engine.stages = [stage_row("landing", "stg-1")]
    answer = await router.upload_file(
        "stg-1", file=Upload("C:\\drops\\a.csv", b"id\n1\n"), user=USER, path="2026/",
        overwrite=False,
    )
    assert answer == {"success": True, "filename": "2026/a.csv", "size": 5}
    assert engine.statements[-1] == (
        "PUT 'file://a.csv' @\"sales\".\"public\".\"landing\"/2026 OVERWRITE = FALSE",
        "LOADER",
    )
    assert engine.uploaded == [b"id\n1\n"]
    assert [call.kwargs["status"] for call in audit.await_args_list] == ["ATTEMPTED", "SUCCESS"]
    assert {call.kwargs["action"] for call in audit.await_args_list} == {"UPLOAD_STAGE_FILE"}
    assert audit.await_args_list[0].kwargs["object_name"] == "stg-1/2026/a.csv"


@pytest.mark.parametrize(
    ("code", "status"),
    [
        ("LAKESPACE_OBJECT_EXISTS", 409),
        ("LAKESPACE_PERMISSION_DENIED", 403),
        ("LAKESPACE_OBJECT_NOT_FOUND", 404),
        ("LAKESPACE_FEATURE_UNSUPPORTED", 501),
        ("LAKESPACE_INVALID_PROPERTY", 400),
    ],
)
async def test_the_gateways_refusal_of_put_keeps_its_message_and_status(
    engine, audit, code, status
) -> None:
    engine.stages = [stage_row("landing", "stg-1")]
    engine.put_refusal = StarRocksError(
        "raw transport text", engine_error={"code": code, "message": "the gateway says no"}
    )
    with pytest.raises(HTTPException) as refused:
        await router.upload_file(
            "stg-1", file=Upload("a.csv", b"x"), user=USER, path="", overwrite=False
        )
    assert (refused.value.status_code, refused.value.detail) == (status, "the gateway says no")
    assert audit.await_args_list[-1].kwargs["status"] == "ERROR"


async def test_a_file_over_the_gateways_limit_is_refused_before_put(engine, audit) -> None:
    engine.stages = [stage_row("landing", "stg-1")]
    with pytest.raises(HTTPException) as large:
        await router.upload_file(
            "stg-1", file=Upload("big.csv", b"x" * 17), user=USER, path="", overwrite=False
        )
    assert large.value.status_code == 413
    assert large.value.detail == (
        "big.csv is larger than 16 bytes, the largest file this LakeSpace gateway "
        "accepts in a stage"
    )
    assert engine.uploaded == []


@pytest.mark.parametrize(
    "capabilities",
    [
        {"format": "lakespace-capabilities/1", "stage_put": False, "stage_put_max_bytes": None},
        {"format": "lakespace-capabilities/1"},
        {"format": "lakespace-capabilities/1", "stage_put": True, "stage_put_max_bytes": True},
        {"format": "other/1", "stage_put": True, "stage_put_max_bytes": 16},
    ],
)
async def test_upload_is_not_available_where_the_gateway_stores_no_files(
    engine, audit, capabilities
) -> None:
    engine.stages = [stage_row("landing", "stg-1")]
    engine.capabilities = capabilities
    with pytest.raises(HTTPException) as refused:
        await router.upload_file(
            "stg-1", file=Upload("a.csv", b"x"), user=USER, path="", overwrite=False
        )
    assert (refused.value.status_code, refused.value.detail) == (501, gateway.NO_UPLOAD)
    assert engine.uploaded == []


async def test_a_stage_the_role_cannot_see_takes_no_upload(engine, audit) -> None:
    with pytest.raises(HTTPException) as missing:
        await router.upload_file(
            "stg-9", file=Upload("a.csv", b"x"), user=USER, path="", overwrite=False
        )
    assert missing.value.status_code == 404
    assert engine.uploaded == []
    audit.assert_not_awaited()


async def test_download_is_refused_on_lakespace(engine) -> None:
    with pytest.raises(HTTPException) as refused:
        await router.download_file("stg-1", "a.csv", USER)
    assert refused.value.status_code == 400
    assert refused.value.detail == gateway.NO_FILE_DOWNLOAD
    assert engine.statements == []
