"""The gateway's statement analysis (R11, ``lakespace-analysis/1``) as the
Python client reads it: the golden file the gateway's own tests check, the
read-only and target helpers, byte spans, and refused payloads."""

from __future__ import annotations

import copy
import json
from dataclasses import fields
from pathlib import Path

import pytest

from app.sql_frontend.analysis.effects import PlanEffects, confirmation_policy
from app.sql_frontend.engine.analysis import (
    FORMAT,
    REQUEST_FORMAT,
    AnalysisFormatError,
    StatementAnalysis,
    analysis_request,
    parse_analysis,
)

GOLDEN = (
    Path(__file__).resolve().parents[3]
    / "engine/crates/lakespace-gateway/tests/fixtures/lakespace-analysis-1.json"
)


def golden() -> tuple[str, dict]:
    data = json.loads(GOLDEN.read_text())
    text = json.dumps(data["analysis"]).replace("<database>", "lake").replace("<schema>", "public")
    return data["sql"], json.loads(text)


def test_the_golden_analysis_reads_as_typed_statements() -> None:
    sql, payload = golden()
    analysis = parse_analysis(payload)
    assert (analysis.database, analysis.schema, analysis.error) == ("lake", "public", None)
    select, delete = analysis.statements
    assert StatementAnalysis.text(sql, select) == "select v from t where v > ?"
    assert StatementAnalysis.text(sql, delete) == "delete from t"
    assert select.kind == "query" and select.read_only
    assert select.effects == PlanEffects(reads_data=True)
    assert select.positional_parameters == 1 and select.target is None
    assert [(o.kind, o.name, o.access) for o in select.objects] == [
        ("relation", ("lake", "public", "t"), "read")
    ]
    assert delete.kind == "delete" and not delete.read_only
    assert delete.effects == PlanEffects(reads_data=True, writes_data=True, deletes_rows=True)
    assert delete.effects.mutates
    assert delete.target is not None and delete.target.access == "write"
    assert delete.objects_with("write") == (delete.target,)
    assert (delete.line, delete.column) == (2, 1)
    assert not analysis.read_only()
    assert StatementAnalysis(analysis.database, analysis.schema, (select,), None).read_only()


def test_the_effects_are_exactly_plan_effects() -> None:
    _, payload = golden()
    names = list(payload["statements"][0]["effects"])
    assert names == [f.name for f in fields(PlanEffects)]


def test_remove_from_a_stage_needs_confirmation() -> None:
    """NSQL-STG-003: the gateway analyses ``REMOVE`` as dropping objects and
    doing external I/O, so the confirmation rule asks before it runs;
    ``LIST`` and a query over a stage only read."""
    _, payload = golden()
    effect_names = [f.name for f in fields(PlanEffects)]

    def statement(kind: str, access: str, effects: set[str]) -> dict:
        s = copy.deepcopy(payload["statements"][1])
        s.update(kind=kind, read_only=access == "read", target=None if access == "read" else 0)
        s["effects"] = {name: name in effects for name in effect_names}
        s["objects"] = [
            {
                "kind": "stage",
                "written": "landing",
                "name": ["lake", "public", "landing"],
                "access": access,
            }
        ]
        s["parameters"] = {"positional": 0, "named": []}
        return s

    payload["statements"] = [
        statement("remove", "write", {"drops_objects", "external_io"}),
        statement("list", "read", {"reads_data", "external_io"}),
        statement("query", "read", {"reads_data"}),
    ]
    remove, listing, select = parse_analysis(payload).statements
    assert remove.target is not None and remove.target.kind == "stage"
    assert confirmation_policy(remove.effects)
    assert not confirmation_policy(listing.effects) and listing.read_only
    assert not confirmation_policy(select.effects) and select.read_only


def test_spans_are_utf8_byte_offsets() -> None:
    sql = "select 'é' as x;\nselect 1"
    _, payload = golden()
    first = payload["statements"][0]
    second = copy.deepcopy(first)
    first["span"] = {"start": 0, "end": len("select 'é' as x".encode()), "line": 1, "column": 1}
    start = len("select 'é' as x;\n".encode())
    second["span"] = {"start": start, "end": start + len("select 1"), "line": 2, "column": 1}
    second["index"] = 1
    payload["statements"] = [first, second]
    a = parse_analysis(payload)
    assert [StatementAnalysis.text(sql, s) for s in a.statements] == ["select 'é' as x", "select 1"]


def test_errors_are_read_per_statement_and_for_the_script() -> None:
    _, payload = golden()
    payload["statements"][1]["error"] = {
        "code": "LAKESPACE_OBJECT_NOT_FOUND",
        "sqlstate": "42P01",
        "message": "an object the statement names does not exist or the active role may not use it",
        "position": {"line": 2, "column": 1},
        "statement_index": 1,
    }
    a = parse_analysis(payload)
    assert a.statements[1].error is not None
    assert (a.statements[1].error.code, a.statements[1].error.line) == (
        "LAKESPACE_OBJECT_NOT_FOUND",
        2,
    )
    parsed = parse_analysis(
        {
            "format": FORMAT,
            "database": "lake",
            "schema": "public",
            "statements": [],
            "error": {
                "code": "LAKESPACE_SYNTAX_ERROR",
                "sqlstate": "42601",
                "message": "expected a statement",
                "statement_index": 1,
            },
        }
    )
    assert parsed.error is not None and parsed.error.statement_index == 1
    assert not parsed.read_only()


@pytest.mark.parametrize(
    "change",
    [
        lambda p: p.update(format="lakespace-analysis/2"),
        lambda p: p["statements"][0]["effects"].pop("exports_data"),
        lambda p: p["statements"][0]["effects"].update(streams=True),
        lambda p: p["statements"][1].update(target=5),
        lambda p: p["statements"][0].update(read_only="yes"),
        lambda p: p["statements"][0]["span"].update(start=True),
        lambda p: p["statements"][0]["objects"][0].update(name="lake.public.t"),
    ],
)
def test_a_payload_outside_the_format_is_refused(change) -> None:
    _, payload = golden()
    change(payload)
    with pytest.raises(AnalysisFormatError):
        parse_analysis(payload)


def test_the_request_names_its_format_and_bindings() -> None:
    assert analysis_request("select 1") == {
        "format": REQUEST_FORMAT,
        "sql": "select 1",
        "bind": False,
    }
    assert analysis_request("select * from identifier(:t)", bind=True, names={"t": "s.t"}) == {
        "format": REQUEST_FORMAT,
        "sql": "select * from identifier(:t)",
        "bind": True,
        "parameters": {"names": {"t": "s.t"}},
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(("chosen", "selected"), [("default", None), (None, None),
                                                  ("sales", "sales")])
async def test_the_workspace_placeholder_schema_selects_no_schema(monkeypatch, chosen, selected):
    """With no schema chosen the SQL Workspace sends "default"; the session
    keeps the database's current schema instead of selecting one by that name."""
    from contextlib import asynccontextmanager
    from unittest.mock import AsyncMock, Mock

    from app.modules.access_control.security_context import SecurityContext
    from app.modules.query import worksheet

    session = AsyncMock()
    _, payload = golden()
    payload["statements"] = []
    session.prepare_worksheet.return_value = parse_analysis(payload)

    @asynccontextmanager
    async def connect(principal, password, *, database, identity):
        yield session

    monkeypatch.setattr(worksheet, "current_engine", lambda: Mock(connect_as_caller=connect))
    results = await worksheet.run_worksheet(
        "SELECT 1", SecurityContext("alice", "analyst", session_id="one"),
        database="lake", schema=chosen, max_rows=10, confirm=True, allow_stage_export=False,
    )
    session.prepare_worksheet.assert_awaited_once_with("SELECT 1", selected)
    assert results[0].result.error == "Empty SQL"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command",
    [
        "SHOW CONNECTIONS",
        "DESCRIBE CONNECTION shared",
        "DROP CONNECTION shared",
        "CREATE CONNECTION shared TYPE = S3 ENDPOINT = 's3://lake' SECRET = 'aws://reader'",
    ],
)
async def test_native_worksheet_uses_only_the_callers_connection_catalog(monkeypatch, command):
    from contextlib import asynccontextmanager
    from unittest.mock import AsyncMock, Mock

    from app.modules.access_control.security_context import SecurityContext
    from app.modules.query import worksheet
    from app.modules.query.repository import QueryResult

    identity = SecurityContext("alice", "analyst", session_id="one")
    _, payload = golden()
    statement = payload["statements"][0]
    statement.update(
        kind=command.lower().split(" shared")[0],
        target=None if command.startswith(("SHOW", "DESCRIBE")) else 0,
        carries_secret=command.startswith("CREATE"),
    )
    statement["objects"][0]["kind"] = "connection"
    statement["span"].update(start=0, end=len(command))
    payload["statements"] = [statement]
    session = AsyncMock()
    session.prepare_worksheet.return_value = parse_analysis(payload)
    session.execute_worksheet.return_value = QueryResult()
    monkeypatch.setattr(worksheet, "_execute", worksheet._execute.__wrapped__)

    @asynccontextmanager
    async def connect(principal, password, *, database, identity):
        assert (principal, password, database, identity.active_role) == (
            "alice",
            "",
            "lake",
            "analyst",
        )
        yield session

    monkeypatch.setattr(worksheet, "current_engine", lambda: Mock(connect_as_caller=connect))
    results = await worksheet.run_worksheet(
        command,
        identity,
        database="lake",
        schema=None,
        max_rows=10,
        confirm=True,
        allow_stage_export=True,
    )
    assert results[0].result.success
    session.prepare_worksheet.assert_awaited_once_with(command, None)
    session.execute_worksheet.assert_awaited_once_with(
        command, role="analyst", affected_rows=False, max_rows=10
    )
    assert results[0].result.executed_sql == ""


@pytest.mark.asyncio
async def test_a_binary_cell_reaches_the_worksheet_as_text(monkeypatch):
    """``GET @stage/path`` answers with the file's bytes; the worksheet shows
    them as the StarRocks path does: UTF-8 text, else ``0x`` hex, never raw
    bytes in the JSON response."""
    from contextlib import asynccontextmanager
    from unittest.mock import AsyncMock, Mock

    from app.modules.access_control.security_context import SecurityContext
    from app.modules.query import worksheet
    from app.modules.query.repository import QueryResult

    command = "GET @lake.public.landing/q4.csv"
    _, payload = golden()
    statement = payload["statements"][0]
    statement["span"].update(start=0, end=len(command))
    payload["statements"] = [statement]
    session = AsyncMock()
    session.prepare_worksheet.return_value = parse_analysis(payload)
    session.execute_worksheet.return_value = QueryResult(
        columns=["path", "size", "content"],
        rows=[["q4.csv", 8, b"id,name\n"], ["logo.png", 3, b"\x89PN"]],
    )
    monkeypatch.setattr(worksheet, "_execute", worksheet._execute.__wrapped__)

    @asynccontextmanager
    async def connect(*args, **kwargs):
        yield session

    monkeypatch.setattr(worksheet, "current_engine", lambda: Mock(connect_as_caller=connect))
    results = await worksheet.run_worksheet(
        command, SecurityContext("alice", "analyst"), database="lake", schema=None,
        max_rows=10, confirm=True, allow_stage_export=False,
    )
    assert results[0].result.rows == [["q4.csv", 8, "id,name\n"], ["logo.png", 3, "0x89504E"]]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "guard,confirm,code",
    [
        (None, True, "analysis_unavailable"),
        ({"confirmation": True, "stage_export": False}, False, "confirmation_required"),
        ({"confirmation": False, "stage_export": True}, True, "security_rejection"),
    ],
)
async def test_native_script_preflights_every_statement_before_execution(
    monkeypatch, guard, confirm, code
):
    from contextlib import asynccontextmanager
    from unittest.mock import AsyncMock, Mock

    from app.modules.access_control.security_context import SecurityContext
    from app.modules.query import worksheet

    sql, payload = golden()
    second = payload["statements"][1]
    if guard is None:
        second.pop("worksheet")
    else:
        second["worksheet"].update(guard)
    session = AsyncMock()
    session.prepare_worksheet.return_value = parse_analysis(payload)

    @asynccontextmanager
    async def connect(*args, **kwargs):
        yield session

    monkeypatch.setattr(worksheet, "current_engine", lambda: Mock(connect_as_caller=connect))
    results = await worksheet.run_worksheet(
        sql,
        SecurityContext("alice", "analyst"),
        database=None,
        schema=None,
        max_rows=10,
        confirm=confirm,
        allow_stage_export=False,
    )
    assert results[0].result.error_code == code
    session.execute_worksheet.assert_not_awaited()


def _with_detail(detail: dict) -> dict:
    _, payload = golden()
    payload["statements"] = [dict(payload["statements"][1], detail=detail)]
    return payload


def test_user_ddl_and_task_definitions_read_from_the_detail() -> None:
    from app.sql_frontend.engine.analysis import TaskDefinition, UserStatement

    (user,) = parse_analysis(_with_detail({"user": {
        "action": "create", "name": "alice", "or_replace": False, "if_not_exists": True,
        "properties": {"MUST_CHANGE_PASSWORD": True, "DEFAULT_ROLE": "analyst"},
    }})).statements
    assert user.user == UserStatement(
        action="create", name="alice", if_not_exists=True,
        properties={"MUST_CHANGE_PASSWORD": True, "DEFAULT_ROLE": "analyst"},
    )
    assert user.task is None
    (task,) = parse_analysis(_with_detail({"task": {
        "name": "etl.public.score", "or_replace": False, "if_not_exists": False,
        "after": ["etl.public.load"], "when": None, "properties": {"LANGUAGE": "PYTHON"},
        "language": "python", "body": ["print(1)"],
    }})).statements
    assert task.task == TaskDefinition(
        name="etl.public.score", language="python", body=("print(1)",),
        after=("etl.public.load",), when=None, properties={"LANGUAGE": "PYTHON"},
    )
    from app.sql_frontend.engine.analysis import TaskAlteration

    (altered,) = parse_analysis(_with_detail({"task_alter": {
        "action": "set", "name": "etl.public.score", "if_exists": False,
        "properties": {"SCHEDULE": {"every": "5 MINUTES"}}, "unset": [], "after": [],
        "resume_after": None,
    }})).statements
    assert altered.task_alter == TaskAlteration(
        action="set", name="etl.public.score",
        properties={"SCHEDULE": {"every": "5 MINUTES"}},
    )
    from app.sql_frontend.engine.analysis import ModelDefinition

    (model,) = parse_analysis(_with_detail({"model": {
        "name": "churn", "or_replace": True, "if_not_exists": False,
        "properties": {"TYPE": "CLASSIFICATION", "TARGET": "churned",
                       "OPTIONS": {"ALGORITHM": "random_forest"}},
        "query": "SELECT * FROM customers",
    }})).statements
    assert model.model == ModelDefinition(
        name="churn", or_replace=True, query="SELECT * FROM customers",
        properties={"TYPE": "CLASSIFICATION", "TARGET": "churned",
                    "OPTIONS": {"ALGORITHM": "random_forest"}},
    )


def test_role_statements_read_from_the_detail() -> None:
    from app.sql_frontend.engine.analysis import RoleStatement

    def role(detail: dict) -> RoleStatement | None:
        (statement,) = parse_analysis(_with_detail({"role": detail})).statements
        return statement.role

    assert role({"action": "create", "role": "qa_viewer", "grantee_kind": None,
                 "grantee": None, "if_exists": False, "if_not_exists": True}) == RoleStatement(
        action="create", role="qa_viewer", if_not_exists=True)
    assert role({"action": "drop", "role": "qa_viewer", "grantee_kind": None,
                 "grantee": None, "if_exists": True, "if_not_exists": False}) == RoleStatement(
        action="drop", role="qa_viewer", if_exists=True)
    assert role({"action": "grant", "role": "analyst", "grantee_kind": "user",
                 "grantee": "bo", "if_exists": False, "if_not_exists": False}) == RoleStatement(
        action="grant", role="analyst", grantee_kind="user", grantee="bo")
    assert role({"action": "revoke", "role": "analyst", "grantee_kind": "role",
                 "grantee": "lead", "if_exists": False, "if_not_exists": False}) == RoleStatement(
        action="revoke", role="analyst", grantee_kind="role", grantee="lead")
    (plain,) = parse_analysis(_with_detail({"user": {
        "action": "drop", "name": "alice", "properties": {}}})).statements
    assert plain.role is None


@pytest.mark.parametrize(
    "detail",
    [
        {"role": {"action": "rename", "role": "r", "grantee_kind": None, "grantee": None}},
        {"role": {"action": "grant", "role": "r", "grantee_kind": None, "grantee": None}},
        {"role": {"action": "drop", "role": "r", "grantee_kind": "user", "grantee": "u"}},
        {"role": {"action": "grant", "role": "r", "grantee_kind": "group", "grantee": "g"}},
        {"role": {"action": "create", "role": 5, "grantee_kind": None, "grantee": None}},
        {"user": {"action": "create"}},
        {"task": {"name": "t", "language": "java", "body": [], "after": [], "properties": {},
                  "or_replace": False, "if_not_exists": False}},
        {"model": {}},
        {"model": {"name": "m", "properties": {}, "query": 5}},
        {"task_alter": {"action": "set", "name": "t", "properties": [], "if_exists": False}},
        "user",
    ],
)
def test_a_detail_outside_the_format_is_refused(detail) -> None:
    with pytest.raises(AnalysisFormatError):
        parse_analysis(_with_detail(detail))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("command", "retired"),
    [("CREATE ROUTINE LOAD", True), ("SHOW ROUTINE LOAD", True), ("CREATE PIPELINE", False)],
)
async def test_a_routine_load_the_gateway_refuses_is_named_retired(monkeypatch, command, retired):
    """W5 R8: routine load is retired on LakeSpace. The gateway refuses it at
    parsing; the worksheet says it is retired and what to use instead."""
    from contextlib import asynccontextmanager
    from unittest.mock import AsyncMock, Mock

    from app.modules.access_control.security_context import SecurityContext
    from app.modules.query import worksheet
    from app.modules.query.native import ROUTINE_LOAD_RETIRED as RETIRED

    session = AsyncMock()
    session.prepare_worksheet.return_value = parse_analysis(
        {
            "format": FORMAT,
            "database": "lake",
            "schema": "public",
            "statements": [],
            "error": {
                "code": "LAKESPACE_SYNTAX_ERROR",
                "sqlstate": "42601",
                "message": "expected a statement",
                "position": {"line": 1, "column": 8},
                "statement_index": 0,
                "worksheet_command": command,
            },
        }
    )

    @asynccontextmanager
    async def connect(*args, **kwargs):
        yield session

    monkeypatch.setattr(worksheet, "current_engine", lambda: Mock(connect_as_caller=connect))
    results = await worksheet.run_worksheet(
        f"{command} lake.orders_job ON orders FROM KAFKA ()",
        SecurityContext("alice", "analyst"),
        database=None,
        schema=None,
        max_rows=10,
        confirm=True,
        allow_stage_export=False,
    )
    result = results[0].result
    assert result.error_code == "LAKESPACE_SYNTAX_ERROR"
    assert (result.error == RETIRED) is retired
    if not retired:
        # The engine's own message, code and position, not a generic refusal.
        assert result.error == "expected a statement"
        assert result.engine_error == {
            "code": "LAKESPACE_SYNTAX_ERROR", "sqlstate": "42601",
            "message": "expected a statement", "hint": None, "line": 1, "column": 8,
        }
    session.execute_worksheet.assert_not_awaited()


@pytest.mark.asyncio
async def test_the_worksheet_shows_the_engines_execution_error(monkeypatch):
    """A statement the engine fails while running shows the engine's own
    message, code and hint, not the executor's wrapped text."""
    from contextlib import asynccontextmanager
    from unittest.mock import AsyncMock, Mock

    from app.modules.access_control.security_context import SecurityContext
    from app.modules.query import worksheet
    from app.sql_frontend.engine import lakespace
    from app.sql_frontend.engine.gateway import GatewayFailure

    sql, payload = golden()
    session = AsyncMock()
    session.prepare_worksheet.return_value = parse_analysis(payload)
    session.execute_worksheet.side_effect = lakespace._engine_error(
        GatewayFailure(
            "a stage unload needs an explicit format",
            {"code": "LAKESPACE_INVALID_PROPERTY", "sqlstate": "22023",
             "hint": "add FORMAT = PARQUET", "line": "1", "column": "1"},
        )
    )

    @asynccontextmanager
    async def connect(*args, **kwargs):
        yield session

    monkeypatch.setattr(worksheet, "current_engine", lambda: Mock(connect_as_caller=connect))
    monkeypatch.setattr(worksheet, "_execute", session.execute_worksheet)
    results = await worksheet.run_worksheet(
        sql, SecurityContext("alice", "analyst"), database=None, schema=None,
        max_rows=10, confirm=True, allow_stage_export=True,
    )
    result = results[0].result
    assert result.error == "a stage unload needs an explicit format"
    assert result.error_code == "LAKESPACE_INVALID_PROPERTY"
    assert result.engine_error["hint"] == "add FORMAT = PARQUET"
    assert (result.engine_error["line"], result.engine_error["column"]) == (1, 1)


@pytest.mark.asyncio
async def test_the_engine_worksheet_shows_a_statement_ended_by_backslash_g_vertically(monkeypatch):
    """``\\G`` ends a statement on the engine path as it does on the other
    path: the engine gets ``;``, and that statement's result is vertical."""
    from contextlib import asynccontextmanager
    from unittest.mock import AsyncMock, Mock

    from app.modules.access_control.security_context import SecurityContext
    from app.modules.query import worksheet
    from app.modules.query.repository import QueryResult

    script = "SHOW QUERIES\\G\nSELECT 'a\\Gb';"
    _, payload = golden()
    first = payload["statements"][0]
    second = copy.deepcopy(first)
    first["span"].update(start=0, end=len("SHOW QUERIES"))
    second["span"].update(start=len("SHOW QUERIES\\G\n"), end=len(script) - 1)
    payload["statements"] = [first, second]
    session = AsyncMock()
    session.prepare_worksheet.return_value = parse_analysis(payload)
    session.execute_worksheet.side_effect = lambda *a, **k: QueryResult()
    monkeypatch.setattr(worksheet, "_execute", worksheet._execute.__wrapped__)

    @asynccontextmanager
    async def connect(*args, **kwargs):
        yield session

    monkeypatch.setattr(worksheet, "current_engine", lambda: Mock(connect_as_caller=connect))
    results = await worksheet.run_worksheet(
        script, SecurityContext("alice", "analyst"), database="lake", schema=None,
        max_rows=10, confirm=True, allow_stage_export=False,
    )
    session.prepare_worksheet.assert_awaited_once_with("SHOW QUERIES; \nSELECT 'a\\Gb';", None)
    sent = [call.args[0] for call in session.execute_worksheet.await_args_list]
    assert sent == ["SHOW QUERIES", "SELECT 'a\\Gb'"]
    assert [entry.result.vertical for entry in results] == [True, False]


@pytest.mark.asyncio
async def test_a_single_statement_ended_by_backslash_g_is_vertical(monkeypatch):
    from contextlib import asynccontextmanager
    from unittest.mock import AsyncMock, Mock

    from app.modules.access_control.security_context import SecurityContext
    from app.modules.query import worksheet
    from app.modules.query.repository import QueryResult

    script = "SELECT CURRENT_TIMESTAMP\\G"
    _, payload = golden()
    statement = payload["statements"][0]
    statement["span"].update(start=0, end=len("SELECT CURRENT_TIMESTAMP"))
    payload["statements"] = [statement]
    session = AsyncMock()
    session.prepare_worksheet.return_value = parse_analysis(payload)
    session.execute_worksheet.return_value = QueryResult()
    monkeypatch.setattr(worksheet, "_execute", worksheet._execute.__wrapped__)

    @asynccontextmanager
    async def connect(*args, **kwargs):
        yield session

    monkeypatch.setattr(worksheet, "current_engine", lambda: Mock(connect_as_caller=connect))
    results = await worksheet.run_worksheet(
        script, SecurityContext("alice", "analyst"), database="lake", schema=None,
        max_rows=10, confirm=True, allow_stage_export=False,
    )
    session.prepare_worksheet.assert_awaited_once_with("SELECT CURRENT_TIMESTAMP; ", None)
    assert results[0].result.vertical is True


@pytest.mark.asyncio
async def test_a_worksheet_call_is_answered_by_the_app_as_the_caller(monkeypatch):
    """``CALL SYSTEM$...`` in a worksheet script: the app answers it from the
    analysis's procedure detail as the caller, never on the gateway session,
    and EXPLAIN of it runs nothing."""
    from contextlib import asynccontextmanager
    from unittest.mock import AsyncMock, Mock

    from app.modules.access_control.security_context import SecurityContext
    from app.modules.intelligence import ossie_procedures
    from app.modules.query import worksheet

    command = "CALL SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW('a.b.v')"
    _, payload = golden()
    statement = payload["statements"][0]
    statement["span"].update(start=0, end=len(command))
    statement["detail"] = {"procedure": {
        "name": "SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW", "arguments": ["a.b.v"]}}
    payload["statements"] = [statement]
    session = AsyncMock()
    session.prepare_worksheet.return_value = parse_analysis(payload)
    asked = []

    async def run(call, *, security, session_id):
        asked.append((call.arguments, security.principal, session_id))
        if call.arguments == ("a.b.v",):
            return ["ossie_yaml"], [["version: 0.1.1\n"]]
        raise ossie_procedures.ProcedureRefused("Semantic View not found")

    monkeypatch.setattr(ossie_procedures, "run_procedure", run)

    @asynccontextmanager
    async def connect(*args, **kwargs):
        yield session

    monkeypatch.setattr(worksheet, "current_engine", lambda: Mock(connect_as_caller=connect))
    identity = SecurityContext("alice", "analyst", session_id="one")
    results = await worksheet.run_worksheet(
        command, identity, database="lake", schema=None,
        max_rows=10, confirm=True, allow_stage_export=False,
    )
    assert results[0].result.success
    assert results[0].result.rows == [["version: 0.1.1\n"]]
    assert asked == [(("a.b.v",), "alice", "one")]
    session.execute_worksheet.assert_not_awaited()

    statement["detail"]["procedure"]["arguments"] = ["a.b.gone"]
    session.prepare_worksheet.return_value = parse_analysis(payload)
    [refused] = await worksheet.run_worksheet(
        command, identity, database="lake", schema=None,
        max_rows=10, confirm=True, allow_stage_export=False,
    )
    assert refused.result.error == "Semantic View not found"
    assert refused.result.error_code == "procedure_refused"

    [explained] = await worksheet.run_worksheet(
        command, identity, database="lake", schema=None,
        max_rows=10, confirm=True, allow_stage_export=False, explain=True,
    )
    assert explained.result.error == "EXPLAIN does not apply to CALL"
    assert len(asked) == 2
    session.execute_worksheet.assert_not_awaited()
