"""Apache Ossie 0.1.1 interchange: the official example imports, every
unsupported construct is reported at its YAML path, and an export imports
back to the same semantic view (grammar/ddl.md section 12)."""

from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest
import yaml

from app.modules.agents.semantic.ir import FieldKind, SemanticModelIR
from app.modules.agents.semantic.ossie import parse_ossie
from app.modules.agents.semantic.ossie_interchange import (
    OSSIE_VERSION,
    export_ossie_document,
    export_ossie_yaml,
    import_ossie_yaml,
)
from app.modules.agents.semantic.serialize import to_ossie_document

TPCDS = Path(__file__).parents[1] / "fixtures" / "ossie" / "tpcds_semantic_model.yaml"
LAKESPACE_EXAMPLE = Path("app/modules/agents/examples/lakespace_sales.ossie.yaml")


def _official() -> dict:
    return yaml.safe_load(TPCDS.read_text())


def _paths(result) -> list[str]:
    return [p.path for p in result.errors]


def _import(document: dict):
    return import_ossie_yaml(yaml.safe_dump(document, sort_keys=False))


def _minimal() -> dict:
    return {
        "version": "0.1.1",
        "semantic_model": [{
            "name": "orders_model",
            "datasets": [{
                "name": "orders",
                "source": "sales.public.orders",
                "primary_key": ["id"],
                "fields": [
                    {"name": "id", "expression": {"dialects": [
                        {"dialect": "ANSI_SQL", "expression": "id"}]}},
                    {"name": "amount", "expression": {"dialects": [
                        {"dialect": "ANSI_SQL", "expression": "amount"}]}},
                ],
            }],
            "metrics": [{"name": "revenue", "expression": {"dialects": [
                {"dialect": "ANSI_SQL", "expression": "SUM(orders.amount)"}]}}],
        }],
    }


def test_the_pinned_version_is_the_stable_release():
    assert OSSIE_VERSION == "0.1.1"
    assert _official()["version"] == OSSIE_VERSION


def test_the_official_example_maps_onto_the_semantic_view_model():
    result = import_ossie_yaml(TPCDS.read_text())
    assert result.valid, [str(e) for e in result.errors]
    definition = result.definition
    assert definition["name"] == "tpcds_retail_model"
    assert definition["version"] == "0.1.1"
    assert "retail analytics" in definition["ai_context"]["instructions"]
    ir = SemanticModelIR.from_ossie(definition)
    official = _official()["semantic_model"][0]
    assert [d.name for d in ir.datasets] == [d["name"] for d in official["datasets"]]
    store_sales = next(d for d in ir.datasets if d.name == "store_sales")
    assert store_sales.source == "tpcds.public.store_sales"
    assert store_sales.grain.keys == ("ss_item_sk", "ss_ticket_number")
    assert "POS data" in store_sales.synonyms
    fields = {f.name: f for d in ir.datasets for f in d.fields}
    # dimension.is_time -> time dimension; dimension -> dimension; none -> fact.
    official_fields = {
        f["name"]: f for d in official["datasets"] for f in d.get("fields") or []
    }
    for name, raw in official_fields.items():
        dimension = raw.get("dimension")
        if dimension is None:
            assert fields[name].kind == FieldKind.FACT, name
        else:
            assert fields[name].kind == FieldKind.DIMENSION, name
            assert fields[name].is_time is bool(dimension.get("is_time")), name
    assert any(f.is_time for f in fields.values())
    assert any(f.kind == FieldKind.FACT for f in fields.values())
    # Relationships: from is the many side.
    assert {r.name for r in ir.relationships} == {r["name"] for r in official["relationships"]}
    assert all(r.cardinality == "many_to_one" for r in ir.relationships)
    # Model-level metrics with their base dataset inferred.
    metrics = {m.name: m for m in ir.metrics}
    assert metrics["total_sales"].expression == "SUM(store_sales.ss_ext_sales_price)"
    assert metrics["total_sales"].base_dataset == "store_sales"
    assert "gross sales" in metrics["total_sales"].synonyms


def test_other_vendors_extensions_are_kept_and_reported():
    result = import_ossie_yaml(TPCDS.read_text())
    official = _official()["semantic_model"][0]["custom_extensions"]
    assert result.definition["custom_extensions"] == official
    assert [w.path for w in result.warnings] == [
        f"semantic_model[0].custom_extensions[{i}]" for i in range(len(official))
    ]


def test_an_export_of_the_official_example_imports_to_the_same_view():
    first = import_ossie_yaml(TPCDS.read_text())
    text = export_ossie_yaml(first.definition)
    document = yaml.safe_load(text)
    assert document["version"] == "0.1.1"
    assert len(document["semantic_model"]) == 1
    again = import_ossie_yaml(text)
    assert again.valid, [str(e) for e in again.errors]
    assert again.definition == first.definition
    # The export is plain Ossie: no LakeSpace extension was needed.
    assert "lakespace" not in text


def test_a_lakespace_view_round_trips_through_ossie():
    stored = parse_ossie(LAKESPACE_EXAMPLE.read_text()).as_dict()
    text = export_ossie_yaml(stored)
    again = import_ossie_yaml(text)
    assert again.valid, [str(e) for e in again.errors]
    assert again.definition == stored
    # LakeSpace-only settings travel in one COMMON extension per item.
    for extension in export_ossie_document(stored)["semantic_model"][0].get(
        "custom_extensions", []
    ):
        assert extension["vendor_name"] == "COMMON"
        assert set(json.loads(extension["data"])) == {"lakespace"}


def test_the_create_path_stores_the_imported_definition_unchanged():
    definition = import_ossie_yaml(TPCDS.read_text()).definition
    stored = parse_ossie(json.dumps(to_ossie_document(definition))).as_dict()
    assert stored == definition


def test_other_dialects_are_kept_for_export_with_a_warning():
    document = _minimal()
    field = document["semantic_model"][0]["datasets"][0]["fields"][1]
    field["expression"]["dialects"].append({"dialect": "SNOWFLAKE", "expression": "AMOUNT"})
    result = _import(document)
    assert result.valid
    assert [w.path for w in result.warnings] == [
        "semantic_model[0].datasets[0].fields[1].expression.dialects"
    ]
    exported = export_ossie_document(result.definition)
    dialects = exported["semantic_model"][0]["datasets"][0]["fields"][1]["expression"]
    assert dialects == {"dialects": [
        {"dialect": "ANSI_SQL", "expression": "amount"},
        {"dialect": "SNOWFLAKE", "expression": "AMOUNT"},
    ]}
    assert import_ossie_yaml(export_ossie_yaml(result.definition)).definition == (
        result.definition
    )


def test_a_field_label_is_kept():
    document = _minimal()
    document["semantic_model"][0]["datasets"][0]["fields"][1]["label"] = "Money"
    result = _import(document)
    assert result.definition["datasets"][0]["fields"][1]["label"] == "Money"
    assert "label: Money" in export_ossie_yaml(result.definition)


def _broken(change) -> list[str]:
    document = _minimal()
    change(document)
    result = _import(document)
    assert not result.valid
    return _paths(result)


@pytest.mark.parametrize(
    ("change", "path"),
    [
        (lambda d: d.update(version="0.3.0.dev0"), "version"),
        (lambda d: d.update(version="0.2.0.dev0"), "version"),
        (lambda d: d.pop("version"), "version"),
        (lambda d: d.update(extra=1), "extra"),
        (lambda d: d["semantic_model"].append(copy.deepcopy(d["semantic_model"][0])),
         "semantic_model[1]"),
        (lambda d: d["semantic_model"][0].update(owner="x"), "semantic_model[0].owner"),
        (lambda d: d["semantic_model"][0]["datasets"][0].update(grain={"keys": ["id"]}),
         "semantic_model[0].datasets[0].grain"),
        (lambda d: d["semantic_model"][0]["datasets"][0]["fields"][0].update(datatype="int"),
         "semantic_model[0].datasets[0].fields[0].datatype"),
        (lambda d: d["semantic_model"][0]["datasets"][0]["fields"][0].update(
            dimension={"is_time": "yes"}),
         "semantic_model[0].datasets[0].fields[0].dimension.is_time"),
        (lambda d: d["semantic_model"][0]["datasets"][0]["fields"][0].update(
            dimension={"is_time": True, "granularity": "day"}),
         "semantic_model[0].datasets[0].fields[0].dimension.granularity"),
        (lambda d: d["semantic_model"][0]["datasets"][0]["fields"][1].update(
            expression={"dialects": [{"dialect": "SNOWFLAKE", "expression": "amount"}]}),
         "semantic_model[0].datasets[0].fields[1].expression.dialects"),
        (lambda d: d["semantic_model"][0]["metrics"][0].update(
            expression={"dialects": [{"dialect": "MDX", "expression": "[Measures].x"}]}),
         "semantic_model[0].metrics[0].expression.dialects"),
        (lambda d: d["semantic_model"][0]["metrics"][0].update(
            expression={"dialects": [{"dialect": "PYTHON", "expression": "x"}]}),
         "semantic_model[0].metrics[0].expression.dialects[0].dialect"),
        (lambda d: d["semantic_model"][0]["datasets"][0].update(
            source="SELECT * FROM sales.public.orders"),
         "semantic_model[0].datasets[0].source"),
        (lambda d: d["semantic_model"][0]["datasets"][0].update(source='"Sales".orders'),
         "semantic_model[0].datasets[0].source"),
        (lambda d: d["semantic_model"][0]["datasets"][0].update(source="orders"),
         "semantic_model[0].datasets[0].source"),
        (lambda d: d["semantic_model"][0].update(relationships=[{
            "name": "r", "from": "orders", "to": "customers", "from_columns": ["id"],
            "to_columns": ["id"]}]), "semantic_model[0].relationships[0].to"),
        (lambda d: d["semantic_model"][0].update(relationships=[{
            "name": "r", "from": "orders", "to": "orders", "from_columns": ["id", "amount"],
            "to_columns": ["id"]}]), "semantic_model[0].relationships[0].to_columns"),
        (lambda d: d["semantic_model"][0].update(custom_extensions=[
            {"vendor_name": "ACME", "data": "{}"}]),
         "semantic_model[0].custom_extensions[0].vendor_name"),
        (lambda d: d["semantic_model"][0].update(name="bad-name"), "semantic_model[0].name"),
        (lambda d: d["semantic_model"][0]["datasets"].append(
            copy.deepcopy(d["semantic_model"][0]["datasets"][0])),
         "semantic_model[0].datasets[1].name"),
    ],
)
def test_each_unsupported_construct_is_an_error_at_its_path(change, path):
    assert path in _broken(change)


def test_the_flat_lakespace_shape_is_pointed_to_semantic_model():
    result = import_ossie_yaml(LAKESPACE_EXAMPLE.read_text())
    assert _paths(result) == ["semantic_model"]


def test_bad_text_is_refused_without_a_definition():
    for text in ("", "   ", "- a list", "version: [", "x" * 1_000_001):
        result = import_ossie_yaml(text)
        assert not result.valid and result.definition is None
    leaked = import_ossie_yaml(TPCDS.read_text().replace(
        "description: Fact table containing all store sales transactions",
        "description: password=hunter2-secret-value AKIAIOSFODNN7EXAMPLE", 1))
    assert not leaked.valid
