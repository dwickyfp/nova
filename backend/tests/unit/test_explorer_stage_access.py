"""The Database Explorer's stage routes run on the gateway's own stages.

The Explorer tree lists a schema's stages with ``SHOW STAGES``; its Files,
Insights, Access and inspector routes used to look the stage up in the
retired metadata registry, so every stage made with ``CREATE STAGE`` answered
404 ("The files could not be listed right now"). Each route now finds the
stage by schema and name in the caller's gateway session and runs ``LIST``,
``GET`` or ``REMOVE`` there; the gateway decides what the active role may do.
"""

from __future__ import annotations

from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.core import metadata_scope
from app.modules.explorer import router as explorer
from app.modules.explorer import stage_insights
from app.modules.stages import gateway

LANDING = {
    "name": "landing", "database_name": "lake", "schema_name": "sales", "type": "INTERNAL",
    "connection": None, "path": None, "owner_role": "accountadmin",
    "created_at": datetime(2026, 12, 7, 9, 17, tzinfo=UTC),
    "object_id": "01a24fcb-2a37-7476-a937-933446f92b8c",
}
FILES = [
    {"name": "orders/data_0.csv", "size": 38,
     "last_modified": datetime(2026, 12, 8, 5, 38, tzinfo=UTC), "etag": '"cf54"'},
    {"name": "notes.bin", "size": 5,
     "last_modified": datetime(2026, 12, 8, 6, 0, tzinfo=UTC), "etag": '"aa"'},
]


class FakeGateway:
    """The caller's gateway session: answers each statement, records it."""

    def __init__(self) -> None:
        self.statements: list[str] = []
        self.stages = [dict(LANDING)]
        self.files = [dict(row) for row in FILES]
        self.refuse: dict[str, str] = {}

    async def run(self, sql: str, actor: Any) -> list[dict[str, Any]]:
        self.statements.append(sql)
        for prefix, message in self.refuse.items():
            if sql.startswith(prefix):
                raise gateway.GatewayStageError(message)
        if sql == "SHOW STAGES IN ACCOUNT":
            return self.stages
        if sql.startswith("LIST "):
            like = sql.partition(" LIKE ")[2].strip("'")
            if not like:
                return self.files
            if like.endswith("%"):
                return [f for f in self.files if f["name"].startswith(like[:-1])]
            return [f for f in self.files if f["name"] == like]
        if sql.startswith("REMOVE "):
            return [{"files_removed": 1}]
        raise AssertionError(f"unexpected statement {sql}")


@pytest.fixture
def engine(monkeypatch) -> FakeGateway:
    fake = FakeGateway()
    monkeypatch.setattr(gateway, "_run", fake.run)
    monkeypatch.setattr(metadata_scope, "actor_for", lambda user: SimpleNamespace(**user))
    monkeypatch.setattr(stage_insights, "actor_for", lambda user: SimpleNamespace(**user))
    return fake


USER = {"username": "admin", "active_role": "ACCOUNTADMIN", "session_id": "s1"}


async def test_a_stage_made_with_sql_lists_its_files(engine):
    # The owner's lake.sales.@landing: the tree showed it, Files answered 404.
    answer = await explorer.get_stage_files("sales", "landing", USER, catalog="lake")
    assert answer["count"] == 2
    assert [(f["name"], f["is_dir"]) for f in answer["files"]] == [
        ("orders", True), ("notes.bin", False)]
    assert engine.statements == ["SHOW STAGES IN ACCOUNT", 'LIST @"lake"."sales"."landing"']


async def test_a_folder_lists_what_is_directly_under_it(engine):
    answer = await explorer.get_stage_files("sales", "landing", USER, prefix="orders")
    assert [f["name"] for f in answer["files"]] == ["data_0.csv"]
    assert engine.statements[-1] == "LIST @\"lake\".\"sales\".\"landing\" LIKE 'orders/%'"


async def test_a_stage_the_role_cannot_see_is_not_found_and_nothing_is_listed(engine):
    engine.stages = []
    with pytest.raises(HTTPException) as missing:
        await explorer.get_stage_files("sales", "landing", USER)
    assert missing.value.status_code == 404
    assert engine.statements == ["SHOW STAGES IN ACCOUNT"]


async def test_the_catalog_picks_one_of_two_stages_with_the_same_schema_and_name(engine):
    engine.stages.append({**LANDING, "database_name": "archive", "object_id": "other"})
    with pytest.raises(HTTPException) as ambiguous:
        await explorer.get_stage_files("sales", "landing", USER)
    assert ambiguous.value.status_code == 404
    answer = await explorer.get_stage_files("sales", "landing", USER, catalog="archive")
    assert answer["count"] == 2
    assert engine.statements[-1] == 'LIST @"archive"."sales"."landing"'


async def test_the_gateways_refusal_is_shown_with_its_message(engine):
    engine.refuse["LIST "] = "the active role analyst has no READ on stage lake.sales.landing"
    with pytest.raises(HTTPException) as refused:
        await explorer.get_stage_files("sales", "landing", USER)
    assert refused.value.status_code == 400
    assert "no READ on stage" in refused.value.detail


@pytest.mark.parametrize("action", ["read", "write", "delete", "inspect"])
async def test_an_escaping_path_is_refused_before_any_statement(engine, action):
    with pytest.raises(HTTPException) as rejected:
        if action == "read":
            await explorer.get_stage_files("sales", "landing", USER, prefix="../private")
        elif action == "write":
            await explorer.upload_stage_file(
                "sales", "landing", SimpleNamespace(filename="../private", file=object()),
                USER, filename=None, overwrite=False,
            )
        elif action == "delete":
            await explorer.delete_stage_file("sales", "landing", "../private", USER)
        else:
            await explorer.inspect_stage_file("sales", "landing", "../other/x.csv", USER)
    assert rejected.value.status_code == 400
    assert engine.statements == []


class Upload:
    """A browser's file part, read in chunks the way ``UploadFile`` is."""

    def __init__(self, filename: str, content: bytes) -> None:
        self.filename = filename
        self._content = content

    async def read(self, size: int = -1) -> bytes:
        size = len(self._content) if size < 0 else size
        chunk, self._content = self._content[:size], self._content[size:]
        return chunk


class Putter:
    """The caller's gateway session for ``PUT``: its limit, its answer."""

    def __init__(self, limit: int | None = 64) -> None:
        self.limit = limit
        self.sent: list[tuple[str, bytes, bool]] = []
        self.refusal: Exception | None = None

    async def upload_limit(self, actor: Any) -> int | None:
        return self.limit

    async def put_file(self, stage, filename, content, actor, *, overwrite=False):
        self.sent.append((filename, content, overwrite))
        if self.refusal is not None:
            raise self.refusal
        return {"name": filename, "size": len(content)}


@pytest.fixture
def putter(engine, monkeypatch) -> tuple[Putter, list[tuple[str, str, str]]]:
    from app.modules.stages import router as stages

    fake = Putter()
    monkeypatch.setattr(gateway, "upload_limit", fake.upload_limit)
    monkeypatch.setattr(gateway, "put_file", fake.put_file)
    audits: list[tuple[str, str, str]] = []

    async def audit(**fields):
        audits.append((fields["action"], fields["object_name"], fields["status"]))

    monkeypatch.setattr(stages, "write_audit_log", audit)
    return fake, audits


async def test_upload_puts_the_file_into_the_chosen_folder_and_is_audited(engine, putter):
    fake, audits = putter
    answer = await explorer.upload_stage_file(
        "sales", "landing", Upload("orders.csv", b"id\n1\n"), USER,
        filename="2026/orders.csv", overwrite=False, catalog="lake",
    )
    assert answer == {"success": True, "filename": "2026/orders.csv", "size": 5}
    assert fake.sent == [("2026/orders.csv", b"id\n1\n", False)]
    object_name = f"{LANDING['object_id']}/2026/orders.csv"
    assert audits == [
        ("UPLOAD_STAGE_FILE", object_name, "ATTEMPTED"),
        ("UPLOAD_STAGE_FILE", object_name, "SUCCESS"),
    ]


async def test_upload_keeps_the_gateways_status_and_message(engine, putter):
    fake, audits = putter
    fake.refusal = gateway.GatewayStageError(
        "file orders.csv already exists in stage landing", status_code=409)
    with pytest.raises(HTTPException) as exists:
        await explorer.upload_stage_file(
            "sales", "landing", Upload("orders.csv", b"x"), USER, filename=None, overwrite=False)
    assert (exists.value.status_code, exists.value.detail) == (
        409, "file orders.csv already exists in stage landing")
    assert audits[-1][2] == "ERROR"

    fake.refusal = None
    answer = await explorer.upload_stage_file(
        "sales", "landing", Upload("orders.csv", b"x"), USER, filename=None, overwrite=True)
    assert answer["filename"] == "orders.csv"
    assert fake.sent[-1] == ("orders.csv", b"x", True)


async def test_upload_over_the_gateways_limit_is_refused_before_put(engine, putter):
    fake, _ = putter
    fake.limit = 4
    with pytest.raises(HTTPException) as large:
        await explorer.upload_stage_file(
            "sales", "landing", Upload("big.csv", b"12345"), USER, filename=None, overwrite=False)
    assert large.value.status_code == 413
    assert "larger than 4 bytes" in large.value.detail
    assert fake.sent == []


async def test_upload_says_when_the_gateway_does_not_store_stage_files(engine, putter):
    fake, _ = putter
    fake.limit = None
    with pytest.raises(HTTPException) as refused:
        await explorer.upload_stage_file(
            "sales", "landing", Upload("a.csv", b"x"), USER, filename=None, overwrite=False)
    assert (refused.value.status_code, refused.value.detail) == (501, gateway.NO_UPLOAD)
    assert fake.sent == []


async def test_delete_removes_the_file_and_is_audited(engine, monkeypatch):
    from app.modules.stages import router as stages

    audits: list[tuple[str, str]] = []

    async def audit(**fields):
        audits.append((fields["action"], fields["status"]))

    monkeypatch.setattr(stages, "write_audit_log", audit)
    answer = await explorer.delete_stage_file("sales", "landing", "notes.bin", USER)
    assert answer == {"success": True, "filename": "notes.bin"}
    assert engine.statements[-1] == 'REMOVE @"lake"."sales"."landing"/notes.bin'
    assert audits == [("DELETE_STAGE_FILE", "ATTEMPTED"), ("DELETE_STAGE_FILE", "SUCCESS")]


def test_explorer_deletes_files_inside_stage_folders():
    route = next(r for r in explorer.router.routes if r.name == "delete_stage_file")
    match = route.path_regex.match("/databases/db/stages/raw/files/incoming/x.csv")
    assert match is not None
    assert match.group("filename") == "incoming/x.csv"


async def test_insights_count_every_file_below_the_stage(engine, monkeypatch):
    monkeypatch.setattr(stage_insights, "_statements", AsyncMock(return_value=[]))
    monkeypatch.setattr(stage_insights, "stage_pipes", AsyncMock(return_value=[]))
    result = await explorer.get_stage_insights("sales", "landing", USER, days=30)
    assert (result.files, result.bytes, result.truncated) == (2, 43, False)
    assert [(f.format, f.files) for f in result.formats] == [("CSV", 1), ("Other", 1)]
    assert result.last_upload_at == datetime(2026, 12, 8, 6, 0, tzinfo=UTC)


async def test_inspect_reads_the_file_with_get_when_the_gateway_serves_it(engine, monkeypatch):
    from app.modules.stages import attachments

    monkeypatch.setattr(attachments, "availability", AsyncMock(
        return_value={"available": True, "max_bytes": 1024, "reason": None}))
    read = AsyncMock(return_value=b"order_id,amount\n1,10\n2,20\n")
    monkeypatch.setattr(attachments, "read_gateway", read)
    monkeypatch.setattr(stage_insights, "stage_pipes", AsyncMock(return_value=[]))
    result = await explorer.inspect_stage_file("sales", "landing", "orders/data_0.csv", USER)
    assert (result.format, result.size, result.header, result.delimiter) == (
        "CSV", 38, True, "Comma")
    assert engine.statements[-1] == (
        "LIST @\"lake\".\"sales\".\"landing\" LIKE 'orders/data_0.csv'")
    assert read.await_args.args[1] == "orders/data_0.csv"


async def test_inspect_shows_the_size_only_when_get_is_not_served(engine, monkeypatch):
    from app.modules.stages import attachments

    monkeypatch.setattr(attachments, "availability", AsyncMock(
        return_value={"available": False, "max_bytes": None, "reason": "not served"}))
    read = AsyncMock()
    monkeypatch.setattr(attachments, "read_gateway", read)
    monkeypatch.setattr(stage_insights, "stage_pipes", AsyncMock(return_value=[]))
    result = await explorer.inspect_stage_file("sales", "landing", "orders/data_0.csv", USER)
    assert (result.format, result.size, result.header) == ("CSV", 38, None)
    read.assert_not_awaited()


async def test_inspect_of_a_missing_file_is_not_found(engine):
    with pytest.raises(HTTPException) as missing:
        await explorer.inspect_stage_file("sales", "landing", "orders/none.csv", USER)
    assert missing.value.status_code == 404
    assert missing.value.detail == "File 'orders/none.csv' not found"


def _grant(privilege, object_type, database, schema, name="", grantee="r"):
    return {"GRANTEE": grantee, "OBJECT_CATALOG": database, "OBJECT_DATABASE": schema,
            "OBJECT_NAME": name, "OBJECT_TYPE": object_type, "PRIVILEGE_TYPE": privilege}


def test_stage_access_follows_the_gateways_stage_privileges():
    grants = [
        _grant("READ", "STAGE", "lake", "sales", "landing", grantee="analyst"),
        _grant("WRITE", "STAGE", "lake", "sales", "landing", grantee="loader"),
        _grant("ALL", "ALL STAGES", "lake", "sales", grantee="data_eng"),
        _grant("READ", "STAGE", "lake", "sales", "other", grantee="other_stage"),
        _grant("READ", "STAGE", "lake", "crm", "landing", grantee="other_schema"),
        _grant("SELECT", "TABLE", "lake", "sales", "orders", grantee="table_reader"),
        _grant("USAGE", "DATABASE", "lake", "sales", grantee="schema_user"),
    ]
    found = stage_insights.stage_grants(grants, {"analyst": 3}, {**LANDING})
    assert [(g.role, g.read, g.write) for g in found] == [
        ("accountadmin", True, True),  # the owner role
        ("analyst", True, False),
        ("data_eng", True, True),
        ("loader", True, True),
    ]
    assert found[1].members == 3
