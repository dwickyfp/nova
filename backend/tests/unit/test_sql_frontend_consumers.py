from unittest.mock import AsyncMock

import pytest

from app.core.exceptions import ForbiddenSQLError
from app.modules.query.repository import QueryResult
from app.modules.query.service import QueryService, query_service
from app.proxy.executor import ProxyQueryExecutor
from app.proxy.session import SessionState
from app.sql_frontend.ast.builder import ast_builders
from app.sql_frontend.context import PlanningContext
from app.sql_frontend.parser import parse_statement
from app.sql_frontend.planning.execution import EngineSqlPlan, LakeSpaceActionPlan, SecurityPayload
from app.sql_frontend.planning.planner import SQLPlanner
from tests.unit.single_engine import starrocks_path


@starrocks_path
async def test_proxy_reuses_the_single_tree_for_unchanged_stage_sql(monkeypatch):
    import app.sql_frontend.parser as parser
    from app.modules.query.dialect.translator import StorageConfig

    original = parser.parse_tree
    parses = []

    def counted(sql):
        parses.append(sql)
        return original(sql)

    async def stages(parsed, **kwargs):
        return parsed, {
            ref.start: StorageConfig("s3", "http://storage", "bucket", "path", "key", "secret")
            for ref in parsed.stage_refs
        }

    monkeypatch.setattr(parser, "parse_tree", counted)
    monkeypatch.setattr(query_service, "_resolve_stage_refs", stages)
    monkeypatch.setattr(query_service, "_detect_csv_params", AsyncMock(return_value=({}, None)))
    monkeypatch.setattr("app.modules.query.service.write_audit_log", AsyncMock())
    repository = AsyncMock()
    repository.execute_as_user.return_value = QueryResult(columns=["id"], rows=[[1]])
    monkeypatch.setattr(query_service, "_repo", repository)
    sql = "SELECT * FROM @s.a.csv a JOIN @s.b.csv b ON a.id=b.id"
    result = await ProxyQueryExecutor(SessionState(active_role="analyst")).execute(
        sql, username="alice", connection=object()
    )
    assert result.error is None and len(parses) == 1
    repository.execute_as_user.assert_awaited_once()


@starrocks_path
@pytest.mark.parametrize("relay", [False, True])
async def test_planned_ml_prediction_reaches_inference_with_the_caller_context(monkeypatch, relay):
    import pyarrow as pa

    from app.modules.ml_engine.service import ml_engine_service

    inference = AsyncMock(return_value=({}, pa.table({"prediction": [7.0]})))
    audit = AsyncMock()
    monkeypatch.setattr(ml_engine_service, "batch_predict_projected", inference)
    monkeypatch.setattr("app.modules.query.service.write_audit_log", audit)
    monkeypatch.setattr("app.modules.query.service.session_password", lambda value: "caller-pw",
        raising=False,
    )
    repository = AsyncMock()
    sql = "SELECT ML_PREDICT('model',CAST(n AS DOUBLE)) AS prediction FROM numbers"
    connection = object() if relay else None
    if relay:
        monkeypatch.setattr(query_service, "_repo", repository)
        state = SessionState(
            database="analytics", active_role="analyst", security_context_version=9
        )
        result = await ProxyQueryExecutor(state).execute(
            sql, username="alice", connection=connection
        )
    else:
        service = QueryService()
        service._repo = repository
        result = await service.execute(
            sql, "alice", "enc", database="analytics", role="analyst", security_context_version=9
        )
    assert result.error is None and result.rows == [[7.0]]
    inference.assert_awaited_once()
    context = inference.await_args.kwargs
    assert context["model_alias"] == "model"
    assert context["username"] == "alice" and context["role"] == "analyst"
    assert context["database_name"] == "analytics" and context["connection"] is connection
    assert context["password"] == ("" if relay else "caller-pw")
    assert context["security_context_version"] == 9
    assert "ML_PREDICT" not in context["prediction_sql"]
    repository.execute_as_user.assert_not_awaited()
    assert audit.await_args.kwargs["action"] == "ml_predict_batch"


@pytest.mark.parametrize(
    "sql,operation",
    [
        ("CREATE ROLE reader", "create_role"),
        ("GRANT reader TO USER alice", "assign_role"),
        ("GRANT reader TO ROLE parent", "grant_role_to_role"),
        ("GRANT SELECT ON TABLE db.t TO ROLE reader", "grant_access"),
        ("REVOKE INSERT ON db.t FROM ROLE reader", "revoke_access"),
        ("GRANT USAGE ON FUNCTION sales_db.fiscal_week(DATE, VARCHAR(10)) TO ROLE reader",
         "grant_function"),
        ("REVOKE USAGE ON FUNCTION sales_db.fiscal_week(DATE) FROM ROLE reader",
         "revoke_function"),
        ("SHOW AVAILABLE ROLES", "available_roles"),
        ("SHOW ROLES", "list_roles"),
        ("SHOW CURRENT ACCESS", "current_access"),
        ("SHOW GRANTS FOR ROLE reader", "role_grants"),
    ],
)
async def test_security_statements_are_always_typed_policy_actions(sql, operation):
    statement = ast_builders.build(parse_statement(sql))
    managed = await SQLPlanner().plan(statement, PlanningContext())
    assert isinstance(managed, LakeSpaceActionPlan)
    assert isinstance(managed.payload, SecurityPayload)
    assert managed.payload.operation == operation


@pytest.mark.parametrize(
    "sql",
    [
        "GRANT ALL ON *.* TO ROLE reader",
        "GRANT SELECT,INSERT ON db.t TO ROLE reader",
        "CREATE ROLE IF NOT EXISTS reader",
        "GRANT SELECT ON SYSTEM TO ROLE reader",
        "GRANT USAGE ON FUNCTION fiscal_week(DATE) TO ROLE reader",
        "GRANT USAGE ON GLOBAL FUNCTION sales_db.fiscal_week(DATE) TO ROLE reader",
        "GRANT DROP ON FUNCTION sales_db.fiscal_week(DATE) TO ROLE reader",
        "GRANT USAGE ON FUNCTION sales_db.fiscal_week(DATE) TO ROLE reader WITH GRANT OPTION",
        "GRANT USAGE ON FUNCTION sales_db.fiscal_week(DATE) TO USER alice",
    ],
)
async def test_strict_policy_rejects_unsupported_governance(sql):
    from app.modules.access_control.service import AccessControlError

    with pytest.raises(AccessControlError):
        await SQLPlanner().plan(
            ast_builders.build(parse_statement(sql)), PlanningContext()
        )


async def test_hard_guard_runs_before_parser_and_policy_action(monkeypatch):
    service = QueryService()
    service._frontend = lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("parser ran"))
    monkeypatch.setattr("app.modules.query.service.write_audit_log", AsyncMock())
    with pytest.raises(ForbiddenSQLError, match="ACCOUNTADMIN"):
        await service.execute(
            "DROP ROLE ACCOUNTADMIN", "alice", "enc", role="ACCOUNTADMIN", confirm_destructive=True
        )


async def test_task_body_with_explicit_credentials_cannot_be_persisted():
    sql = (
        "CREATE TASK t AS INSERT INTO sink SELECT * FROM FILES("
        "'path'='s3://b/x', 'format'='csv', 'aws.s3.secret_key'='private')"
    )
    # The body's FILES() read is refused outright, before anything is planned.
    with pytest.raises(ValueError, match=r"Reading with FILES\(\) is not available"):
        await SQLPlanner().plan(ast_builders.build(parse_statement(sql)), PlanningContext())


@starrocks_path
async def test_ml_prediction_rows_are_built_off_the_event_loop(monkeypatch):
    import threading

    import pyarrow as pa

    from app.modules.ml_engine.service import ml_engine_service
    from app.sql_frontend.execution import adapters

    table = pa.table({"id": [1, 2, None], "prediction": [0.5, None, 1.5]})
    converted_on: list[str] = []
    original = adapters._table_rows

    def recording(result_table):
        converted_on.append(threading.current_thread().name)
        return original(result_table)

    monkeypatch.setattr(adapters, "_table_rows", recording)
    monkeypatch.setattr(
        ml_engine_service, "batch_predict_projected", AsyncMock(return_value=({}, table))
    )
    monkeypatch.setattr("app.modules.query.service.write_audit_log", AsyncMock())
    monkeypatch.setattr("app.modules.query.service.session_password", lambda value: "caller-pw",
        raising=False,
    )
    service = QueryService()
    service._repo = AsyncMock()

    result = await service.execute(
        "SELECT id, ML_PREDICT('model', CAST(n AS DOUBLE)) AS prediction FROM numbers",
        "alice",
        "enc",
        database="analytics",
        role="analyst",
    )

    assert result.error is None
    assert result.columns == ["id", "prediction"]
    assert result.rows == [[1, 0.5], [2, None], [None, 1.5]] and result.row_count == 3
    assert len(converted_on) == 1 and converted_on[0] != threading.current_thread().name


@pytest.mark.parametrize("rows", [0, 1, 4096, 4097, 9000])
def test_prediction_table_rows_match_the_table_across_batch_boundaries(rows):
    import pyarrow as pa

    from app.sql_frontend.execution.adapters import _table_rows

    table = pa.table({"id": list(range(rows)), "label": [f"row-{i}" for i in range(rows)]})

    assert _table_rows(table) == [[i, f"row-{i}"] for i in range(rows)]


@pytest.mark.parametrize("sql", [
    "CREATE USER alice IDENTIFIED BY 'temporary'",
    "ALTER USER alice IDENTIFIED BY 'temporary'",
    "DROP USER alice",
    "SET DEFAULT ROLE analyst TO alice",
    "ALTER USER alice DEFAULT ROLE analyst",
])
async def test_account_lifecycle_uses_starrocks_authentication(sql):
    plan = await SQLPlanner().plan(ast_builders.build(parse_statement(sql)), PlanningContext())
    assert isinstance(plan, EngineSqlPlan)
    if "IDENTIFIED BY" in sql:
        assert "temporary" not in repr(plan)
        assert len(plan.private_bindings) == 1
    else:
        assert plan.engine_sql == sql


@pytest.mark.parametrize("sql", [
    "CREATE USER alice DEFAULT ROLE analyst",
    "SET DEFAULT ROLE ALL TO alice",
    "SET DEFAULT ROLE NONE TO alice",
    "SET DEFAULT ROLE analyst, reader TO alice",
    "ALTER USER alice DEFAULT ROLE ALL",
    "ALTER USER alice DEFAULT ROLE NONE",
    "ALTER USER alice DEFAULT ROLE analyst, reader",
])
async def test_account_sql_cannot_assign_or_activate_ambiguous_roles(sql):
    from app.modules.access_control.service import AccessControlError

    with pytest.raises((ValueError, AccessControlError)):
        await SQLPlanner().plan(ast_builders.build(parse_statement(sql)), PlanningContext())
