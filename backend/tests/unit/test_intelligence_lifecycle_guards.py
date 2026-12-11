"""Guards that keep draft data and unauthorized projections out of read paths."""

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.modules.intelligence.feature_store import FeatureViewDefinition
from app.modules.intelligence.search import SearchIndexCreate, SearchQuery, search_service
from app.modules.intelligence.semantic_views import SemanticViewQuery, semantic_view_service


@pytest.mark.parametrize(
    "columns",
    [["id"], ["content", "CONTENT"], ["unsafe-name"]],
)
def test_search_rejects_ambiguous_or_unsafe_source_columns(columns):
    with pytest.raises(ValidationError):
        SearchIndexCreate(
            name="catalog",
            source_relation="LAKESPACE_SYSTEM.docs",
            key_columns=["id"],
            content_columns=columns,
        )


def test_feature_view_rejects_duplicate_columns():
    with pytest.raises(ValidationError):
        FeatureViewDefinition(
            name="orders",
            entity_id="entity-1",
            source_relation="LAKESPACE_SYSTEM.orders",
            event_timestamp="at",
            feature_columns=["amount", "AMOUNT"],
        )


async def test_search_denies_projection_when_source_access_is_revoked(monkeypatch):
    from app.modules.intelligence.search import _INDEX_FIELDS

    row = dict.fromkeys(_INDEX_FIELDS)
    row.update(
        status="ACTIVE",
        source_relation="LAKESPACE_SYSTEM.secret",
        key_columns=[],
        content_columns=[],
        filter_columns=[],
    )

    async def snapshot(_name, actor):
        assert actor.principal == "u"
        return row, []

    async def denied(_definition, _user):
        return False

    monkeypatch.setattr(search_service, "_snapshot", snapshot)
    monkeypatch.setattr(search_service, "_source_access", denied)
    with pytest.raises(HTTPException) as exc:
        await search_service.query(
            "secret",
            SearchQuery(query="document"),
            {"username": "u", "active_role": "analyst", "assigned_roles": ["analyst"]},
        )
    assert exc.value.status_code == 404


async def test_semantic_view_rejects_explicit_draft_query(monkeypatch):
    async def visible(_id, _user):
        return {"active_version": 1}

    async def version(_id, _version, user):
        return {"status": "DRAFT", "definition": {}}

    monkeypatch.setattr(semantic_view_service, "_visible", visible)
    monkeypatch.setattr(semantic_view_service, "_version", version)
    with pytest.raises(HTTPException) as exc:
        await semantic_view_service.query(
            "view", SemanticViewQuery(metrics=["revenue"], version=2), {"username": "u"}
        )
    assert exc.value.status_code == 404


def test_search_list_shows_the_served_version_chunks_and_a_build_in_progress():
    from app.modules.intelligence.search import _list_summary

    definition = {"name": "support_docs", "active_version": 2}
    versions = [
        {
            "version": 1,
            "build_status": "DEPRECATED",
            "indexed_rows": 9,
            "completed_at": "2026-12-01 06:00:00",
        },
        {
            "version": 2,
            "build_status": "ACTIVE",
            "indexed_rows": 18204,
            "completed_at": "2026-12-05 10:55:00",
        },
    ]
    summary = _list_summary(definition, versions)
    assert summary["indexed_rows"] == 18204
    assert summary["refreshed_at"] == "2026-12-05 10:55:00"
    assert summary["building"] is False

    building = _list_summary(
        {"name": "contracts", "active_version": None},
        [{"version": 1, "build_status": "BUILDING", "indexed_rows": 0, "completed_at": None}],
    )
    assert building["indexed_rows"] is None and building["refreshed_at"] is None
    assert building["building"] is True
