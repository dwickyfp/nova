from __future__ import annotations

from contextlib import asynccontextmanager
from dataclasses import dataclass
from unittest.mock import AsyncMock

import pytest

from app.core import database as core_database
from app.modules.query.dialect.parser import CommandType, parse_sql
from app.modules.query.dialect.translator import StorageConfig, translate_stage_query
from app.modules.query.service import QueryService
from app.modules.query.sql_pipeline import prepare_stage_sql
from app.modules.stages.access import StageAccessDenied, check_stage_access
from app.modules.task_orchestration.execution import (
    DelegateExecutor,
    NodeExecutionError,
    TaskSpec,
)


@pytest.mark.parametrize(
    "privileges,allowed", [(["DELETE"], True), (["SELECT"], False), ([], False)]
)
async def test_ranger_stage_delete_uses_scoped_delete_privilege(monkeypatch, privileges, allowed):
    from app.modules.access_control.service import access_control_service

    lookup = AsyncMock(return_value={"object_access": privileges})
    monkeypatch.setattr(access_control_service, "effective_access", lookup)
    kwargs = {"action": "delete", "username": "owner", "active_role": "loader"}
    stage = {"database_name": "test_db", "schema_name": "public"}
    if allowed:
        await check_stage_access(stage, **kwargs)
    else:
        with pytest.raises(StageAccessDenied):
            await check_stage_access(stage, **kwargs)
    lookup.assert_awaited_once_with(
        principal="owner", active_role="loader", resource="test_db.public"
    )


def _config(prefix: str = "db/bronze/stage") -> StorageConfig:
    return StorageConfig("s3", "http://storage", "bucket", prefix, "key", "secret")


@pytest.mark.parametrize(
    ("sql", "expected"),
    [
        ("LIST @stage", "SELECT * FROM FILES("),
        ("LIST FILES @stage/data/", "SELECT * FROM FILES("),
        ("COPY INTO t FROM @stage.data.csv", "INSERT INTO t SELECT * FROM FILES("),
        ("COPY INTO @stage.out.parquet FROM t", "INSERT INTO FILES("),
        ("INSERT INTO @stage.out.parquet SELECT * FROM t", "INSERT INTO FILES("),
    ],
)
def test_nova_commands_lower_to_starrocks_41(sql: str, expected: str) -> None:
    parsed = parse_sql(sql)
    rewritten, _ = translate_stage_query(parsed, {"stage": _config()})
    assert rewritten.startswith(expected)
    assert "@stage" not in rewritten
    if parsed.command_type == CommandType.STAGE_BROWSE:
        assert "'list_files_only'='true'" in rewritten


def test_copy_options_and_user_variables_are_not_guessed() -> None:
    assert parse_sql("COPY INTO t VALUES (@x)").stage_refs == []
    parsed = parse_sql("COPY INTO t FROM @stage.data.csv ON_ERROR = 'SKIP'")
    with pytest.raises(ValueError, match="Unsupported COPY"):
        translate_stage_query(parsed, {"stage": _config()})


async def test_csv_properties_belong_only_to_their_reference() -> None:
    sql = "SELECT * FROM @a.first.csv JOIN @b.second.csv ON 1=1"
    parsed = parse_sql(sql)
    prepared = await prepare_stage_sql(
        sql,
        parsed=parsed,
        stage_configs_by_ref={
            parsed.stage_refs[0].start: _config("a"),
            parsed.stage_refs[1].start: _config("b"),
        },
        csv_params_by_ref={
            parsed.stage_refs[0].start: {"csv.column_separator": ";"},
            parsed.stage_refs[1].start: {"csv.column_separator": "|"},
        },
    )
    assert prepared.engine_sql.count("'csv.column_separator'") == 2
    assert "'csv.column_separator'=';'" in prepared.engine_sql
    assert "'csv.column_separator'='|'" in prepared.engine_sql


@dataclass
class _Connection:
    type: str = "s3"
    endpoint: str = "http://storage"
    bucket: str = "bucket"
    region: str = "us-east-1"


async def test_authorization_precedes_secret_resolution(monkeypatch, fake_metadata_db) -> None:
    import app.modules.query.service as module
    from tests.unit.stage_metadata_fakes import install_stages

    install_stages(monkeypatch, [{
        "id": "stage-id", "name": "stage", "database_name": "db", "schema_name": "bronze",
        "storage_connection": "storage", "base_prefix": "db/bronze/stage",
    }])

    async def deny(*args, **kwargs):
        raise StageAccessDenied("Stage access denied")

    def secret(name):
        raise AssertionError("secret was resolved before authorization")

    monkeypatch.setattr(module, "check_stage_access", deny)
    monkeypatch.setattr(module, "resolve_storage_credentials", secret)
    with pytest.raises(StageAccessDenied):
        await QueryService()._resolve_stage_refs(
            parse_sql("SELECT * FROM @stage.data.csv"),
            database="db",
            schema="bronze",
            username="analyst",
            password="pw",
            role="analyst",
        )


async def test_explicit_scope_and_same_names_do_not_collide(monkeypatch, fake_metadata_db) -> None:
    import app.modules.query.service as module
    from tests.unit.stage_metadata_fakes import install_stages

    install_stages(
        monkeypatch,
        [
            {
                "id": "bronze",
                "name": "stage",
                "database_name": "db",
                "schema_name": "bronze",
                "storage_connection": "bronze_store",
                "base_prefix": "db/bronze/stage",
            },
            {
                "id": "silver",
                "name": "stage",
                "database_name": "db",
                "schema_name": "silver",
                "storage_connection": "silver_store",
                "base_prefix": "db/silver/stage",
            },
        ],
    )

    checked = []

    async def allow(stage, **kwargs):
        checked.append((stage["schema_name"], kwargs["action"]))

    monkeypatch.setattr(module, "check_stage_access", allow)
    monkeypatch.setattr(module, "require_storage_connection", lambda name: _Connection())
    monkeypatch.setattr(module, "resolve_storage_credentials", lambda name: ("key", "secret"))
    sql = "SELECT * FROM @stage.a.csv JOIN @silver.stage.b.csv ON 1=1"
    parsed, configs = await QueryService()._resolve_stage_refs(
        parse_sql(sql),
        database="db",
        schema="bronze",
        username="analyst",
        password="pw",
        role="analyst",
    )
    prepared = await prepare_stage_sql(sql, parsed=parsed, stage_configs_by_ref=configs)
    assert "db/bronze/stage/a.csv" in prepared.engine_sql
    assert "db/silver/stage/b.csv" in prepared.engine_sql
    assert checked == [("bronze", "read"), ("silver", "read")]


async def test_scoped_reference_does_not_fall_back_to_foreign_stage(
    monkeypatch, fake_metadata_db
) -> None:

    from tests.unit.stage_metadata_fakes import install_stages

    install_stages(
        monkeypatch,
        [
            {
                "id": "foreign",
                "name": "stage",
                "database_name": "other",
                "schema_name": "silver",
                "storage_connection": "storage",
                "base_prefix": "other/silver/stage",
            }
        ],
    )

    with pytest.raises(ValueError, match="not found"):
        await QueryService()._resolve_stage_refs(
            parse_sql("SELECT * FROM @stage.data.csv"),
            database="db",
            schema="bronze",
            username="analyst",
            password="pw",
            role="analyst",
        )


async def test_only_an_active_role_grants_stage_access(monkeypatch) -> None:
    from app.modules.access_control.service import access_control_service

    effective = AsyncMock(return_value={"object_access": ["SELECT"]})
    monkeypatch.setattr(access_control_service, "effective_access", effective)
    stage = {"database_name": "db", "schema_name": "bronze"}
    await check_stage_access(stage, action="read", username="user", active_role="analyst")
    assert effective.await_args.kwargs == {
        "principal": "user",
        "active_role": "analyst",
        "resource": "db.bronze",
    }
    with pytest.raises(StageAccessDenied):
        await check_stage_access(stage, action="write", username="user", active_role="analyst")
    with pytest.raises(StageAccessDenied, match="active role"):
        await check_stage_access(stage, action="read", username="user", active_role=None)


async def test_task_stage_body_never_submits_injected_credentials(monkeypatch) -> None:
    import app.modules.task_orchestration.execution as module

    @asynccontextmanager
    async def fake_conn(*args, **kwargs):
        yield object()

    class Cursor:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def execute(self, statement, params=None):
            assert statement == "USE `db`"

    async def watermark(*args, **kwargs):
        return None

    submitted = []

    async def submit(conn, statement):
        submitted.append(statement)

    executor = DelegateExecutor(credentials=object())
    monkeypatch.setattr(executor, "_activate_task_role", AsyncMock())
    monkeypatch.setattr(executor, "_owner_conn", fake_conn)
    monkeypatch.setattr(core_database.db, "system_conn", fake_conn)
    monkeypatch.setattr(module, "_dict_cursor", lambda conn: Cursor())
    monkeypatch.setattr(executor, "_latest_create_time", watermark)
    monkeypatch.setattr(executor, "_submit", submit)
    with pytest.raises(NodeExecutionError, match="persist storage credentials"):
        await executor.execute(
            TaskSpec("daily", "INSERT INTO t SELECT * FROM @stage.data.csv", "db", schema="bronze"),
            "owner",
        )
    assert submitted == []
