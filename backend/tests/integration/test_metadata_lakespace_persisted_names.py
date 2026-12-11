"""The names the metadata store keeps take the lakespace prefix on PG17 (0131, rebrand R8f2).

An upgrade moves the session settings, service actors and stored values in
function bodies, row policies, defaults and live rows; history keeps what it
recorded; no revision is bumped and every table keeps its forced row security
and triggers. The reversal gives the earlier names back, and the revision
reapplies.
"""

from __future__ import annotations

import pytest

from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg

MIGRATION = 131
# The prefix the names had before migration 0131.
EARLIER = "nova"  # rebrand-r8: keep (values written before 0131)


def _directory(tmp_path, count):
    """The first ``count`` migrations and every reviewed reversal."""
    (tmp_path / "rollback").mkdir(exist_ok=True)
    for path in sorted(MIGRATION_DIRECTORY.glob("*.sql"))[:count]:
        (tmp_path / path.name).write_bytes(path.read_bytes())
    for path in (MIGRATION_DIRECTORY / "rollback").glob("*.sql"):
        (tmp_path / "rollback" / path.name).write_bytes(path.read_bytes())
    return tmp_path


async def test_an_upgrade_renames_the_persisted_names_and_reverts(environment, tmp_path):  # noqa: F811
    directory = _directory(tmp_path, MIGRATION - 1)
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    assert (await migrate(migrator, app_version="e" * 40, directory=directory)).schema_version == (
        MIGRATION - 1)

    async def rows(sql, params=()):
        cursor = await environment.admin.execute(sql, params)
        return await cursor.fetchall()

    async def guards():
        return await rows(
            "SELECT c.relname, c.relforcerowsecurity, "
            "array_agg(t.tgname || ':' || t.tgenabled::text ORDER BY t.tgname) AS triggers "
            "FROM pg_class c LEFT JOIN pg_trigger t ON t.tgrelid=c.oid AND NOT t.tgisinternal "
            "WHERE c.relnamespace='lakespace_meta'::regnamespace AND c.relkind IN ('r','p') "
            "GROUP BY c.relname, c.relforcerowsecurity ORDER BY c.relname")

    async def named(prefix):
        """Function bodies and row policies that name a session setting under ``prefix``,
        and function bodies that register a managed stage under it."""
        return await rows(
            "SELECT (SELECT count(*) FROM pg_proc "
            "WHERE pronamespace='lakespace_meta'::regnamespace "
            "AND prosrc LIKE %(setting)s) AS functions, "
            "(SELECT count(*) FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid "
            "WHERE c.relnamespace='lakespace_meta'::regnamespace AND coalesce("
            "pg_get_expr(p.polqual,p.polrelid),'')||coalesce(pg_get_expr(p.polwithcheck,p.polrelid),'')"
            " LIKE %(setting)s) AS policies, "
            "(SELECT count(*) FROM pg_proc WHERE pronamespace='lakespace_meta'::regnamespace "
            "AND prosrc LIKE %(stage)s) AS stages",
            {"setting": f"%'{prefix}.principal'%", "stage": f"%'{prefix}/stages/'%"})

    async def state():
        return {
            "preference": await rows(
                "SELECT pref_key, revision FROM lakespace_meta.config_user_preferences "
                "WHERE user_name='alice'"),
            "connection": await rows(
                "SELECT secret_ref, metadata_revision FROM lakespace_meta.catalog_connections "
                "WHERE name='pg_sales'"),
            "catalog": await rows(
                "SELECT source FROM lakespace_meta.catalog_catalogs WHERE name='pg_sales'"),
            "skills": await rows(
                "SELECT skill_id, owner_name, body FROM lakespace_meta.config_agent_skills "
                "WHERE skill_id IN ('builtin','mine') ORDER BY skill_id"),
            "audit": await rows(
                f"SELECT user_name, {execution} AS execution FROM lakespace_meta.audit_log "
                "WHERE event_type='R8F2_TEST'"),
        }

    # Rows the earlier release wrote, without its runtime guards.
    await environment.admin.execute("SET session_replication_role = replica")
    try:
        await environment.admin.execute(
            "INSERT INTO lakespace_meta.config_user_preferences "
            "(user_name,pref_key,pref_value,revision) VALUES ('alice',%s,'true',7)",
            (f"{EARLIER}.must_change_password",))
        await environment.admin.execute(
            "INSERT INTO lakespace_meta.catalog_connections "
            "(name,connector_type,host,port,database_name,secret_ref,owner,metadata_revision,"
            "provenance) VALUES ('pg_sales','POSTGRES','pg.internal',5432,'sales',%s,'alice',3,"
            "'runtime')", (f"{EARLIER}://pg_sales",))
        await environment.admin.execute(
            "INSERT INTO lakespace_meta.catalog_catalogs "
            "(name,kind,catalog_type,managed,source,created_by,provenance) "
            "VALUES ('pg_sales','foreign','postgres',true,%s,'alice','runtime')", (EARLIER,))
        await environment.admin.execute(
            "INSERT INTO lakespace_meta.config_agent_skills "
            "(skill_id,owner_name,name,body,provenance) VALUES "
            "('builtin',%s,'builtin',%s,'runtime'),('mine','alice','mine','plain body','runtime')",
            (f"__{EARLIER}__", f"{EARLIER}-skill-body:v1:r1:2"))
        await environment.admin.execute(
            f"INSERT INTO lakespace_meta.audit_log (event_type,user_name,{EARLIER}_execution_id) "
            "VALUES ('R8F2_TEST',%s,'exec-1')", (f"{EARLIER}-worker",))
    finally:
        await environment.admin.execute("SET session_replication_role = DEFAULT")

    execution = f"{EARLIER}_execution_id"
    before, guarded = await state(), await guards()
    earlier = (await named(EARLIER))[0]
    assert earlier["functions"] > 0 and earlier["stages"] > 0

    (directory / f"{MIGRATION:04d}_lakespace_persisted_names.sql").write_bytes(
        (MIGRATION_DIRECTORY / f"{MIGRATION:04d}_lakespace_persisted_names.sql").read_bytes())
    upgraded = await migrate(migrator, app_version="e" * 40, directory=directory)
    assert upgraded.applied_versions == (MIGRATION,)

    execution = "lakespace_execution_id"
    assert await state() == {
        "preference": [{"pref_key": "lakespace.must_change_password", "revision": 7}],
        "connection": [{"secret_ref": "lakespace://pg_sales", "metadata_revision": 3}],
        "catalog": [{"source": "lakespace"}],
        "skills": [
            {"skill_id": "builtin", "owner_name": "__lakespace__",
             "body": "lakespace-skill-body:v1:r1:2"},
            {"skill_id": "mine", "owner_name": "alice", "body": "plain body"},
        ],
        # History keeps the principal it recorded.
        "audit": [{"user_name": f"{EARLIER}-worker", "execution": "exec-1"}],
    }
    assert await named(EARLIER) == [{"functions": 0, "policies": 0, "stages": 0}]
    renamed = (await named("lakespace"))[0]
    assert renamed["functions"] > 0 and renamed["policies"] > 0 and renamed["stages"] > 0
    assert await guards() == guarded

    reverted = await revert(migrator, version=MIGRATION, directory=directory)
    assert reverted.schema_version == MIGRATION - 1
    execution = f"{EARLIER}_execution_id"
    assert await state() == before
    assert await named("lakespace") == [{"functions": 0, "policies": 0, "stages": 0}]
    assert await guards() == guarded

    reapplied = await migrate(migrator, app_version="e" * 40, directory=directory)
    assert reapplied.applied_versions == (MIGRATION,)
    assert await named(EARLIER) == [{"functions": 0, "policies": 0, "stages": 0}]
