"""External catalog (04i) and stage (06) insights, access and file inspection."""

from __future__ import annotations

import io
import json
from datetime import UTC, datetime
from unittest.mock import AsyncMock

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from app.modules.explorer import catalog_insights, stage_insights
from app.modules.explorer.catalog_insights import catalog_grants, catalog_references, rank
from app.modules.explorer.stage_insights import (
    iceberg_metadata,
    loads,
    parquet_rows,
    pipe_path,
    sniff_delimited,
    stage_grants,
    stage_paths,
    summarize,
)


def _row(sql, status="SUCCESS", role="ANALYST"):
    return {"sql_text": sql, "status": status, "active_role": role,
            "event_time": datetime(2026, 12, 1, tzinfo=UTC), "user_name": "dwicky"}


# ── 04i: most queried tables ─────────────────────────────────────────────


def test_catalog_references_need_the_catalog_qualifier():
    sql = ("SELECT * FROM snowflake_prod.ANALYTICS.FCT_USAGE u "
           "JOIN `snowflake_prod`.`FINANCE`.`GL_ENTRIES` g ON 1=1 "
           "JOIN ANALYTICS.FCT_INVOICE i ON 1=1 JOIN other.snowflake_prod.X.Y z ON 1=1")
    assert catalog_references(sql, "snowflake_prod") == {
        ("ANALYTICS", "FCT_USAGE"), ("FINANCE", "GL_ENTRIES")}


def test_rank_counts_listed_relations_once_per_statement_and_skips_errors():
    visible = {"ANALYTICS": {"FCT_USAGE", "FCT_INVOICE"}, "FINANCE": {"GL_ENTRIES"}}
    rows = [
        _row("SELECT * FROM snowflake_prod.analytics.fct_usage a, "
             "snowflake_prod.ANALYTICS.FCT_USAGE b"),
        _row("SELECT * FROM snowflake_prod.ANALYTICS.FCT_USAGE"),
        _row("SELECT * FROM snowflake_prod.ANALYTICS.FCT_INVOICE"),
        _row("SELECT * FROM snowflake_prod.ANALYTICS.FCT_INVOICE", status="ERROR"),
        # Not listed for the caller: never named, never counted.
        _row("SELECT * FROM snowflake_prod.HR.SALARIES"),
    ]
    ranked = rank(rows, "snowflake_prod", visible)
    assert [(item.label, item.count) for item in ranked] == [
        ("ANALYTICS.FCT_USAGE", 2), ("ANALYTICS.FCT_INVOICE", 1)]


async def test_catalog_insights_reads_the_callers_audit(monkeypatch):
    statements = AsyncMock(return_value=[_row("SELECT 1 FROM snowflake_prod.A.T")])
    monkeypatch.setattr(catalog_insights, "_statements", statements)
    result = await catalog_insights.catalog_insights(
        {"username": "u", "active_role": "ANALYST"}, "snowflake_prod", {"A": {"T"}}, 30)
    assert result.scope == "own"
    assert [(i.label, i.count) for i in result.most_queried] == [("A.T", 1)]
    assert statements.await_args.args[1] == "snowflake_prod"


# ── 04i: access ───────────────────────────────────────────────────────────


def _policy(resources, roles, accesses, *, enabled=True, kind=0, by="sara"):
    return {"isEnabled": enabled, "policyType": kind, "updatedBy": by,
            "resources": {key: {"values": values} for key, values in resources.items()},
            "policyItems": [{"roles": roles, "accesses": [{"type": a} for a in accesses]}]}


POLICIES = [
    _policy({"catalog": ["snowflake_prod"], "database": ["*"], "table": ["*"]},
            ["DATA_ENG"], ["select", "insert"]),
    _policy({"catalog": ["snowflake_*"], "database": ["ANALYTICS"], "table": ["*"]},
            ["ANALYST"], ["select"]),
    _policy({"catalog": ["snowflake_prod"], "database": ["FINANCE"], "table": ["GL_ENTRIES"]},
            ["FINANCE"], ["select"]),
    _policy({"catalog": ["postgres_crm"], "database": ["*"]}, ["CRM"], ["select"]),
    _policy({"catalog": ["snowflake_prod"]}, ["OFF"], ["select"], enabled=False),
    _policy({"catalog": ["snowflake_prod"]}, ["MASKED"], ["select"], kind=1),
]


def test_catalog_grants_name_the_widest_level():
    grants = catalog_grants(POLICIES, [{"name": "ANALYST", "users": ["a", "b"]}],
                            "snowflake_prod")
    assert [(g.role, g.privileges, g.how) for g in grants] == [
        ("ANALYST", ["SELECT"], "Schema rule · ANALYTICS"),
        ("DATA_ENG", ["INSERT", "SELECT"], "Catalog rule"),
        ("FINANCE", ["SELECT"], "Table rule · FINANCE"),
    ]
    assert grants[0].members == 2 and grants[0].granted_by == "sara"


def test_schema_grants_keep_rules_reaching_that_schema():
    grants = catalog_grants(POLICIES, [], "snowflake_prod", "FINANCE")
    assert [(g.role, g.how) for g in grants] == [
        ("DATA_ENG", "Catalog rule"),
        ("FINANCE", "Table rule · GL_ENTRIES"),
    ]
    excluded = _policy({"catalog": ["default_catalog"], "database": ["sales_db"]},
                       ["OTHER"], ["select"])
    excluded["resources"]["database"]["isExcludes"] = True
    schema_rule = [_policy({"catalog": ["default_catalog"], "database": ["sales_*"],
                            "table": ["*"]}, ["ANALYST"], ["select"]), excluded]
    assert [(g.role, g.how) for g in catalog_grants(schema_rule, [], "default_catalog",
                                                    "sales_db")] == [("ANALYST", "Schema rule")]


@pytest.mark.parametrize("admin, roles", [(True, ["ANALYST", "DATA_ENG", "FINANCE"]),
                                          (False, ["ANALYST"])])
async def test_catalog_access_shows_others_roles_only_to_a_security_admin(
    monkeypatch, admin, roles
):
    from app.modules.access_control.service import access_control_service
    from app.modules.explorer import access

    monkeypatch.setattr(access_control_service, "list_managed_policies",
                        AsyncMock(return_value=POLICIES))
    monkeypatch.setattr(access_control_service, "list_roles", AsyncMock(return_value=[]))
    monkeypatch.setattr(access, "_is_security_admin", lambda user: admin)
    result = await catalog_insights.catalog_access({"active_role": "ANALYST"}, "snowflake_prod")
    assert result.scope == ("all" if admin else "own")
    assert [g.role for g in result.grants] == roles


# ── 06: stage statements, pipes and files ─────────────────────────────────


def test_stage_paths_read_the_documented_at_stage_form():
    sql = ("SELECT * FROM @raw_stage/crm/orders_2026_11.csv UNION ALL "
           "SELECT * FROM @sales_db.raw_stage/crm/orders_2026_10.csv UNION ALL "
           "SELECT * FROM @raw_stage_old/x.csv")
    assert stage_paths(sql, "raw_stage", "sales_db") == {
        "crm/orders_2026_11.csv", "crm/orders_2026_10.csv"}
    assert stage_paths("LIST @raw_stage", "raw_stage", "sales_db") == {"/"}


def test_a_pipe_loads_the_files_its_pattern_names():
    ddl = ("CREATE PIPE sales_db.orders_pipe AS INSERT INTO orders "
           "SELECT * FROM @raw_stage/crm/orders_*.csv")
    pattern = pipe_path(ddl, "raw_stage", "sales_db")
    assert pattern == "crm/orders_*.csv"
    assert loads(pattern, "crm/orders_2026_11.csv")
    assert not loads(pattern, "crm/accounts.json")
    assert loads("crm/", "crm/accounts.json")
    assert loads("/", "anything.csv")
    assert not loads(None, "a.csv")
    assert pipe_path("CREATE PIPE p AS INSERT INTO t SELECT * FROM FILES()", "raw_stage",
                     "sales_db") is None


def test_summarize_counts_formats_paths_and_roles():
    files = [
        {"name": "crm/a.csv", "size": 10, "last_modified": "2026-12-05T06:02:00+00:00"},
        {"name": "crm/b.csv", "size": 20, "last_modified": "2026-11-01T06:02:00+00:00"},
        {"name": "eu/e.parquet", "size": 40, "last_modified": None},
        {"name": "readme", "size": 1, "last_modified": None},
    ]
    rows = [_row("SELECT * FROM @raw_stage/crm/a.csv"), _row("SELECT * FROM @raw_stage/crm/a.csv",
            role="FINANCE"), _row("SELECT * FROM @raw_stage/crm/b.csv"),
            _row("SELECT * FROM @raw_stage/crm/b.csv", status="ERROR"), _row("SELECT 1")]
    out = summarize(files, rows, "raw_stage", "sales_db")
    assert (out["files"], out["bytes"]) == (4, 71)
    assert out["last_upload_at"] == datetime(2026, 12, 5, 6, 2, tzinfo=UTC)
    assert [(f.format, f.files, f.bytes) for f in out["formats"]] == [
        ("CSV", 2, 30), ("Parquet", 1, 40), ("Other", 1, 1)]
    assert [(i.label, i.count) for i in out["most_queried"]] == [("crm/a.csv", 2),
                                                                 ("crm/b.csv", 1)]
    assert [(i.label, i.count) for i in out["top_roles"]] == [("ANALYST", 2), ("FINANCE", 1)]


# ── 06: access ────────────────────────────────────────────────────────────


def test_stage_grants_follow_the_stage_gate():
    stage = {"database_name": "sales_db", "schema_name": "crm"}
    policies = [
        _policy({"catalog": ["default_catalog"], "database": ["sales_db"], "table": ["*"]},
                ["DATA_ENG"], ["insert"]),
        _policy({"catalog": ["default_catalog"], "database": ["sales_db"], "table": ["crm"]},
                ["ANALYST"], ["select"]),
        _policy({"catalog": ["default_catalog"], "database": ["sales_db"], "table": ["orders"]},
                ["SALES"], ["select"]),
        _policy({"catalog": ["default_catalog"], "database": ["sales_db"], "table": ["*"]},
                ["AUDIT"], ["drop"]),
    ]
    grants = stage_grants(policies, [], stage)
    assert [(g.role, g.read, g.write) for g in grants] == [
        ("ANALYST", True, False), ("DATA_ENG", True, True)]


async def test_stage_access_is_own_role_for_anyone_else(monkeypatch):
    from app.modules.access_control.service import access_control_service
    from app.modules.explorer import access

    monkeypatch.setattr(access_control_service, "list_managed_policies", AsyncMock(
        return_value=[_policy({"catalog": ["default_catalog"], "database": ["*"]},
                              ["ANALYST", "DATA_ENG"], ["select"])]))
    monkeypatch.setattr(access_control_service, "list_roles", AsyncMock(return_value=[]))
    monkeypatch.setattr(access, "_is_security_admin", lambda user: False)
    result = await stage_insights.stage_access(
        {"active_role": "ANALYST"}, {"database_name": "sales_db", "schema_name": "s"})
    assert result.scope == "own" and [g.role for g in result.grants] == ["ANALYST"]


# ── 06: inspection ────────────────────────────────────────────────────────


def test_sniff_reads_header_delimiter_and_estimates_rows():
    body = b"order_id,customer_id,amount\n" + b"".join(
        f"{i},C-{i:06d},{i}.50\n".encode() for i in range(1000))
    sample = body[:4096]
    header, delimiter, rows = sniff_delimited(sample, len(body) * 10)
    assert header is True and delimiter == "Comma"
    assert 9_000 < rows < 11_500

    whole = b"1;2;3\n4;5;6\n7;8;9\n"
    assert sniff_delimited(whole, len(whole)) == (False, "Semicolon", 3)
    assert sniff_delimited(b"a\tb\nx\ty\n", 8)[1] == "Tab"


def test_parquet_rows_come_from_the_footer_only():
    buffer = io.BytesIO()
    pq.write_table(pa.table({"a": list(range(1234))}), buffer)
    data = buffer.getvalue()
    assert parquet_rows(data[-4096:], len(data)) == 1234
    assert parquet_rows(b"not parquet", 100) is None


def test_iceberg_metadata_reads_the_current_snapshot():
    doc = {"format-version": 2, "current-snapshot-id": 7, "snapshots": [
        {"snapshot-id": 6, "timestamp-ms": 0, "summary": {"total-records": "1"}},
        {"snapshot-id": 7, "timestamp-ms": 1764914520000,
         "summary": {"total-data-files": "12", "total-files-size": "4096",
                     "total-records": "4100000"}}]}
    meta = iceberg_metadata(json.dumps(doc).encode())
    assert meta is not None
    assert (meta.data_files, meta.bytes, meta.records, meta.snapshot_id) == (12, 4096,
                                                                              4100000, "7")
    assert meta.snapshot_at == datetime(2025, 12, 5, 6, 2, tzinfo=UTC)
    assert iceberg_metadata(b"{}") is None
    assert iceberg_metadata(b"not json") is None


async def test_inspect_reads_only_the_first_bytes_of_a_csv(monkeypatch):
    from app.modules.stages.service import stage_service

    reads = []

    async def read_range(stage, path, start, length):
        reads.append((start, length))
        return b"id,name\n1,a\n2,b\n"

    monkeypatch.setattr(stage_service, "file_size", AsyncMock(return_value=10_000_000))
    monkeypatch.setattr(stage_service, "read_range", read_range)
    monkeypatch.setattr(stage_insights, "stage_pipes", AsyncMock(return_value=[
        stage_insights.StagePipe(name="orders_pipe", path="crm/*.csv"),
        stage_insights.StagePipe(name="json_pipe", path="crm/*.json")]))
    result = await stage_insights.inspect_file({}, {}, "sales_db", "raw_stage", "crm/a.csv")
    assert reads == [(0, stage_insights.SAMPLE_BYTES)]
    assert (result.format, result.header, result.delimiter) == ("CSV", True, "Comma")
    assert result.loaded_by == ["orders_pipe"]


# ── routes: refused before anything is read ───────────────────────────────


@pytest.mark.parametrize("route", ["insights", "access", "inspect"])
async def test_stage_routes_refuse_before_storage_or_rules(monkeypatch, route):
    from fastapi import HTTPException

    from app.modules.explorer import router as explorer
    from app.modules.stages import router as stages
    from app.modules.stages.service import stage_service

    monkeypatch.setattr(explorer.explorer_service, "get_stage_id",
                        AsyncMock(return_value="stage-id"))
    monkeypatch.setattr(stages, "_authorized_stage", AsyncMock(
        side_effect=HTTPException(status_code=403, detail="Stage access denied")))
    scan, read = AsyncMock(), AsyncMock()
    monkeypatch.setattr(stage_service, "scan_files", scan)
    monkeypatch.setattr(stage_service, "read_range", read)
    with pytest.raises(HTTPException) as denied:
        if route == "insights":
            await explorer.get_stage_insights("db", "raw", {"active_role": "X"}, days=30)
        elif route == "access":
            await explorer.get_stage_access("db", "raw", {"active_role": "X"})
        else:
            await explorer.inspect_stage_file("db", "raw", "crm/a.csv", {"active_role": "X"})
    assert denied.value.status_code == 403
    scan.assert_not_awaited()
    read.assert_not_awaited()


async def test_inspect_rejects_an_escaping_path_before_authorization(monkeypatch):
    from fastapi import HTTPException

    from app.modules.explorer import router as explorer

    lookup = AsyncMock()
    monkeypatch.setattr(explorer.explorer_service, "get_stage_id", lookup)
    with pytest.raises(HTTPException) as rejected:
        await explorer.inspect_stage_file("db", "raw", "../other/x.csv", {})
    assert rejected.value.status_code == 400
    lookup.assert_not_awaited()


async def test_a_stage_another_role_cannot_list_is_not_found(monkeypatch):
    from fastapi import HTTPException

    from app.modules.explorer import router as explorer

    monkeypatch.setattr(explorer.explorer_service, "get_stage_id", AsyncMock(return_value=None))
    with pytest.raises(HTTPException) as missing:
        await explorer.get_stage_insights("db", "raw", {}, days=30)
    assert missing.value.status_code == 404


@pytest.mark.parametrize("route", ["insights", "access"])
async def test_catalog_routes_hide_a_catalog_the_caller_does_not_list(monkeypatch, route):
    from fastapi import HTTPException

    from app.modules.catalog import visibility
    from app.modules.explorer import router as explorer

    monkeypatch.setattr(visibility, "visible_catalogs", AsyncMock(
        return_value=[{"name": "default_catalog", "databases": ["sales_db"]}]))
    statements = AsyncMock()
    monkeypatch.setattr(catalog_insights, "_statements", statements)
    with pytest.raises(HTTPException) as missing:
        if route == "insights":
            await explorer.get_catalog_insights("snowflake_prod", {}, days=30)
        else:
            await explorer.get_catalog_access("snowflake_prod", {})
    assert missing.value.status_code == 404
    statements.assert_not_awaited()


async def test_schema_access_hides_a_schema_the_caller_does_not_list(monkeypatch):
    from fastapi import HTTPException

    from app.modules.access_control.service import access_control_service
    from app.modules.catalog import visibility
    from app.modules.explorer import access
    from app.modules.explorer import router as explorer

    monkeypatch.setattr(visibility, "visible_databases", AsyncMock(return_value={"sales_db"}))
    policies = AsyncMock(return_value=POLICIES)
    monkeypatch.setattr(access_control_service, "list_managed_policies", policies)
    monkeypatch.setattr(access_control_service, "list_roles", AsyncMock(return_value=[]))
    monkeypatch.setattr(access, "_is_security_admin", lambda user: False)
    with pytest.raises(HTTPException) as missing:
        await explorer.get_database_access("finance_db", {"active_role": "ANALYST"})
    assert missing.value.status_code == 404
    policies.assert_not_awaited()
    result = await explorer.get_database_access("sales_db", {"active_role": "ANALYST"})
    assert result.scope == "own"


async def test_catalog_insights_say_whether_the_caller_may_refresh(monkeypatch):
    from app.modules.catalog import refresh_access
    from app.modules.explorer import router as explorer

    monkeypatch.setattr(catalog_insights, "visible_inventory",
                        AsyncMock(return_value={"ANALYTICS": {"FCT_USAGE"}}))
    monkeypatch.setattr(catalog_insights, "_statements", AsyncMock(return_value=[]))
    allowed = AsyncMock(return_value=True)
    monkeypatch.setattr(refresh_access, "may_refresh", allowed)
    user = {"username": "dwicky", "active_role": "ANALYST", "assigned_roles": ["ANALYST"],
            "session_id": "s1", "security_context_version": 1}

    result = await explorer.get_catalog_insights("snowflake_prod", user, days=30)

    assert result.can_refresh is True
    assert allowed.await_args.args[0].active_role == "ANALYST"
    assert allowed.await_args.args[1] == "snowflake_prod"
