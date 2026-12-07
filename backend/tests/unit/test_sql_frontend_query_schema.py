from dataclasses import asdict

import pytest

from app.modules.query.repository import QueryResult
from app.sql_frontend.ast.builder import ast_builders
from app.sql_frontend.ast.statements import NativeStatement, QuerySchemaStatement
from app.sql_frontend.context import PlanningContext
from app.sql_frontend.errors import SemanticError
from app.sql_frontend.parser import parse_statement
from app.sql_frontend.planning.planner import SQLPlanner


@pytest.mark.parametrize("prefix", ["EXPLAIN", "DESC", "DESCRIBE"])
async def test_schema_statement_uses_the_shared_typed_read_plan(prefix):
    sql = prefix + " SCHEMA WITH x AS (SELECT id FROM t) SELECT id + 1 AS result FROM x"
    statement = ast_builders.build(parse_statement(sql))
    assert isinstance(statement, QuerySchemaStatement)
    plan = await SQLPlanner().plan(statement, PlanningContext())
    assert plan.engine_sql == sql
    assert plan.effects.reads_data
    assert not any(value for key, value in asdict(plan.effects).items() if key != "reads_data")
    assert not plan.requires_confirmation
    assert not plan.private_bindings
    assert not plan.stage_bindings


@pytest.mark.parametrize(
    "sql",
    [
        "EXPLAIN SCHEMA INSERT INTO t VALUES (1)",
        "EXPLAIN SCHEMA UPDATE t SET x=1",
        "EXPLAIN SCHEMA DELETE FROM t",
        "EXPLAIN SCHEMA REFRESH MATERIALIZED VIEW v",
        "CREATE TABLE t AS EXPLAIN SCHEMA SELECT 1",
        "CREATE VIEW v AS EXPLAIN SCHEMA SELECT 1",
        "EXPLAIN SCHEMA SELECT 1 INTO OUTFILE 's3://untrusted/result'",
    ],
)
def test_non_read_and_nested_forms_never_fall_through_to_engine(sql):
    with pytest.raises(SemanticError, match="top-level"):
        ast_builders.build(parse_statement(sql))


@pytest.mark.parametrize(
    "inner",
    [
        "SELECT :secret AS value",
        "SELECT @value AS value",
        "SELECT @@version AS value",
        "SELECT password('canary') AS value",
        "SELECT * FROM @stage/data.csv",
        "SELECT /*+ SET_VAR(query_timeout=1) */ 1 AS value",
        "WITH RECURSIVE c AS (SELECT 1 UNION ALL SELECT * FROM c) SELECT * FROM c",
        "SELECT * FROM files('path'='s3://untrusted/data')",
        "SELECT sleep(10) AS value",
        "SELECT ML_PREDICT('model', 1) AS value",
    ],
)
async def test_schema_inspection_cannot_trigger_external_or_unbounded_work(inner):
    # Refused while building (a FILES() read) or while planning (the rest).
    with pytest.raises(SemanticError):
        statement = ast_builders.build(parse_statement("EXPLAIN SCHEMA " + inner))
        await SQLPlanner().plan(statement, PlanningContext())


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT 1",
        "EXPLAIN SELECT 1",
        "EXPLAIN VERBOSE SELECT 1",
        "SELECT map{'x':1}",
        "SELECT [1,2,3][1:2]",
    ],
)
def test_existing_query_forms_keep_their_native_statement(sql):
    assert type(ast_builders.build(parse_statement(sql))) is NativeStatement


def schema_result(rows, **kwargs):
    return QueryResult(
        columns=["ordinal", "name", "physical_type", "nullable"], rows=rows, **kwargs
    )
