"""0095: how often each Semantic View is queried, on the real PG17 fixture.

The Semantic Views list (frame 14) shows everyone's queries of a view over
seven days. Usage rows stay personal; the function returns a count per view
the caller may see and nothing else.
"""

from __future__ import annotations

import pytest

from app.core.metadata_db import MetadataPermissionDenied
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_intelligence import Intelligence, create_view, iq  # noqa: F401

pytestmark = pytest.mark.metadata_pg


async def _query(iq, view_id, index, *, name="iq-alice", role="ANALYST"):  # noqa: F811
    async with iq.transaction(name=name, role=role) as (repo, _):
        await repo.record_semantic_usage({
            "usage_id": f"u-{view_id[:8]}-{name}-{index}", "semantic_model_id": view_id,
            "model_fingerprint": "fp", "metrics": ["net_revenue"], "succeeded": True,
            "semantic_version": 1,
        })


async def test_everyones_queries_are_counted_per_visible_view(iq):  # noqa: F811
    sales = (await create_view(iq, "sales"))["id"]
    private = (await create_view(iq, "private_view", visibility="PRIVATE"))["id"]
    quiet = (await create_view(iq, "quiet"))["id"]
    for index in range(3):
        await _query(iq, sales, index)
    await _query(iq, sales, 0, name="iq-bob", role="FINANCE")
    await _query(iq, private, 0)

    # Bob sees Alice's queries in the count, never her rows.
    async with iq.transaction(name="iq-bob", role="FINANCE", read_only=True) as (repo, _):
        counts = await repo.view_query_counts([sales, private, quiet, "missing"])
        assert counts == {sales: 4, quiet: 0}
        assert await repo.semantic_usage_for_models([sales]) != []
        assert len(await repo.semantic_usage_for_models([sales])) == 1
    # The owner counts her private view too.
    async with iq.transaction(read_only=True) as (repo, _):
        assert await repo.view_query_counts([sales, private]) == {sales: 4, private: 1}

    # Queries older than seven days are not counted.
    await iq.admin(
        "ALTER TABLE lakespace_meta.audit_semantic_query_usage DISABLE TRIGGER USER")
    await iq.admin(
        "UPDATE lakespace_meta.audit_semantic_query_usage SET created_at=now()-interval '8 days' "
        "WHERE owner_name='iq-bob'")
    await iq.admin(
        "ALTER TABLE lakespace_meta.audit_semantic_query_usage ENABLE TRIGGER USER")
    async with iq.transaction(read_only=True) as (repo, _):
        assert await repo.view_query_counts([sales]) == {sales: 3}


async def test_the_setting_opens_nothing_and_only_the_web_process_counts(iq):  # noqa: F811
    sales = (await create_view(iq, "sales"))["id"]
    await _query(iq, sales, 0)
    async with iq.transaction(name="iq-bob", read_only=True) as (_, conn):
        await conn.execute("SELECT set_config('nova.semantic_query_count','on',true)")
        cursor = await conn.execute(
            "SELECT count(*) AS n FROM lakespace_meta.audit_semantic_query_usage")
        assert (await cursor.fetchall()) == [{"n": 0}]
    with pytest.raises(MetadataPermissionDenied):
        async with iq.transaction("agent", read_only=True) as (repo, _):
            await repo.view_query_counts([sales])


def test_rollback_reverses_the_migration():
    [migration] = [m for m in load_migrations() if m.name.startswith("0095_")]
    reversal = (MIGRATION_DIRECTORY / "rollback" / migration.name).read_text()
    for name in ("semantic_view_query_counts", "semantic_view_counted",
                 "audit_semantic_query_usage_view_counts", "config_semantic_views_query_counts"):
        assert name in migration.statement and name in reversal
