"""Unload to a stage: INSERT INTO FILES, SELECT ... INTO OUTFILE, EXPORT TABLE.

The target is always a stage path. LakeSpace authorizes the active role's write
access to the stage before any storage secret is resolved, renders the
physical path and credentials only at execution, asks for confirmation, and
returns, audits and reports only the ``@stage`` form. Storage URLs, inline
credentials and broker settings are refused, and read-only contexts refuse
every unload form as before.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.common.sql_guard import guard_sql
from app.core.exceptions import ForbiddenSQLError
from app.modules.query.repository import QueryResult

ACCESS_KEY = "AKIAUNLOADTESTKEY0001"
SECRET_KEY = "unload-test-secret-value-0001"

FILES_SQL = (
    "INSERT INTO FILES('path'='@exports/daily/', 'format'='parquet', "
    "'compression'='zstd', 'single'='true') SELECT * FROM sales"
)
OUTFILE_SQL = (
    "SELECT * FROM sales INTO OUTFILE '@exports/daily/sales_' FORMAT AS CSV "
    "PROPERTIES('column_separator'=',', 'max_file_size'='104857600')"
)
EXPORT_SQL = (
    "EXPORT TABLE sales PARTITION (p1) (id, amount) TO '@exports/daily/' "
    "PROPERTIES('column_separator'=',', 'timeout'='600') WITH BROKER"
)
COPY_SQL = "COPY INTO @exports/daily/ FROM (SELECT * FROM sales)"
INSERT_STAGE_SQL = "INSERT INTO @exports/daily/ SELECT * FROM sales"

ALL_FORMS = [FILES_SQL, OUTFILE_SQL, EXPORT_SQL, COPY_SQL, INSERT_STAGE_SQL]
UNLOAD_FORMS = [FILES_SQL, OUTFILE_SQL, EXPORT_SQL]


# ── Read-only contexts keep refusing every form ─────────────────────────────


@pytest.mark.parametrize("sql", ALL_FORMS)
def test_read_only_contexts_refuse_every_unload_form(sql):
    with pytest.raises(ForbiddenSQLError, match="not read-only"):
        guard_sql(sql)


@pytest.mark.parametrize("sql", ALL_FORMS)
def test_the_worksheet_guard_passes_unload_to_the_frontend(sql):
    guard_sql(sql, allow_stage_export=True)


def test_raw_export_is_refused_even_by_the_guard():
    with pytest.raises(ForbiddenSQLError, match="EXPORT TABLE"):
        guard_sql("EXPORT TABLE t TO 's3a://bucket/x/' WITH BROKER")
    with pytest.raises(ForbiddenSQLError, match="EXPORT TABLE"):
        guard_sql("export /* x */ table t TO 's3a://bucket/x/'")
    guard_sql("SELECT 'EXPORT TABLE t' AS note")


# ── Execution: write authorization before secrets, redacted output ───────────


class _Engine:
    def __init__(self):
        self.calls: list[str] = []

    async def execute_as_user(self, sql, **kwargs):
        self.calls.append(sql)
        return QueryResult(affected_rows=6, executed_sql=sql)


def _service(monkeypatch, *, deny: set[str] = frozenset()):
    from app.modules.query import service as service_module
    from app.modules.query.service import QueryService
    from app.modules.stages.access import StageAccessDenied
    from tests.unit.stage_metadata_fakes import install_stages

    checks: list[str] = []
    resolved: list[str] = []
    audits: list[dict] = []

    async def audit(**kwargs):
        audits.append(kwargs)
        return "qid"

    async def access(stage, *, action, **kwargs):
        checks.append(action)
        if action in deny:
            raise StageAccessDenied("Stage access denied")

    def credentials(name):
        resolved.append(name)
        return ACCESS_KEY, SECRET_KEY

    monkeypatch.setattr(service_module, "write_audit_log", audit)
    monkeypatch.setattr(service_module, "session_password", lambda value: "pw")
    monkeypatch.setattr(service_module, "check_stage_access", access)
    monkeypatch.setattr(
        service_module,
        "require_storage_connection",
        lambda name: SimpleNamespace(
            type="s3", endpoint="http://minio:9000", bucket="lake", region="us-east-1"
        ),
    )
    monkeypatch.setattr(service_module, "resolve_storage_credentials", credentials)
    install_stages(monkeypatch, [{
        "id": "s1", "name": "exports", "database_name": "db", "schema_name": "db",
        "storage_connection": "production", "base_prefix": "nova/stages/s1",
    }])
    service = QueryService()
    engine = _Engine()
    service._repo = engine
    return service, engine, SimpleNamespace(
        checks=checks, resolved=resolved, audits=audits
    )


async def _run(service, sql, **kwargs):
    [result] = await service.execute_statements(
        sql=sql, username="alice", encrypted_password="enc", role="analyst",
        database="db", schema="db", **kwargs,
    )
    return result


@pytest.mark.requires_gateway
@pytest.mark.usefixtures("fake_metadata_db")
@pytest.mark.parametrize("sql", UNLOAD_FORMS)
async def test_unload_runs_after_write_authorization_and_returns_only_stage_paths(
    monkeypatch, sql
):
    service, engine, seen = _service(monkeypatch)
    result = await _run(service, sql, allow_stage_export=True, confirm_destructive=True)
    assert result.error is None, result.error
    assert seen.checks == ["write"]
    assert seen.resolved == ["production"]
    (engine_sql,) = engine.calls
    assert ACCESS_KEY in engine_sql and "lake/nova/stages/s1/daily/" in engine_sql
    shown = " ".join(str(value) for value in (
        result.executed_sql, result.original_sql, result.warnings, result.error,
    ))
    audit_text = repr(seen.audits)
    for text in (shown, audit_text):
        assert ACCESS_KEY not in text and SECRET_KEY not in text
        assert "s3://lake" not in text and "s3a://lake" not in text
    assert "@exports/daily/" in result.executed_sql


@pytest.mark.requires_gateway
@pytest.mark.usefixtures("fake_metadata_db")
@pytest.mark.parametrize("sql", UNLOAD_FORMS)
async def test_unload_without_stage_write_access_is_refused_before_secrets(monkeypatch, sql):
    service, engine, seen = _service(monkeypatch, deny={"write"})
    result = await _run(service, sql, allow_stage_export=True, confirm_destructive=True)
    assert result.error == "Stage access denied"
    assert seen.checks == ["write"]
    assert seen.resolved == [] and engine.calls == []
    assert "__nova_stage_" not in str(result.executed_sql)


@pytest.mark.requires_gateway
@pytest.mark.usefixtures("fake_metadata_db")
async def test_read_access_alone_does_not_allow_an_unload(monkeypatch):
    service, engine, seen = _service(monkeypatch, deny={"write"})
    ok = await _run(service, "SELECT * FROM @exports/daily/a.parquet", allow_stage_export=True)
    assert ok.error is None and seen.checks == ["read"]
    refused = await _run(service, FILES_SQL, allow_stage_export=True, confirm_destructive=True)
    assert refused.error == "Stage access denied"


@pytest.mark.requires_gateway
@pytest.mark.usefixtures("fake_metadata_db")
@pytest.mark.parametrize("sql", UNLOAD_FORMS)
async def test_unload_without_confirmation_asks_for_it(monkeypatch, sql):
    service, engine, seen = _service(monkeypatch)
    result = await _run(service, sql, allow_stage_export=True)
    assert result.needs_confirmation is True
    assert engine.calls == [] and seen.checks == [] and seen.resolved == []


@pytest.mark.requires_gateway
@pytest.mark.usefixtures("fake_metadata_db")
@pytest.mark.parametrize("sql", ALL_FORMS)
async def test_contexts_without_stage_export_refuse(monkeypatch, sql):
    service, engine, seen = _service(monkeypatch)
    result = await _run(service, sql, confirm_destructive=True)
    assert result.error and "not read-only" in result.error
    assert engine.calls == [] and seen.resolved == []
