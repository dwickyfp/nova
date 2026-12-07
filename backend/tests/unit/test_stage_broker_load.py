"""Broker Load from stages, backup repositories on stages, and SUBMIT TASK.

Broker Load reads only stage paths: LakeSpace authorizes the active role's read
access to every stage before any storage secret is resolved, renders the
physical paths and ``WITH BROKER (<credentials>)`` only at execution, and
returns, audits and shows (``SHOW LOAD``, ``information_schema.loads``) only
``@stage`` paths. A repository lives only in a stage folder and every
repository, backup and restore statement needs ``ACCOUNTADMIN``. ``SUBMIT TASK``
becomes a LakeSpace task owned by the caller's active role.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.common.sql_guard import guard_sql
from app.modules.query.repository import QueryResult

ACCESS_KEY = "AKIALOADTESTKEY00001"
SECRET_KEY = "load-test-secret-value-0001"

LOAD_SQL = (
    'LOAD LABEL db.label1 (DATA INFILE("@raw/input/file1.csv") INTO TABLE table1 '
    'COLUMNS TERMINATED BY "," (id, name, score), '
    'DATA INFILE("@raw/input/file2.csv") INTO TABLE table2 COLUMNS TERMINATED BY "," '
    '(id, city)) WITH BROKER PROPERTIES ("timeout" = "3600")'
)
REPOSITORY_SQL = 'CREATE REPOSITORY repo1 WITH BROKER ON LOCATION "@backups/nightly/"'


# ── Broker Load: every documented clause and property is accepted ───────────

DOCUMENTED_LOADS = [
    LOAD_SQL,
    # Every data_desc clause in one description.
    'LOAD LABEL l2 (DATA INFILE("@raw/a.csv", "@raw/dir/*") NEGATIVE INTO TABLE t '
    "PARTITION (p1, p2) COLUMNS TERMINATED BY \"\\\\t\" ROWS TERMINATED BY \"\\\\n\" "
    'FORMAT AS "CSV" (skip_header = 1 trim_space = true enclose = "\\"" escape = "\\\\") '
    "(c1, c2, tmp) COLUMNS FROM PATH AS (city) SET (c3 = tmp + 1) WHERE c1 > 0)",
    'LOAD LABEL l3 (DATA INFILE("@raw/x.csv") INTO TABLE t TEMPORARY PARTITION (tp1))',
    'LOAD LABEL l4 (DATA INFILE("@raw/p/file.parquet") INTO TABLE t FORMAT AS "parquet")',
    'LOAD LABEL l5 (DATA INFILE("@raw/o/file.orc") INTO TABLE t FORMAT AS "orc")',
    'LOAD LABEL l6 (DATA INFILE("@raw/j/file.json") INTO TABLE t FORMAT AS "json" '
    '(category, price, author)) PROPERTIES ("jsonpaths" = "[\\"$.category\\",\\"$.price\\"]", '
    '"strip_outer_array" = "true", "json_root" = "$.RECORDS")',
    'LOAD LABEL l7 (DATA INFILE("@raw/dt=2020-02-17 00%3A00%3A00/example12.csv") '
    "INTO TABLE t COLUMNS FROM PATH AS (data_time))",
    # Every documented job property.
    'LOAD LABEL l8 (DATA INFILE("@raw/x.csv") INTO TABLE t) PROPERTIES ('
    '"timeout" = "60", "max_filter_ratio" = "0.1", "log_rejected_record_num" = "-1", '
    '"load_mem_limit" = "1073741824", "strict_mode" = "true", "timezone" = "UTC", '
    '"priority" = "HIGH", "partial_update" = "true", "partial_update_mode" = "row", '
    '"merge_condition" = "ts", "warehouse" = "default_warehouse")',
    'LOAD LABEL l9 (DATA INFILE("@db1.raw/x.csv") INTO TABLE t)',
    'LOAD LABEL l10 (DATA INFILE("@db1.sch.raw/{a,b}/[0-9]?.csv") INTO TABLE t)',
]


def test_the_guard_passes_loads_and_load_management():
    for sql in (LOAD_SQL, "SHOW LOAD FROM db", 'CANCEL LOAD FROM db WHERE LABEL = "l"',
                'ALTER LOAD FOR db.l PROPERTIES ("priority" = "HIGH")'):
        guard_sql(sql)


# ── Execution: read authorization before secrets, redacted output ───────────


class _Engine:
    def __init__(self, result: QueryResult | None = None):
        self.calls: list[str] = []
        self.result = result

    async def execute_as_user(self, sql, **kwargs):
        self.calls.append(sql)
        if self.result is not None:
            self.result.executed_sql = sql
            return self.result
        return QueryResult(affected_rows=0, executed_sql=sql)


def _service(monkeypatch, *, deny: set[str] = frozenset(), result: QueryResult | None = None):
    from app.modules.query import service as service_module
    from app.modules.query.service import QueryService
    from app.modules.stages.access import StageAccessDenied
    from tests.unit.stage_metadata_fakes import install_stages

    checks: list[tuple[str, str]] = []
    resolved: list[str] = []
    audits: list[dict] = []

    async def audit(**kwargs):
        audits.append(kwargs)
        return "qid"

    async def access(stage, *, action, **kwargs):
        checks.append((stage["name"], action))
        if action in deny or stage["name"] in deny:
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
    rows = [
        {"id": f"s{i}", "name": name, "database_name": "db", "schema_name": "db",
         "storage_connection": "production", "base_prefix": f"nova/stages/s{i}"}
        for i, name in enumerate(("raw", "other", "backups"))
    ]
    install_stages(monkeypatch, rows)
    service = QueryService()
    engine = _Engine(result)
    service._repo = engine
    return service, engine, SimpleNamespace(checks=checks, resolved=resolved, audits=audits)


async def _run(service, sql, role="analyst", **kwargs):
    [result] = await service.execute_statements(
        sql=sql, username="alice", encrypted_password="enc", role=role,
        database="db", schema="db", **kwargs,
    )
    return result


@pytest.mark.requires_gateway
@pytest.mark.usefixtures("fake_metadata_db")
async def test_load_runs_after_read_authorization_and_returns_only_stage_paths(monkeypatch):
    service, engine, seen = _service(monkeypatch)
    result = await _run(service, LOAD_SQL, allow_stage_export=True)
    assert result.error is None, result.error
    assert seen.checks == [("raw", "read")] * 3
    assert seen.resolved == ["production"] * 3
    (engine_sql,) = engine.calls
    assert ACCESS_KEY in engine_sql and "s3://lake/nova/stages/s0/input/file1.csv" in engine_sql
    shown = " ".join(str(v) for v in (result.executed_sql, result.original_sql, result.warnings))
    for text in (shown, repr(seen.audits)):
        assert ACCESS_KEY not in text and SECRET_KEY not in text
        assert "s3://lake" not in text and "minio:9000" not in text
    assert "@raw/input/file1.csv" in result.executed_sql


@pytest.mark.requires_gateway
@pytest.mark.usefixtures("fake_metadata_db")
async def test_load_without_read_access_is_refused_before_any_secret(monkeypatch):
    service, engine, seen = _service(monkeypatch, deny={"other"})
    sql = (
        'LOAD LABEL l (DATA INFILE("@raw/x.csv") INTO TABLE t, '
        'DATA INFILE("@other/y.csv") INTO TABLE u)'
    )
    result = await _run(service, sql, allow_stage_export=True)
    assert result.error == "Stage access denied"
    assert ("other", "read") in seen.checks
    assert seen.resolved == [] and engine.calls == []


@pytest.mark.requires_gateway
@pytest.mark.usefixtures("fake_metadata_db")
async def test_a_load_reads_and_needs_no_stage_write_access(monkeypatch):
    service, engine, seen = _service(monkeypatch, deny={"write"})
    result = await _run(service, 'LOAD LABEL l (DATA INFILE("@raw/x.csv") INTO TABLE t)')
    assert result.error is None, result.error
    assert {action for _, action in seen.checks} == {"read"}


@pytest.mark.requires_gateway
@pytest.mark.usefixtures("fake_metadata_db")
async def test_load_errors_name_the_stage(monkeypatch):
    service, engine, _ = _service(
        monkeypatch,
        result=QueryResult(error="No files were found matching s3://lake/nova/stages/s0/x.csv"),
    )
    result = await _run(service, 'LOAD LABEL l (DATA INFILE("@raw/x.csv") INTO TABLE t)')
    assert result.error == "No files were found matching @raw/x.csv"


@pytest.mark.requires_gateway
@pytest.mark.usefixtures("fake_metadata_db")
async def test_show_load_rows_name_stages_the_caller_may_read(monkeypatch):
    from app.core import config as config_module

    service, engine, _ = _service(
        monkeypatch,
        result=QueryResult(
            columns=["Label", "ErrorMsg"],
            rows=[["l1", "No files at 's3://lake/nova/stages/s0/x.csv'"],
                  ["l2", "No files at 's3://elsewhere/data/y.csv'"]],
            row_count=2,
        ),
    )
    monkeypatch.setattr(
        config_module, "require_storage_connection", lambda name: SimpleNamespace(bucket="lake")
    )
    from app.modules.stages import metadata_service

    async def allowed(*args, **kwargs):
        return None

    monkeypatch.setattr(metadata_service, "check_stage_access", allowed, raising=False)
    result = await _run(service, "SHOW LOAD FROM db")
    assert result.rows == [
        ["l1", "No files at '@raw/x.csv'"],
        ["l2", "No files at '<external location>'"],
    ]


BACKUP_STATEMENTS = [
    REPOSITORY_SQL,
    "DROP REPOSITORY repo1",
    "SHOW REPOSITORIES",
    "BACKUP DATABASE db SNAPSHOT s1 TO repo1 ON (TABLE t)",
    "CANCEL BACKUP FROM db",
    "SHOW BACKUP FROM db",
    "RESTORE SNAPSHOT db.s1 FROM repo1 ON (TABLE t) PROPERTIES ('backup_timestamp' = 'x')",
    "CANCEL RESTORE FROM db",
    "SHOW RESTORE FROM db",
    "SHOW SNAPSHOT ON repo1",
]


@pytest.mark.requires_gateway
@pytest.mark.usefixtures("fake_metadata_db")
@pytest.mark.parametrize("sql", BACKUP_STATEMENTS)
async def test_backup_statements_need_accountadmin_before_any_stage_or_secret(monkeypatch, sql):
    service, engine, seen = _service(monkeypatch)
    for role in ("analyst", "user_admin", "SECURITYADMIN"):
        result = await _run(service, sql, role=role, allow_stage_export=True,
                            confirm_destructive=True)
        assert result.error and "ACCOUNTADMIN" in result.error
    assert engine.calls == [] and seen.checks == [] and seen.resolved == []
    result = await _run(service, sql, role="ACCOUNTADMIN", allow_stage_export=True,
                        confirm_destructive=True)
    assert result.error is None, result.error
    assert len(engine.calls) == 1


@pytest.mark.requires_gateway
@pytest.mark.usefixtures("fake_metadata_db")
async def test_create_repository_checks_stage_write_before_secrets(monkeypatch):
    service, engine, seen = _service(monkeypatch, deny={"write"})
    result = await _run(service, REPOSITORY_SQL, role="ACCOUNTADMIN", allow_stage_export=True)
    assert result.error == "Stage access denied"
    assert seen.checks == [("backups", "write")] and seen.resolved == []
    assert engine.calls == []


@pytest.mark.requires_gateway
@pytest.mark.usefixtures("fake_metadata_db")
async def test_create_repository_output_and_audit_hide_location_and_credentials(monkeypatch):
    service, engine, seen = _service(monkeypatch)
    result = await _run(service, REPOSITORY_SQL, role="ACCOUNTADMIN", allow_stage_export=True)
    assert result.error is None, result.error
    (engine_sql,) = engine.calls
    assert SECRET_KEY in engine_sql and "s3a://lake/nova/stages/s2/nightly" in engine_sql
    for text in (str(result.executed_sql), repr(seen.audits)):
        assert SECRET_KEY not in text and ACCESS_KEY not in text and "s3a://" not in text
    assert "@backups/nightly" in result.executed_sql


@pytest.mark.requires_gateway
@pytest.mark.usefixtures("fake_metadata_db")
async def test_repository_needs_a_context_that_may_write_to_stages(monkeypatch):
    service, engine, seen = _service(monkeypatch)
    result = await _run(service, REPOSITORY_SQL, role="ACCOUNTADMIN")
    assert result.error and engine.calls == [] and seen.resolved == []
