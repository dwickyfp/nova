from dataclasses import replace

import pytest

from app.sql_frontend.analysis.effects import PlanEffects
from app.sql_frontend.ast.builder import ast_builders
from app.sql_frontend.binding.models import (
    BoundColumn,
    BoundOutputColumn,
    BoundRelation,
    BoundTable,
    TableName,
)
from app.sql_frontend.binding.schema import compare_schema, map_by_name
from app.sql_frontend.binding.types import (
    TypeCompatibility,
    TypeCompatibilityChecker,
    parse_sql_type,
)
from app.sql_frontend.context import PlanningContext
from app.sql_frontend.errors import BindingError, SemanticError
from app.sql_frontend.parser import parse_statement
from app.sql_frontend.planning.planner import SQLPlanner
from app.sql_frontend.rules.registry import RuleRegistry


@pytest.mark.parametrize(
    "source,target,result",
    [
        ("MAP<INT,INT>", "MAP<INT,BIGINT>", "SAFE_WIDEN"),
        ("MAP<INT,INT>", "MAP<BIGINT,INT>", "UNKNOWN"),
        ("STRUCT<id INT, label VARCHAR(8)>", "STRUCT<id BIGINT,label VARCHAR(32)>", "SAFE_WIDEN"),
        ("STRUCT<id INT>", "STRUCT<other INT>", "INCOMPATIBLE"),
        ("DATETIME", "VARCHAR(20)", "INCOMPATIBLE"),
        ("BOOLEAN", "BOOLEAN", "EXACT"),
    ],
)
def test_struct_map_and_non_numeric_compatibility(source, target, result):
    assert TypeCompatibilityChecker.compare(
        parse_sql_type(source), parse_sql_type(target)
    ) == getattr(TypeCompatibility, result)


@pytest.mark.parametrize(
    "flag", ["generated", "key_column", "partition_column", "auto_increment", "hidden"]
)
def test_schema_delta_marks_protected_or_unknown_changes_unsafe(flag):
    source = BoundRelation((BoundOutputColumn("id", parse_sql_type("BIGINT")),))
    kwargs = {
        "auto_increment": False,
        "key_column": False,
        "partition_column": False,
        "hidden": False,
    }
    if flag == "generated":
        kwargs["generated_expression"] = "x+1"
    else:
        kwargs[flag] = True
    table = BoundTable(
        TableName("t", "db"),
        "BASE TABLE",
        (BoundColumn("id", "INT", 1, False, **kwargs),),
        key_type="PRIMARY",
        partition_columns=(),
    )
    delta = compare_schema(source, table)
    assert not delta.safe_candidate
    assert ("generated_column" if flag == "generated" else flag) in delta.unsafe_reasons


def test_name_mapping_extra_columns_type_mismatch_and_ambiguity():
    target = BoundRelation((BoundOutputColumn("id", parse_sql_type("INT")),))
    with pytest.raises(BindingError, match="Extra"):
        map_by_name(BoundRelation(target.columns + (BoundOutputColumn("phone"),)), target)
    with pytest.raises(BindingError, match="types"):
        map_by_name(BoundRelation((BoundOutputColumn("id", parse_sql_type("DATETIME")),)), target)
    with pytest.raises(BindingError, match="Duplicate"):
        map_by_name(
            BoundRelation((target.columns[0], replace(target.columns[0], name="ID"))), target
        )


async def test_rules_cannot_add_undeclared_effects_and_declared_mutation_preflights():
    class Rule:
        name = "custom_mutation"
        effect_bound = PlanEffects(updates_rows=True, writes_data=True)

        def matches(self, plan, context):
            return True

        async def apply(self, plan, context):
            return replace(
                plan, effects=plan.effects | self.effect_bound, requires_confirmation=True
            )

    rules = RuleRegistry()
    rules.register(Rule())
    planner = SQLPlanner(rules=rules)
    statement = ast_builders.build(parse_statement("SELECT 1"))
    assert planner.preflight(statement).requires_confirmation
    assert (await planner.plan(statement, PlanningContext())).requires_confirmation
    Rule.effect_bound = PlanEffects()

    async def bad_apply(self, plan, context):
        return replace(plan, effects=plan.effects | PlanEffects(deletes_rows=True))

    Rule.apply = bad_apply
    with pytest.raises(SemanticError, match="declared"):
        await planner.plan(statement, PlanningContext())
