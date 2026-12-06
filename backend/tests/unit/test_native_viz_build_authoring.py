"""D4/D5/D14/D15/D18 authoring: calculated fields, what-if and field parameters,
tooltip pages, filter page sync and KPI rules, end to end through the contracts,
operations and the governed aggregate planner."""

from __future__ import annotations

import json
from decimal import Decimal
from pathlib import Path
from typing import Any
from uuid import UUID

import pytest
from pydantic import ValidationError

from app.modules.viz.aggregate import plan_aggregate
from app.modules.viz.calc.syntax import CalcError
from app.modules.viz.calculated import (
    Calculations,
    chart_calculations,
    dataset_calculations,
    validate_dashboard_calculations,
    what_if_values,
)
from app.modules.viz.contracts.charts import ChartDefinition
from app.modules.viz.contracts.commands import Operation
from app.modules.viz.contracts.dashboards import DashboardDefinition
from app.modules.viz.contracts.datasets import DatasetDefinition, DatasetField
from app.modules.viz.contracts.queries import DatasetQueryRequest
from app.modules.viz.operations import apply_operation
from app.sql_frontend.errors import SemanticError

GOLDEN = (Path(__file__).resolve().parents[1] / "fixtures" / "viz_dashboards_v3"
          / "build-authoring.json")
DATASET = UUID("00000000-0000-4000-8000-000000000900")


def U(n: int) -> str:
    return f"00000000-0000-4000-8000-{n:012d}"


def field(name: str, logical: str, role: str = "dimension") -> DatasetField:
    physical = {"string": "VARCHAR(64)", "decimal": "DECIMAL(18,2)", "integer": "BIGINT",
                "date": "DATE"}[logical]
    return DatasetField(field_id=name, name=name, source_column=name, logical_type=logical,
                        physical_type=physical, semantic_role=role, nullable=True)


FIELDS = (
    field("city", "string"), field("region", "string"), field("store_name", "string"),
    field("channel", "string"), field("member_tier", "string"), field("order_id", "integer"),
    field("net_revenue", "decimal", "measure"), field("refunds", "decimal", "measure"),
)


def golden() -> dict[str, Any]:
    return json.loads(GOLDEN.read_text())


def dataset() -> DatasetDefinition:
    return DatasetDefinition.model_validate({
        "dataset_id": str(DATASET), "title": "sales_analytics",
        "source": {"kind": "table", "catalog": "default_catalog", "database": "retail",
                   "object_name": "sales", "physical_id": "1"},
        "fields": [item.model_dump(mode="json") for item in FIELDS],
        "schema_fingerprint": "a" * 64,
    })


def chart(measure: dict[str, Any]) -> ChartDefinition:
    return ChartDefinition.model_validate({
        "chart_id": U(20), "title": "Weekly revenue and refund rate",
        "dataset_id": str(DATASET), "dataset_revision": 4, "visual": "combo",
        "encoding": {"kind": "cartesian", "dimensions": [{"field_id": "city"}],
                     "measures": [{"field_id": "net_revenue", "aggregation": "sum"},
                                  {**measure, "axis": "right", "series": "line"}]},
    })


# ── Contracts ───────────────────────────────────────────────────────────

def test_the_golden_reads_back_byte_for_byte():
    stored = golden()
    assert json.loads(json.dumps(
        DashboardDefinition.model_validate(stored).model_dump(mode="json"), sort_keys=True,
    )) == stored


def test_new_fields_are_omitted_when_unused_so_earlier_revisions_keep_their_bytes():
    stored = golden()
    for key in ("calculations", "parameters"):
        stored.pop(key)
    stored["pages"] = [page for page in stored["pages"] if page.get("kind") != "tooltip"]
    stored["pages"][0]["elements"] = [
        {k: v for k, v in item.items() if k != "tooltip_page_id"}
        for item in stored["pages"][0]["elements"] if item["kind"] != "parameter"]
    for item in stored["filters"]:
        item.pop("pages", None)
    dumped = json.dumps(DashboardDefinition.model_validate(stored).model_dump(mode="json"))
    for key in ("calculations", "parameters", "tooltip_page_id", '"kind": "report"', '"pages": []'):
        assert key not in dumped


@pytest.mark.parametrize(("change", "reason"), [
    (lambda d: d["pages"][2].update(kind="report"), "at least 320 by 200"),
    (lambda d: d["pages"][0]["elements"][0].update(tooltip_page_id=U(3)), "tooltip page"),
    (lambda d: d["filters"][0]["pages"].append({"page_id": U(77)}), "unknown page"),
    (lambda d: d["filters"][0]["pages"][0].update(sync=False), "must also apply"),
    (lambda d: d["calculations"][1].update(name="AVG_basket_members"), "unique"),
    (lambda d: d["parameters"][0].update(parameter_id="avg_basket_members"), "differ"),
    (lambda d: d["parameters"][0]["default"].update(value="80"), "between its minimum"),
    (lambda d: d["parameters"][0]["step"].update(value="0"), "step must be positive"),
    (lambda d: d["parameters"][1].update(default_field_id="region"), "one of its fields"),
    (lambda d: d["parameters"][1].update(targets=[U(99)]), "datasets and visuals"),
    (lambda d: d["pages"][0]["elements"][2].update(result="unknown"), "what-if control"),
])
def test_authoring_references_are_checked(change, reason):
    document = golden()
    change(document)
    with pytest.raises(ValidationError) as refused:
        DashboardDefinition.model_validate(document)
    assert reason in str(refused.value)


def test_kpi_cards_take_ordered_rules_with_an_effect():
    kpi = {**chart({"field_id": "refunds", "aggregation": "sum"}).model_dump(mode="json"),
           "visual": "kpi", "encoding": {"kind": "single_measure",
                                         "measure": {"field_id": "refunds", "aggregation": "sum"}}}
    kpi["style"] = {"conditional_formats": [
        {"field_id": "refunds", "kind": "rule", "operator": "gt",
         "value": {"type": "decimal", "value": "4.0"}, "tone": "negative",
         "effect": "border_and_value"},
        {"field_id": "refunds", "kind": "rule", "operator": "between",
         "value": {"type": "decimal", "value": "3.0"},
         "maximum": {"type": "decimal", "value": "4.0"}, "tone": "warning", "effect": "value"},
    ]}
    parsed = ChartDefinition.model_validate(kpi)
    assert [item.effect for item in parsed.style.conditional_formats] == [
        "border_and_value", "value"]
    kpi["style"]["conditional_formats"].append({"field_id": "refunds", "kind": "scale"})
    with pytest.raises(ValidationError, match="formatted by rules"):
        ChartDefinition.model_validate(kpi)


def test_a_between_rule_needs_ordered_bounds():
    with pytest.raises(ValidationError, match="Only a between rule"):
        ChartDefinition.model_validate({**chart({"field_id": "refunds", "aggregation": "sum"})
                                        .model_dump(mode="json"), "visual": "table",
                                        "encoding": {"kind": "table", "measures": [
                                            {"field_id": "refunds", "aggregation": "sum"}]},
                                        "style": {"conditional_formats": [
                                            {"field_id": "refunds", "kind": "rule",
                                             "operator": "between",
                                             "value": {"type": "decimal", "value": "1"}}]}})


# ── Operations ──────────────────────────────────────────────────────────

def operation(*changes: dict[str, Any]) -> Operation:
    return Operation.model_validate({"operation_id": U(800), "expected_revision": 1,
                                     "changes": list(changes)})


def test_calculations_and_parameters_replace_as_operations():
    document = DashboardDefinition.model_validate(golden())
    updated = apply_operation(document, operation(
        {"op": "calculations.replace", "calculations": golden()["calculations"][::-1]},
    ))
    assert [item.name for item in updated.calculations] == [
        "projected_net_revenue", "avg_basket_members"]
    # The what-if card still shows projected_net_revenue and reads refund_cut.
    with pytest.raises(ValidationError, match="what-if control"):
        apply_operation(document, operation(
            {"op": "calculations.replace", "calculations": golden()["calculations"][:1]}))
    with pytest.raises(ValidationError, match="what-if control"):
        apply_operation(document, operation({"op": "parameters.replace", "parameters": []}))


def test_removing_a_tooltip_page_or_a_visual_cleans_what_referred_to_it():
    document = DashboardDefinition.model_validate(golden())
    updated = apply_operation(document, operation({"op": "page.remove", "page_id": U(4)}))
    visual = updated.pages[0].elements[0]
    assert visual.tooltip_page_id is None
    updated = apply_operation(document, operation(
        {"op": "elements.remove", "page_id": U(2), "element_ids": [U(10)]}))
    breakdown = next(item for item in updated.parameters if item.kind == "fields")
    assert breakdown.targets == ()


def test_a_visual_can_be_given_a_tooltip_page_by_patch():
    stored = golden()
    stored["pages"][0]["elements"][0].pop("tooltip_page_id")
    document = DashboardDefinition.model_validate(stored)
    updated = apply_operation(document, operation({"op": "elements.update", "page_id": U(2),
        "updates": [{"element_id": U(10), "set": {"tooltip_page_id": U(4)}}]}))
    assert str(updated.pages[0].elements[0].tooltip_page_id) == U(4)


# ── Formulas: check, what-if and governed lowering ─────────────────────

def test_formulas_are_checked_against_dataset_fields_and_parameters():
    calcs = dataset_calculations(DashboardDefinition.model_validate(golden()), dataset())
    checked = calcs.check_all()
    assert checked["avg_basket_members"].info.level == "aggregate"
    assert checked["avg_basket_members"].returns == "Number"
    assert "refund_cut" in checked["projected_net_revenue"].info.references
    with pytest.raises(CalcError, match="COUNTD is written"):
        calcs.check("SUM([net_revenue]) / COUNTD()")
    with pytest.raises(CalcError, match="does not exist"):
        calcs.check("SUM([basket])")


def test_what_if_values_are_bounded_and_percent_is_a_fraction():
    document = DashboardDefinition.model_validate(golden())
    assert what_if_values(document, {"refund_cut": Decimal("20")}) == {"refund_cut": Decimal("0.2")}
    assert what_if_values(document, {}) == {"refund_cut": Decimal("0")}
    with pytest.raises(SemanticError, match="outside its range"):
        what_if_values(document, {"refund_cut": Decimal("60")})
    with pytest.raises(SemanticError, match="unknown what-if"):
        what_if_values(document, {"other": Decimal("1")})


def test_a_calculated_measure_is_lowered_into_the_governed_select():
    document = DashboardDefinition.model_validate(golden())
    calcs = dataset_calculations(document, dataset(), {"refund_cut": Decimal("20")})
    request = DatasetQueryRequest(
        revision=4, dimensions=[{"field_id": "city"}],
        measures=[{"field_id": "calc:projected_net_revenue", "aggregation": "agg"},
                  {"field_id": "calc:avg_basket_members", "aggregation": "agg"}],
        context={"dashboard_id": U(1), "revision": 2,
                 "what_if": [{"parameter_id": "refund_cut",
                              "value": {"type": "decimal", "value": "20"}}]},
    )
    plan = plan_aggregate("SELECT * FROM sales", FIELDS, request, dataset_id=str(DATASET),
                          reserved_parameters=set(), calculations=calcs)
    assert "* 0.2)" in plan.sql and "COUNT(DISTINCT" in plan.sql
    assert "`net_revenue`" in plan.sql and "AS `m1`" in plan.sql
    assert [column.field_id for column in plan.columns[1:]] == [
        "calc:projected_net_revenue", "calc:avg_basket_members"]
    assert plan.values == []  # the formula carries no text values into SQL


def test_calculated_fields_need_their_dashboard_and_their_own_aggregation():
    with pytest.raises(ValidationError, match="through its dashboard"):
        DatasetQueryRequest(revision=4, measures=[{"field_id": "calc:x", "aggregation": "agg"}])
    with pytest.raises(ValidationError, match="aggregates by itself"):
        DatasetQueryRequest(revision=4, measures=[{"field_id": "net_revenue",
                                                    "aggregation": "agg"}])
    calcs = dataset_calculations(DashboardDefinition.model_validate(golden()), dataset())
    with pytest.raises(SemanticError, match="already aggregates"):
        calcs.measure("avg_basket_members", "sum")
    with pytest.raises(SemanticError, match="unknown calculated"):
        calcs.measure("nope", "agg")


def test_a_row_formula_is_aggregated_as_asked():
    calcs = Calculations(FIELDS, [], {})
    calcs.formulas = {"net_after_refunds": "[net_revenue] - [refunds]"}
    sql, logical = calcs.measure("net_after_refunds", "sum")
    assert sql.startswith("CAST(SUM(CAST((`net_revenue` - `refunds`)") and logical == "decimal"


def test_dashboard_save_checks_formulas_and_the_fields_charts_use():
    document = DashboardDefinition.model_validate(golden())
    datasets = {(DATASET, 4): dataset()}
    good = {(UUID(U(20)), 3): chart({"field_id": "calc:avg_basket_members",
                                     "aggregation": "agg"}),
            (UUID(U(21)), 1): chart({"field_id": "refunds", "aggregation": "sum"})}
    validate_dashboard_calculations(document, datasets, good)
    assert chart_calculations(good[(UUID(U(20)), 3)]) == {"avg_basket_members"}
    missing = {**good, (UUID(U(20)), 3): chart({"field_id": "calc:refund_rate",
                                                "aggregation": "agg"})}
    with pytest.raises(ValueError, match="lacks: refund_rate"):
        validate_dashboard_calculations(document, datasets, missing)
    broken = golden()
    broken["calculations"][0]["formula"] = "SUM([basket])"
    with pytest.raises(ValueError, match="Calculated field is invalid"):
        validate_dashboard_calculations(
            DashboardDefinition.model_validate(broken), datasets, good)


NUSA = {"name": "Nusa Retail", "series": ["#1A66CC", "#F59E0B", "#0EA5B7"], "page": "#F5F6F8",
        "card_border": "#E6E8EC", "warning": "#F59E0B"}


def test_a_report_theme_is_set_and_cleared_as_an_operation_and_absent_keeps_the_bytes():
    document = DashboardDefinition.model_validate(golden())
    assert "theme" not in document.model_dump(mode="json")
    themed = apply_operation(document, operation({"op": "theme.set", "theme": NUSA}))
    assert themed.theme is not None and themed.theme.name == "Nusa Retail"
    assert themed.model_dump(mode="json")["theme"]["card_border"] == "#E6E8EC"
    cleared = apply_operation(themed, operation({"op": "theme.set", "theme": None}))
    assert cleared.theme is None
    assert cleared.model_dump(mode="json") == document.model_dump(mode="json")


@pytest.mark.parametrize("bad", [
    {**NUSA, "series": []},
    {**NUSA, "series": ["#1A66CC"] * 10},
    {**NUSA, "page": "blue"},
    {**NUSA, "card_border": "#E6E8E"},
    {**NUSA, "name": ""},
    {**NUSA, "extra": 1},
])
def test_a_report_theme_refuses_what_is_not_a_brand_colour(bad):
    with pytest.raises(ValidationError):
        apply_operation(
            DashboardDefinition.model_validate(golden()),
            operation({"op": "theme.set", "theme": bad}),
        )
