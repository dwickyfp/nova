"""0087: where a semantic question came from, on the real PG17 fixture."""

from __future__ import annotations

import re

import pytest

from app.core.metadata_db import (
    MetadataIntegrityViolation,
    MetadataOperationFailed,
    MetadataPermissionDenied,
)
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_intelligence import Intelligence, iq  # noqa: F401

pytestmark = pytest.mark.metadata_pg

USAGE = {"semantic_model_id": "sv-1", "model_fingerprint": "fp", "metrics": ["net_revenue"],
         "succeeded": True, "semantic_version": 1}


async def test_each_channel_is_recorded_and_read_back_as_the_caller(iq):  # noqa: F811
    for index, (via, ident) in enumerate((("chat", "agent-1"), ("dashboard", "0f0e"),
                                          ("astro", None), ("sql", None), (None, None))):
        async with iq.transaction("agent" if via == "chat" else "web") as (repo, _):
            await repo.record_semantic_usage({**USAGE, "usage_id": f"u-{index}",
                                              "asked_via": via, "asked_via_id": ident})
    async with iq.transaction("web", read_only=True) as (repo, _):
        rows = await repo.semantic_usage_for_models(["sv-1"])
    assert sorted((r["asked_via"] or "", r["asked_via_id"] or "") for r in rows) == [
        ("", ""), ("astro", ""), ("chat", "agent-1"), ("dashboard", "0f0e"), ("sql", "")]
    # Another person, or the same person under another role, sees none of them.
    async with iq.transaction("web", name="iq-bob", read_only=True) as (repo, _):
        assert await repo.semantic_usage_for_models(["sv-1"]) == []
    async with iq.transaction("web", role="FINANCE", read_only=True) as (repo, _):
        assert await repo.semantic_usage_for_models(["sv-1"]) == []


@pytest.mark.parametrize("via,ident,refusal", [
    ("email", None, MetadataIntegrityViolation), ("astro", "agent-1", MetadataIntegrityViolation),
    ("sql", "x", MetadataIntegrityViolation),
    # One octet over the column is refused (SQLSTATE 22001), never truncated.
    ("chat", "x" * 129, MetadataOperationFailed),
])
async def test_unknown_channels_and_stray_ids_are_refused(iq, via, ident, refusal):  # noqa: F811
    with pytest.raises(refusal):
        async with iq.transaction() as (repo, _):
            await repo.record_semantic_usage({**USAGE, "usage_id": "u-bad",
                                              "asked_via": via, "asked_via_id": ident})


async def test_the_channel_still_records_only_the_caller(iq):  # noqa: F811
    with pytest.raises(MetadataIntegrityViolation):
        async with iq.transaction("agent") as (_, conn):
            await conn.execute(
                "INSERT INTO lakespace_meta.audit_semantic_query_usage (usage_id,owner_name,"
                "semantic_model_id,model_fingerprint,succeeded,active_role,"
                "security_context_version,asked_via) VALUES "
                "('u-x','iq-bob','sv-1','fp',true,'ANALYST',5,'astro')")
    with pytest.raises(MetadataPermissionDenied):
        async with iq.transaction() as (_, conn):
            await conn.execute("UPDATE lakespace_meta.audit_semantic_query_usage SET "
                               "asked_via='sql'")


async def test_the_migration_reverts_in_maintenance_and_reapplies(environment, tmp_path):  # noqa: F811
    (tmp_path / "rollback").mkdir()
    for path in sorted(MIGRATION_DIRECTORY.glob("*.sql")):
        (tmp_path / path.name).write_bytes(path.read_bytes())
    for path in (MIGRATION_DIRECTORY / "rollback").glob("*.sql"):
        (tmp_path / "rollback" / path.name).write_bytes(path.read_bytes())
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=tmp_path)
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    latest = len(load_migrations(tmp_path))
    for version in range(latest, 86, -1):
        assert (await revert(migrator, version=version, directory=tmp_path)).schema_version \
            == version - 1
    cursor = await environment.admin.execute(
        "SELECT count(*) AS n FROM information_schema.columns WHERE table_schema='lakespace_meta' "
        "AND table_name='audit_semantic_query_usage' AND column_name LIKE 'asked_via%%'")
    assert (await cursor.fetchall()) == [{"n": 0}]
    assert (await migrate(migrator, app_version="d" * 40, directory=tmp_path)).applied_versions \
        == tuple(range(87, latest + 1))


def test_the_reversal_drops_exactly_what_0074_adds():
    [migration] = [m for m in load_migrations() if m.name.startswith("0087_")]
    reversal = (MIGRATION_DIRECTORY / "rollback" / migration.name).read_text()
    for name in ("asked_via", "asked_via_id", "audit_semantic_query_usage_asked_via_id"):
        assert re.search(rf"\b{name}\b", migration.statement)
        assert re.search(rf"\b{name}\b", reversal)
