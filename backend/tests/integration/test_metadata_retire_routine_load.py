"""Routine load and Kafka connection roles are retired on PG17 (0127).

The migration drops the routine load job table and its functions, and deletes
the Kafka rows of catalog_connection_roles while keeping every other row and
the Kafka connection rows themselves. The reversal brings the job table back
empty, with its row-level security, grants and triggers.
"""

from __future__ import annotations

import pytest

from app.core.metadata_migrations import migrate, revert
from tests.integration.test_metadata_admin_roles_any_case import _directory
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg

MIGRATION = 127


async def _seed(admin):
    # Written as they were before 0127, past the runtime guards.
    await admin.execute("SET session_replication_role=replica")
    for name, kind in (("events_kafka", "kafka"), ("shop_pg", "postgres")):
        await admin.execute(
            "INSERT INTO lakespace_meta.catalog_connections (name,connector_type,host,secret_ref) "
            "VALUES (%s,%s,'source.example:1',%s)", (name, kind, f"lakespace://{name}"))
        await admin.execute(
            "INSERT INTO lakespace_meta.catalog_connection_roles "
            "(connection_name,role_name,granted_by) "
            "VALUES (%s,'MARKETING','admin')", (name,))
    await admin.execute("SET session_replication_role=origin")


async def _one(admin, sql, params=()):
    cursor = await admin.execute(sql, params)
    return await cursor.fetchone()


async def _rows(admin, sql):
    cursor = await admin.execute(sql)
    return await cursor.fetchall()


async def test_routine_load_is_retired_and_the_migration_reverses(environment, tmp_path):  # noqa: F811
    (tmp_path / "before").mkdir()
    (tmp_path / "after").mkdir()
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40,
                  directory=_directory(tmp_path / "before", MIGRATION - 1))
    await _seed(environment.admin)

    directory = _directory(tmp_path / "after", MIGRATION)
    await migrate(migrator, app_version="d" * 40, directory=directory)
    table = await _one(environment.admin,
                       "SELECT to_regclass('lakespace_meta.routine_load_jobs') AS t")
    assert table["t"] is None
    functions = await _rows(
        environment.admin,
        "SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace "
        "WHERE n.nspname='lakespace_meta' AND proname IN "
        "('routine_load_visible','routine_load_reconciler')")
    assert functions == []
    roles = await _rows(environment.admin,
                        "SELECT connection_name FROM lakespace_meta.catalog_connection_roles "
                        "ORDER BY connection_name")
    assert [r["connection_name"] for r in roles] == ["shop_pg"]
    connections = await _rows(environment.admin,
                              "SELECT name FROM lakespace_meta.catalog_connections ORDER BY name")
    assert [c["name"] for c in connections] == ["events_kafka", "shop_pg"]

    assert (await revert(migrator, version=MIGRATION, directory=directory)).schema_version == (
        MIGRATION - 1)
    restored = await _one(
        environment.admin,
        "SELECT c.relrowsecurity, c.relforcerowsecurity, "
        "(SELECT count(*) FROM lakespace_meta.routine_load_jobs) AS n, "
        "(SELECT count(*) FROM pg_policy WHERE polrelid=c.oid) AS policies, "
        "(SELECT count(*) FROM pg_trigger WHERE tgrelid=c.oid AND NOT tgisinternal) AS triggers, "
        "has_table_privilege('lakespace_meta_web', c.oid, 'SELECT') AS web_reads "
        "FROM pg_class c WHERE c.oid='lakespace_meta.routine_load_jobs'::regclass")
    assert (restored["relrowsecurity"], restored["relforcerowsecurity"], restored["n"],
            restored["policies"], restored["triggers"], restored["web_reads"]) == (
        True, True, 0, 6, 2, True)
