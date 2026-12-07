from contextlib import asynccontextmanager
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from app.sql_frontend.ast.builder import ast_builders
from app.sql_frontend.binding.catalog import Binder
from app.sql_frontend.binding.models import (
    BoundColumn,
    BoundOutputColumn,
    BoundRelation,
    BoundTable,
    TableName,
)
from app.sql_frontend.binding.relations import RelationBinder
from app.sql_frontend.binding.schema import alter_eligibility, compare_schema, map_by_name
from app.sql_frontend.binding.types import (
    TypeCompatibility,
    TypeCompatibilityChecker,
    parse_sql_type,
)
from app.sql_frontend.context import PlanningContext
from app.sql_frontend.errors import BindingError
from app.sql_frontend.parser import parse_statement
from app.sql_frontend.planning.planner import SQLPlanner
from app.sql_frontend.stages import planned_stages


async def test_stage_template_keeps_rewrites_without_ast_rescan():
    sql = "SELECT * FROM @s/a.csv a JOIN @db.public.s.b.csv b ON a.id=b.id"
    plan = await SQLPlanner().plan(ast_builders.build(parse_statement(sql)), PlanningContext())
    rewritten = replace(plan, engine_sql="/* rule prefix */ " + plan.engine_sql + " LIMIT 3")
    stages = planned_stages(rewritten)
    assert stages.original_sql.startswith("/* rule prefix */") and stages.original_sql.endswith(
        "LIMIT 3"
    )
    assert len(stages.stage_refs) == 2 and stages.stage_refs[0].file_name == "a.csv"
    for ref in stages.stage_refs:
        assert stages.original_sql[ref.start : ref.end] == ref.full_match
    with pytest.raises(ValueError):
        planned_stages(replace(plan, engine_sql="SELECT 1"))


@pytest.mark.parametrize(
    "join,expected", [("LEFT", [False, True]), ("RIGHT", [True, False]), ("FULL", [True, True])]
)
async def test_outer_join_output_nullability(join, expected):
    binder = RelationBinder(Binder(Catalog()), database="db")
    bound = await binder.bind_relation(f"SELECT a.id,b.id FROM t a {join} JOIN t b ON a.id=b.id")
    assert [column.nullable for column in bound.columns] == expected


class Catalog:
    def __init__(self):
        self.calls = 0

    async def resolve_table(self, name):
        return BoundTable(name, "VIEW")

    async def get_columns(self, name):
        self.calls += 1
        return (BoundColumn("id", "INT", 1, False), BoundColumn("label", "VARCHAR(32)", 2, True))


@pytest.mark.parametrize(
    "sql,names,kinds",
    [
        ("SELECT * FROM t", ["id", "label"], ["INTEGER", "VARCHAR"]),
        ("SELECT t.* FROM t", ["id", "label"], ["INTEGER", "VARCHAR"]),
        (
            "SELECT label AS Name,id,id AS id FROM t",
            ["Name", "id", "id"],
            ["VARCHAR", "INTEGER", "INTEGER"],
        ),
        ("SELECT id+1 AS computed FROM t", ["computed"], ["UNKNOWN"]),
        ("WITH c(a,b) AS (SELECT * FROM t) SELECT b,a FROM c", ["b", "a"], ["VARCHAR", "INTEGER"]),
        ("SELECT a.* FROM (SELECT label,id FROM t) a", ["label", "id"], ["VARCHAR", "INTEGER"]),
        (
            "SELECT a.id,b.label FROM t a JOIN t b ON a.id=b.id",
            ["id", "label"],
            ["INTEGER", "VARCHAR"],
        ),
    ],
)
async def test_relation_outputs_are_ordered_and_cached(sql, names, kinds):
    catalog = Catalog()
    binder = RelationBinder(Binder(catalog), database="db")
    bound = await binder.bind_relation(sql)
    assert [column.name for column in bound.columns] == names
    assert [column.sql_type.kind for column in bound.columns] == kinds
    assert await binder.bind_relation(sql) is bound
    assert catalog.calls == 1


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT id+1 FROM t",
        "SELECT id FROM t a JOIN t b ON a.id=b.id",
        "WITH c(a) AS (SELECT * FROM t) SELECT * FROM c",
        "SELECT * FROM t UNION SELECT * FROM t",
    ],
)
async def test_undetermined_relation_outputs_fail_structurally(sql):
    with pytest.raises(BindingError):
        await RelationBinder(Binder(Catalog())).bind_relation(sql)


async def test_stage_relation_provider_is_lazy():
    provider = AsyncMock(
        return_value=BoundRelation((BoundOutputColumn("id", parse_sql_type("INT")),))
    )
    binder = RelationBinder(Binder(Catalog()), stage_schema=provider)
    assert (await binder.bind_relation("SELECT x.* FROM @s/file.parquet x")).columns[0].name == "id"
    provider.assert_awaited_once()


@pytest.mark.parametrize(
    "raw,kind",
    [
        ("decimal128(38,9)", "DECIMAL"),
        ("varchar(64)", "VARCHAR"),
        ("ARRAY<MAP<VARCHAR(8),STRUCT<a:INT,b:ARRAY<DECIMAL(12,3)>>>>", "ARRAY"),
        ("futurevector(8)", "UNKNOWN"),
        ("decimal(2,4)", "UNKNOWN"),
    ],
)
def test_nested_types_keep_raw_engine_type(raw, kind):
    typ = parse_sql_type(raw)
    assert typ.kind == kind and typ.raw == raw


@pytest.mark.parametrize(
    "source,target,result",
    [
        ("INT", "BIGINT", "SAFE_WIDEN"),
        ("BIGINT", "INT", "LOSSY"),
        ("DECIMAL(12,3)", "DECIMAL(14,4)", "SAFE_WIDEN"),
        ("DECIMAL(12,3)", "DECIMAL(12,1)", "LOSSY"),
        ("ARRAY<INT>", "ARRAY<BIGINT>", "SAFE_WIDEN"),
        ("ARRAY<future>", "ARRAY<future>", "UNKNOWN"),
    ],
)
def test_schema_widening_is_distinct_from_casting(source, target, result):
    assert TypeCompatibilityChecker.compare(
        parse_sql_type(source), parse_sql_type(target)
    ) == getattr(TypeCompatibility, result)
    assert (
        TypeCompatibilityChecker.query_assignment(parse_sql_type("INT"), parse_sql_type("DOUBLE"))
        == TypeCompatibility.IMPLICIT_CAST
    )
    assert not TypeCompatibilityChecker.safe_schema_widen(
        parse_sql_type("INT"), parse_sql_type("DOUBLE")
    )


def test_name_mapping_and_schema_delta_readiness():
    integer = parse_sql_type("INT")
    source = BoundRelation((BoundOutputColumn("B", integer), BoundOutputColumn("a", integer)))
    target = BoundRelation((BoundOutputColumn("A", integer), BoundOutputColumn("b", integer)))
    assert [item.source.name for item in map_by_name(source, target)] == ["a", "B"]
    with pytest.raises(BindingError, match="Duplicate"):
        map_by_name(BoundRelation((source.columns[0], source.columns[0])), target)
    with pytest.raises(BindingError, match="Missing"):
        map_by_name(BoundRelation(source.columns[:1]), target)
    table = BoundTable(
        TableName("t", "db"),
        "BASE TABLE",
        (BoundColumn("a", "INT", 1, False),),
        key_type="DUPLICATE",
        partition_columns=(),
    )
    delta = compare_schema(source, table)
    assert delta.safe_candidate and delta.additions[0].column.name == "B"
    assert alter_eligibility(table.columns[0]) == (
        "auto_increment_unknown",
        "key_column_unknown",
        "hidden_unknown",
        "partition_column_unknown",
    )
    assert not compare_schema(source, replace(table, key_type=None)).safe_candidate


class Connection:
    def __init__(self, fail=None):
        self.commands = []
        self.fail = fail
        self.closed = False

    @asynccontextmanager
    async def cursor(self):
        yield self

    async def execute(self, sql):
        self.commands.append(sql)
        if sql == self.fail:
            raise RuntimeError("lost response")

    async def select_database(self, db):
        self.commands.append("USE " + db)

    def discard(self):
        self.closed = True
