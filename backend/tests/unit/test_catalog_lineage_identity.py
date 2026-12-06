from uuid import uuid4

from app.modules.catalog.lineage_identity import (
    Evidence,
    LegacyEndpoint,
    NativeEndpoint,
    verified_pairs,
)


def test_drop_then_recreate_never_links_earlier_lineage_to_same_name():
    old = LegacyEndpoint("legacy-id", "default_catalog", "sales", "orders", "table")
    original = NativeEndpoint(uuid4(), "lake", "sales", "orders", "table", 3)
    replacement = NativeEndpoint(uuid4(), "lake", "sales", "orders", "table", 1)
    evidence = [Evidence(old, original)]
    frozen = verified_pairs(evidence, {old.id: old}, {original.id: original})
    assert frozen == {old.id: original}
    assert replacement.id not in {e.id for e in frozen.values()}
    assert verified_pairs(evidence, {old.id: old}, {replacement.id: replacement}) == {}


def test_ambiguous_or_missing_correspondence_stays_unmapped():
    old = LegacyEndpoint("first", "default_catalog", "sales", "orders", "table")
    other = LegacyEndpoint("second", "archive", "sales", "orders", "table")
    target = NativeEndpoint(uuid4(), "lake", "sales", "orders", "table", 3)
    claims = [Evidence(old, target), Evidence(other, target)]
    assert not verified_pairs(claims, {e.id: e for e in (old, other)}, {target.id: target})
    assert not verified_pairs(claims[:1], {}, {target.id: target})


def test_external_upstream_carries_catalog_and_iceberg_uuid_without_engine_id():
    from app.modules.catalog.native_lineage import ExternalIceberg, node

    physical = uuid4()
    source = node(
        ExternalIceberg(kind="external_iceberg", catalog="external", table_uuid=physical),
        ("external", "public", "orders"),
        "insert",
        None,
    )
    assert source.node_kind == "external_iceberg"
    assert source.catalog_identity == "external"
    assert source.iceberg_uuid == physical
    assert source.id == f"iceberg:external:{physical}"
