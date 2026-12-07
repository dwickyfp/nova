"""0097: who saved each Semantic View version, their note and restore links (frame 15d)."""

from __future__ import annotations

import psycopg
import pytest

from app.core.metadata_db import MetadataIntegrityViolation, MetadataPermissionDenied
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from app.modules.access_control.security_context import SecurityContext
from app.modules.intelligence.metadata_repository import IntelligenceMetadataRepository
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_semantic_metric_references import connection, semantic_view
from tests.integration.test_metadata_viz import viz  # noqa: F401

pytestmark = pytest.mark.metadata_pg

V2 = {"version": "0.1.1", "name": "sales_analytics", "datasets": [], "metrics": [{"name": "x"}]}


async def add(viz, view_id, definition, **fields):  # noqa: F811
    async with connection(viz) as (conn, user):
        repo = IntelligenceMetadataRepository(conn, SecurityContext.from_session(user))
        latest = max(row["version"] for row in await repo.list_versions(view_id))
        return await repo.add_version(view_id, definition, "e" * 64,
                                      expected_latest=latest, **fields)


async def test_the_database_records_the_author_and_keeps_the_note(viz):  # noqa: F811
    view_id = await semantic_view(viz)
    first = await viz.inspect("SELECT created_by FROM lakespace_meta.config_semantic_view_versions "
                              "WHERE view_id=%s", (view_id,))
    assert first == [{"created_by": "owner"}]
    row = await add(viz, view_id, V2, change_note="Added x")
    assert (row["created_by"], row["change_note"], row["restored_from"]) == (
        "owner", "Added x", None,
    )
    restored = await add(viz, view_id, V2, change_note="Restored version 2", restored_from=2)
    assert restored["restored_from"] == 2


async def test_the_author_cannot_be_chosen_and_nothing_changes_later(viz):  # noqa: F811
    view_id = await semantic_view(viz)
    with pytest.raises(MetadataPermissionDenied):
        async with connection(viz) as (conn, _):
            await conn.execute(
                "INSERT INTO lakespace_meta.config_semantic_view_versions "
                "(view_id,version,definition,"
                "fingerprint,status,created_by) VALUES (%s,2,'{}','f','DRAFT','sara')", (view_id,))
    # A restore must copy an earlier version exactly.
    with pytest.raises((MetadataIntegrityViolation, psycopg.errors.CheckViolation)):
        await add(viz, view_id, {**V2, "description": "changed"}, restored_from=1)
    with pytest.raises((MetadataPermissionDenied, MetadataIntegrityViolation)):
        async with connection(viz) as (conn, _):
            await conn.execute("UPDATE lakespace_meta.config_semantic_view_versions "
                               "SET change_note='rewritten' WHERE view_id=%s", (view_id,))


def test_rollback_reverses_the_migration():
    [migration] = [m for m in load_migrations() if m.name.startswith("0097_")]
    reversal = (MIGRATION_DIRECTORY / "rollback" / migration.name).read_text()
    for name in ("created_by", "change_note", "restored_from", "semantic_version_author",
                 "config_semantic_view_versions_author"):
        assert name in migration.statement and name in reversal
