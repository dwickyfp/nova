"""The Business Ontology canvas, card figures, data and join checks (frames 16-16f)."""

from __future__ import annotations

from datetime import date
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.modules.ontology import graph as graph_module
from app.modules.ontology.contracts import RelationChange, TableRef
from app.modules.ontology.graph import OntologyGraph
from tests.unit._ontology import ADMIN, ANALYST, OUTSIDER, SALES_STEWARD
from tests.unit.test_ontology_grounding import bind
from tests.unit.test_ontology_osi import world  # noqa: F401


async def entity(world, slug, table, keys, domain=None, reviewer=SALES_STEWARD, **extra):  # noqa: F811
    created = await world.approved(
        [
            world.concept(
                domain or world.sales,
                slug,
                kind="BUSINESS_ENTITY",
                stands_for=TableRef(table=table, keys=keys),
                **extra,
            )
        ],
        reviewers=(reviewer,),
    )
    return world.concept_id(created)


async def canvas(world):  # noqa: F811
    customer = await entity(world, "Customer", "sales.customers", ["customer_id"])
    order = await entity(
        world,
        "Order",
        "sales.orders",
        ["order_id"],
        headline_label="Orders · 30 days",
        icon="box",
        summary="A paid purchase.",
    )
    await world.approved(
        [
            RelationChange(
                op="create",
                source_id=customer,
                type="RELATED_TO",
                target_id=order,
                justification="Each customer places many orders",
                verb="places",
                cardinality="1-n",
            )
        ],
        reviewers=(SALES_STEWARD,),
    )
    revenue = await bind(world, world.finance, "NetRevenue", label="Net revenue")
    await world.release()
    return customer, order, revenue


async def test_the_canvas_shows_released_meaning_with_its_wording(world):  # noqa: F811
    customer, order, revenue = await canvas(world)
    built = await OntologyGraph(world.reads).graph(ADMIN)
    cards = {item["id"]: item for item in built["concepts"]}
    assert set(cards) == {customer, order, revenue}
    assert cards[order]["trust"] == "certified" and cards[order]["certified_by"] == "sam"
    assert cards[order]["headline_label"] == "Orders · 30 days"
    # The card names the steward role that certified it, who proposed it and its picture.
    assert cards[order]["certified_role"] == SALES_STEWARD["active_role"]
    assert cards[order]["owner"] and cards[order]["icon"] == "box"
    assert cards[order]["checks_passed"] is True and cards[customer]["icon"] is None
    assert cards[order]["summary"] == "A paid purchase." and cards[customer]["summary"] is None
    assert cards[order]["views"] == ["sales"]
    assert cards[order]["tables"][0] == "sales.orders"
    assert cards[revenue]["has_headline"] is True and cards[order]["has_headline"] is False
    [relation] = built["relations"]
    assert (relation["verb"], relation["cardinality"], relation["draft"]) == (
        "places",
        "1-n",
        False,
    )
    assert relation["approved_by"] == ["Sales"]
    assert built["release"]["sequence"] == 1 and built["draft"] is None


async def test_unreleased_work_shows_as_draft_to_stewards_only(world):  # noqa: F811
    await canvas(world)
    shipment = await entity(world, "Shipment", "sales.shipments", ["shipment_id"])
    steward = {
        item["id"]: item
        for item in (await OntologyGraph(world.reads).graph(SALES_STEWARD))["concepts"]
    }
    assert steward[shipment]["trust"] == "draft" and steward[shipment]["draft_release"] == 2
    assert steward[shipment]["certified_by"] is None
    others = {item["id"] for item in (await OntologyGraph(world.reads).graph(OUTSIDER))["concepts"]}
    assert shipment not in others
    # A domain the caller cannot see is absent, with its concepts.
    outsider = await OntologyGraph(world.reads).graph(OUTSIDER)
    assert [item["name"] for item in outsider["domains"]] == ["Sales"]


async def test_a_binding_whose_view_changed_its_metric_is_drift(world):  # noqa: F811
    _customer, _order, revenue = await canvas(world)
    definition = world.catalog.views["sales"].definition
    changed = {
        **definition,
        "metrics": [
            {**definition["metrics"][0], "expression": "SUM(orders.cost)"},
            *definition["metrics"][1:],
        ],
    }
    world.catalog.publish("sales", changed)
    cards = {
        item["id"]: item for item in (await OntologyGraph(world.reads).graph(ADMIN))["concepts"]
    }
    assert cards[revenue]["trust"] == "drift"


async def test_the_figure_runs_through_the_binding_as_the_caller(world, monkeypatch):  # noqa: F811
    _customer, order, revenue = await canvas(world)
    from app.modules.intelligence import semantic_views

    calls = []

    async def query(view_id, body, user):
        calls.append((view_id, body.metrics, body.time.range, body.time.grain, user["username"]))
        if body.time.grain == "day":
            return {"rows": [["2026-11-01", 10], ["2026-11-02", 12]]}
        return {"rows": [[120.0 if body.time.range.startswith("2026-11") else 100.0]]}

    monkeypatch.setattr(semantic_views.semantic_view_service, "query", query)
    figure = await OntologyGraph(world.reads).headline(revenue, ANALYST, today=date(2026, 11, 30))
    assert (figure["value"], figure["previous"], figure["series"]) == (120.0, 100.0, [10.0, 12.0])
    assert figure["as_role"] == "finance_analyst" and figure["label"] == "Last 30 days"
    assert calls[0] == ("sales", ["total_revenue"], "2026-11-01..2026-11-30", None, "ana")
    assert calls[1][2] == "2026-10-02..2026-10-31"
    # Without a binding there is no number, only the reason.
    empty = await OntologyGraph(world.reads).headline(order, ADMIN)
    assert empty["value"] is None and "no metric" in empty["reason"]

    async def refused(*_args):
        raise HTTPException(403, "no grant")

    monkeypatch.setattr(semantic_views.semantic_view_service, "query", refused)
    denied = await OntologyGraph(world.reads).headline(revenue, ANALYST)
    assert denied["value"] is None and "cannot query" in denied["reason"]


async def test_a_concept_outside_your_domains_is_not_found(world):  # noqa: F811
    _customer, _order, revenue = await canvas(world)
    for call in (OntologyGraph(world.reads).headline, OntologyGraph(world.reads).data):
        with pytest.raises(HTTPException) as missing:
            await call(revenue, OUTSIDER)
        assert missing.value.status_code == 404


def result(rows, columns=("c",)):
    return SimpleNamespace(error=None, rows=rows, columns=list(columns))


async def test_data_and_the_join_check_read_as_the_caller(world, monkeypatch):  # noqa: F811
    _customer, order, _revenue = await canvas(world)
    sql = []

    async def run(statement, user, *, database=None, max_rows=50):
        sql.append((statement, user["username"], database))
        if statement.startswith("SELECT COUNT(*) FROM"):
            return result([[48210904]])
        if "UPDATE_TIME" in statement:
            return result([["2026-11-30 10:00:00"]])
        if "LEFT JOIN" in statement:
            return result([[1000, 998]])
        return result([["A-918204", 264.0]], ("order_id", "amount"))

    monkeypatch.setattr(graph_module, "_run", run)
    data = await OntologyGraph(world.reads).data(order, SALES_STEWARD)
    assert (data["table"], data["rows"], data["as_role"]) == (
        "sales.orders",
        48210904.0,
        "sales_steward",
    )
    assert data["sample"]["columns"] == ["order_id", "amount"]
    assert {"name": "total_revenue", "view": "sales"} in data["metrics"]
    assert all(user == "sam" for _statement, user, _db in sql)
    assert "ORDER BY `order_id` DESC LIMIT 3" in sql[1][0]

    [relation] = (await OntologyGraph(world.reads).graph(ADMIN))["relations"]
    check = await OntologyGraph(world.reads).check(relation["id"], SALES_STEWARD)
    assert check["match_rate"] == pytest.approx(0.998) and check["rows"] == 1000
    assert (
        "FROM `sales`.`orders` c LEFT JOIN `sales`.`customers` p "
        "ON c.`customer_id` = p.`customer_id`"
    ) in sql[-1][0]

    async def refused(*_args, **_kwargs):
        return None

    monkeypatch.setattr(graph_module, "_run", refused)
    assert (await OntologyGraph(world.reads).data(order, SALES_STEWARD))["rows"] is None
    assert (await OntologyGraph(world.reads).check(relation["id"], SALES_STEWARD))[
        "match_rate"
    ] is None
    with pytest.raises(HTTPException):
        await OntologyGraph(world.reads).check("rel_missing", SALES_STEWARD)


async def test_the_release_drawer_lists_unreleased_changes_for_stewards(world):  # noqa: F811
    customer, _order, _revenue = await canvas(world)
    shipment = await entity(world, "Shipment", "sales.shipments", ["shipment_id"])
    await world.approved(
        [
            RelationChange(
                op="create",
                source_id=customer,
                type="RELATED_TO",
                target_id=shipment,
                justification="Customers receive shipments",
                verb="receives",
            )
        ],
        reviewers=(SALES_STEWARD,),
    )
    drawer = await OntologyGraph(world.reads).draft(ADMIN)
    texts = [item["text"] for item in drawer["changes"]]
    assert "Added concept Shipment to Sales" in texts
    assert "Added relation Customer receives Shipment" in texts
    assert drawer["sequence"] == 2 and drawer["checks"]["passed"] is True
    assert drawer["can_publish"] is True
    assert (await OntologyGraph(world.reads).draft(SALES_STEWARD))["can_publish"] is False
    with pytest.raises(HTTPException):
        await OntologyGraph(world.reads).draft(OUTSIDER)
