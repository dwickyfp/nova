"""Contract version 2 (frames 16-16f) adds optional fields without moving any
existing hash: a record written before them keeps its payload, fingerprint,
release manifest, proposal digest and OSI export byte for byte."""

from __future__ import annotations

import json
from datetime import UTC, datetime

import pytest
from pydantic import ValidationError

from app.modules.intelligence.contracts import fingerprint
from app.modules.ontology.contracts import (
    Actor,
    Concept,
    ConceptKind,
    Domain,
    Relation,
    RelationChange,
    RelationType,
    ReleaseMember,
    TableRef,
    manifest_hash,
)
from app.modules.ontology.osi import EXTENSION, export_release, read_documents
from tests.unit._ontology import ADMIN
from tests.unit.test_ontology_osi import published, world  # noqa: F401

AT = datetime(2026, 11, 18, 9, 0, tzinfo=UTC)
ACTOR = Actor(principal="sara", active_role="SALES_STEWARD", security_context_version=1)

# The exact content (fingerprinted fields) of each kind as version 1 wrote it.
V1_DOMAIN = {
    "id": "dom_sales",
    "name": "Sales",
    "parent_id": None,
    "description": "",
    "steward_roles": ["SALES_STEWARD"],
    "visibility_roles": [],
    "status": "ACTIVE",
}
V1_CONCEPT = {
    "id": "con_order",
    "domain_id": "dom_sales",
    "kind": "BUSINESS_ENTITY",
    "slug": "Order",
    "label": "Order",
    "definition": "A confirmed purchase.",
    "aliases": ["sale"],
    "unit": None,
    "grain": "One row per order",
    "time_semantics": None,
    "exclusions": [],
    "classification": "INTERNAL",
    "status": "APPROVED",
    "proposal_id": "prop_1",
}
V1_RELATION = {
    "id": "rel_1",
    "source_id": "con_customer",
    "type": "RELATED_TO",
    "target_id": "con_order",
    "justification": "Customers place orders.",
    "status": "ACTIVE",
    "proposal_id": "prop_1",
}
V1_CHANGE = {
    "target": "relation",
    "op": "create",
    "source_id": "con_customer",
    "type": "RELATED_TO",
    "target_id": "con_order",
    "justification": "Customers place orders.",
}


def stamped(content):
    return {**content, "revision": 1, "actor": ACTOR, "created_at": AT, "updated_at": AT}


def test_records_without_the_new_fields_hash_exactly_as_version_1():
    domain = Domain(**stamped(V1_DOMAIN))
    concept = Concept(**stamped(V1_CONCEPT))
    relation = Relation(**stamped(V1_RELATION))
    for record, content in ((domain, V1_DOMAIN), (concept, V1_CONCEPT), (relation, V1_RELATION)):
        assert record.content_fingerprint() == fingerprint(content)
        dumped = record.model_dump(mode="json")
        assert set(dumped) == set(content) | {"revision", "actor", "created_at", "updated_at"}
    members = [
        ReleaseMember(kind=kind, id=record.id, revision=1, fingerprint=fingerprint(content))
        for kind, record, content in (
            ("domain", domain, V1_DOMAIN),
            ("concept", concept, V1_CONCEPT),
            ("relation", relation, V1_RELATION),
        )
    ]
    rehashed = [
        member.model_copy(update={"fingerprint": record.content_fingerprint()})
        for member, record in zip(members, (domain, concept, relation), strict=True)
    ]
    assert manifest_hash(rehashed) == manifest_hash(members)
    # A proposal digest is the hash of its changes as dumped.
    change = RelationChange.model_validate(V1_CHANGE)
    assert fingerprint([change.model_dump(mode="json")]) == fingerprint([V1_CHANGE])


def test_set_fields_are_part_of_the_content_and_the_payload_round_trips():
    relation = Relation(**stamped(V1_RELATION), verb="places", cardinality="1-n")
    assert relation.content_fingerprint() != fingerprint(V1_RELATION)
    assert relation.content_fingerprint() == fingerprint(
        {**V1_RELATION, "verb": "places", "cardinality": "1-n"}
    )
    payload = json.loads(json.dumps(relation.model_dump(mode="json")))
    assert Relation.model_validate(payload) == relation
    concept = Concept(
        **stamped(V1_CONCEPT),
        headline_label="Orders · 30 days",
        stands_for=TableRef(table="sales_db.orders", keys=["order_id"]),
    )
    again = Concept.model_validate(json.loads(json.dumps(concept.model_dump(mode="json"))))
    assert again.stands_for == concept.stands_for and again.kind is ConceptKind.BUSINESS_ENTITY
    summary = Concept(**stamped(V1_CONCEPT), summary="A paid purchase.")
    with_summary = {**V1_CONCEPT, "summary": "A paid purchase."}
    assert summary.content_fingerprint() == fingerprint(with_summary)


@pytest.mark.parametrize(
    "change",
    [
        {"verb": "Places"},
        {"verb": "x"},
        {"verb": "places;"},
        {"cardinality": "many"},
        {"join": {"table": "order_items", "keys": ["order_id"]}},
        {"join": {"table": "sales_db.order_items", "keys": ["id", "ID"]}},
    ],
)
def test_relation_wording_is_checked(change):
    with pytest.raises(ValidationError):
        RelationChange.model_validate({**V1_CHANGE, "type": RelationType.HAS_PART, **change})


async def test_the_osi_export_of_a_version_1_release_is_unchanged(world):  # noqa: F811
    await published(world)
    exported = await export_release(ADMIN, service=world.reads)
    bundles = [item["document"]["ai_context"][EXTENSION] for item in exported["documents"]]
    text = json.dumps([bundle["records"] for bundle in bundles])
    later = ("verb", "cardinality", "join", "stands_for", "headline_label", "icon")
    later += ("summary", "tone")
    for name in later:
        assert f'"{name}"' not in text
    documents = [json.dumps(item["document"]) for item in exported["documents"]]
    read = read_documents(documents)
    release = await world.releases.alias()
    current = await world.releases.get(release.release_id)
    assert read["lossless"] is True and read["manifest_hash"] == current.manifest_hash
