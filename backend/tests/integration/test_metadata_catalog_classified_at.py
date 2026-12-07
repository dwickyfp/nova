"""0084: the time a column's classification last changed, on the real PG17 fixture."""

from __future__ import annotations

import re
from datetime import UTC, datetime

import psycopg
import pytest

from app.core.metadata_db import MetadataPermissionDenied
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from app.modules.catalog.repository import row_id
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_catalog import Catalogs, catalogs  # noqa: F401

pytestmark = pytest.mark.metadata_pg

def column_id() -> str:
    return row_id("lake", "sales", "orders.email", "column")


async def classified_at(catalogs, securable_id):  # noqa: F811
    rows = await catalogs.admin(
        "SELECT classified_at FROM lakespace_meta.catalog_annotations WHERE securable_id=%s",
        (securable_id,))
    return rows[0]["classified_at"] if rows else None


async def test_classification_changes_stamp_the_time_and_others_keep_it(catalogs):  # noqa: F811
    column = column_id()
    async with catalogs.transaction(active="ANALYST") as (repo, _):
        await repo.put_annotation(column, "column", {"comment": "contact"}, expected_revision=0)
    assert await classified_at(catalogs, column) is None
    async with catalogs.transaction(active="ANALYST") as (repo, _):
        await repo.put_annotation(column, "column", {"classification": "CONFIDENTIAL"},
                                  expected_revision=1)
    first = await classified_at(catalogs, column)
    assert first is not None
    # A comment edit keeps the time; a new classification moves it; clearing it counts too.
    async with catalogs.transaction(active="ANALYST") as (repo, _):
        await repo.put_annotation(column, "column", {"comment": "email"}, expected_revision=2)
    assert await classified_at(catalogs, column) == first
    async with catalogs.transaction(active="ANALYST") as (repo, _):
        await repo.put_annotation(column, "column", {"classification": "RESTRICTED"},
                                  expected_revision=3)
    second = await classified_at(catalogs, column)
    assert second is not None and second > first
    async with catalogs.transaction(active="ANALYST") as (repo, _):
        await repo.put_annotation(column, "column", {"classification": None},
                                  expected_revision=4)
    assert await classified_at(catalogs, column) > second


async def test_callers_cannot_write_the_time(catalogs):  # noqa: F811
    column = column_id()
    async with catalogs.transaction(active="ANALYST") as (repo, _):
        await repo.put_annotation(column, "column", {"classification": "INTERNAL"},
                                  expected_revision=0)
    with pytest.raises(MetadataPermissionDenied):
        async with catalogs.transaction(active="ANALYST") as (_, conn):
            await conn.execute(
                "UPDATE lakespace_meta.catalog_annotations SET classified_at='2000-01-01' "
                "WHERE securable_id=%s", (column,))


async def test_an_imported_classification_keeps_its_source_time(catalogs):  # noqa: F811
    column = column_id()
    await catalogs.admin("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    async with await psycopg.AsyncConnection.connect(
        catalogs.environment.role_config("lakespace_meta_migrator").dsn, autocommit=True,
    ) as conn, conn.transaction():
        await conn.execute("SET LOCAL ROLE lakespace_meta_owner")
        await conn.execute(
            "INSERT INTO lakespace_meta.catalog_annotations (securable_id,securable_type,"
            "classification,updated_at) VALUES (%s,'column','PUBLIC','2026-11-28 06:10+00')",
            (column,))
    await catalogs.admin("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    stamped = await classified_at(catalogs, column)
    assert stamped == datetime(2026, 11, 28, 6, 10, tzinfo=UTC)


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
    for version in range(latest, 83, -1):
        assert (await revert(migrator, version=version, directory=tmp_path)).schema_version \
            == version - 1
    cursor = await environment.admin.execute(
        "SELECT count(*) AS n FROM information_schema.columns WHERE table_schema='lakespace_meta' "
        "AND table_name='catalog_annotations' AND column_name='classified_at'")
    assert (await cursor.fetchall()) == [{"n": 0}]
    assert (await migrate(migrator, app_version="d" * 40, directory=tmp_path)).applied_versions \
        == tuple(range(84, latest + 1))


def test_the_reversal_drops_exactly_what_0071_adds():
    [migration] = [m for m in load_migrations() if m.name.startswith("0084_")]
    reversal = (MIGRATION_DIRECTORY / "rollback" / migration.name).read_text()
    for name in ("catalog_annotations_classified_at", "classified_at"):
        assert re.search(rf"\b{name}\b", migration.statement)
        assert re.search(rf"\b{name}\b", reversal)
