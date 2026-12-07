
import pytest

from app.sql_frontend.ast.builder import ast_builders
from app.sql_frontend.context import PlanningContext
from app.sql_frontend.errors import SemanticError
from app.sql_frontend.parser import parse_statement
from app.sql_frontend.planning.execution import EngineSqlPlan
from app.sql_frontend.planning.planner import SQLPlanner


@pytest.mark.parametrize(
    "sql,columns,reads",
    [
        ("INSERT INTO records (id, value) VALUES (1, 'one')", ("id", "value"), ()),
        (
            "INSERT INTO records (`id`, `value`) VALUES (1, DEFAULT), (2, 'two')",
            ("id", "value"),
            (),
        ),
        (
            "INSERT INTO records WITH LABEL batch1 (id, value) VALUES (1, 'one')",
            ("id", "value"),
            (),
        ),
        (
            "INSERT INTO records (id, value) WITH LABEL batch1 VALUES (1, 'one')",
            ("id", "value"),
            (),
        ),
        ("INSERT INTO records WITH LABEL batch1 VALUES (1, 'one')", None, ()),
        ("INSERT INTO records VALUES (1, 'one')", None, ()),
        (
            "INSERT INTO records (id, value) SELECT id, value FROM source_records",
            ("id", "value"),
            (("default_catalog", "db", "source_records"),),
        ),
    ],
)
async def test_insert_preserves_sql_and_extracts_explicit_columns(sql, columns, reads):
    plan = await SQLPlanner().plan(
        ast_builders.build(parse_statement(sql)), PlanningContext(database="db")
    )
    assert isinstance(plan, EngineSqlPlan)
    assert plan.engine_sql == sql
    assert plan.effects.writes_data
    assert not plan.requires_confirmation
    intent = plan.transaction_intent
    assert intent is not None
    assert intent.kind == "insert"
    assert intent.target == ("default_catalog", "db", "records")
    assert intent.columns == columns
    assert intent.reads == reads
    assert intent.proven


def test_insert_into_files_with_a_storage_url_is_refused():
    # An unload writes only to a stage; a storage URL never reaches planning.
    with pytest.raises(SemanticError, match="writes only to a stage"):
        ast_builders.build(
            parse_statement(
                "INSERT INTO FILES('path'='s3://exports/results/', 'format'='parquet') SELECT 1"
            )
        )
