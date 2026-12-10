"""Row access and masking policies in the policy store (migration 0079) on PG17.

Administrators create, attach, detach and drop policies through fixed
functions, on the web login and, as the signed-in USER, on the engine's
login (``lakespace_meta_engine`` since 0080); any other role or service changes
nothing. The engine's policy reader lists the policies and their attachments with the store
revision. Every change bumps the revision and is audited without the
policy's body, and the migration reverses cleanly.
"""

from __future__ import annotations

from uuid import uuid4

import psycopg
import pytest

from app.core.metadata_db import MetadataIntegrityViolation, MetadataPermissionDenied
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import (  # noqa: F401
    ADMIN,
    READER,
    SECURITY,
    person,
    store,
)

pytestmark = pytest.mark.metadata_pg
# The prefix the policy store's objects had before migration 0130.
EARLIER = "nova_"  # rebrand-r8f: keep, rebrand-r8a: keep, rebrand-r8: keep

ROWS = (
    'CREATE ROW ACCESS POLICY "sales"."public"."rap_orders" ON (region VARCHAR) '
    "AS CASE WHEN CURRENT_ROLE() IN (analyst) THEN region = 'north' ELSE TRUE END"
)
MASK = (
    'CREATE MASKING POLICY "sales"."public"."mask_email" ON (val VARCHAR) '
    "AS CASE WHEN CURRENT_ROLE() IN (analyst) THEN NULL ELSE val END"
)


async def outcome(store, sql, params, **kw):  # noqa: F811
    return (await store.call(f"SELECT {sql} AS outcome", params, **kw))["outcome"]


def create(name, kind, definition, if_not_exists=False):
    return "lakespace_meta.create_data_policy(%s,%s,%s,%s)", (name, kind, definition, if_not_exists)


def attach(table, column, kind, name, bound):
    return ("lakespace_meta.attach_data_policy(%s,%s,%s,%s,%s,%s,%s)",
            ("sales", "public", table, column, kind, name, bound))


def detach(table, column, kind, name):
    return ("lakespace_meta.detach_data_policy(%s,%s,%s,%s,%s,%s)",
            ("sales", "public", table, column, kind, name))


def drop(name, kind):
    return "lakespace_meta.drop_data_policy(%s,%s)", (name, kind)


async def listed(store, actor=ADMIN, workload="web"):  # noqa: F811
    async with store.transaction(actor, workload) as connection:
        cursor = await connection.execute("SELECT * FROM "
                                          "lakespace_meta.policy_store_data_policies()")
        return await cursor.fetchall()


async def sqlstate(store, call, actor=ADMIN, workload="engine"):  # noqa: F811
    """The SQLSTATE a call raises, read past MetadataDatabase's categories."""
    sql, params = call
    with pytest.raises(psycopg.Error) as raised:
        async with store.environment.actor_transaction("lakespace_meta_" + workload, actor) as conn:
            await conn.execute(f"SELECT {sql}", params)
    return raised.value.sqlstate


async def test_an_administrator_records_attaches_and_drops_policies(store):  # noqa: F811
    start = await store.revision()
    assert await outcome(store, *create("sales.public.rap_orders", "row_access", ROWS)) == "created"
    assert await outcome(store, *create("sales.public.mask_email", "masking", MASK),
                         actor=SECURITY) == "created"
    assert await outcome(store, *create("sales.public.mask_email", "masking", "x", True)) == (
        "exists")
    assert await outcome(store, *attach("orders", "", "row_access", "sales.public.rap_orders",
                                        ["region"])) == "attached"
    assert await outcome(store, *attach("customers", "email", "masking",
                                        "sales.public.mask_email", ["email"])) == "attached"
    assert await store.revision() == start + 4

    rows = await listed(store)
    assert [(r["policy_name"], r["policy_kind"], r["definition"], r["table_name"],
             r["column_name"], r["bound_columns"]) for r in rows] == [
        ("sales.public.mask_email", "masking", MASK, None, None, None),
        ("sales.public.rap_orders", "row_access", ROWS, None, None, None),
        ("sales.public.mask_email", "masking", None, "customers", "email", ["email"]),
        ("sales.public.rap_orders", "row_access", None, "orders", "", ["region"]),
    ]
    assert {r["store_revision"] for r in rows} == {start + 4}
    # The engine's policy reader reads the same rows on its login.
    assert await listed(store, READER, "engine") == rows
    with pytest.raises(MetadataPermissionDenied):  # not since 0080
        await listed(store, READER, "maintenance")

    # An attached policy is not dropped; detached, it is.
    assert await sqlstate(store, drop("sales.public.mask_email", "masking")) == "2BP01"
    assert await outcome(store, *detach("customers", "email", "masking", None)) == "detached"
    assert await outcome(store, *detach("customers", "email", "masking", None)) == (
        "not_attached")
    assert await outcome(store, *drop("sales.public.mask_email", "masking")) == "dropped"
    assert await outcome(store, *drop("sales.public.mask_email", "masking")) == "not_found"
    assert await store.revision() == start + 6

    events = await store.inspect(
        "SELECT action, user_name, object_name, metadata_key FROM lakespace_meta.audit_log "
        "WHERE object_type='lakespace_data_policy' ORDER BY log_id")
    assert [(e["action"], e["user_name"], e["object_name"]) for e in events] == [
        ("CREATE_POLICY", "lakespace_admin", "sales.public.rap_orders"),
        ("CREATE_POLICY", "sec", "sales.public.mask_email"),
        ("ATTACH_POLICY", "lakespace_admin", "sales.public.orders"),
        ("ATTACH_POLICY", "lakespace_admin", "sales.public.customers"),
        ("DETACH_POLICY", "lakespace_admin", "sales.public.customers"),
        ("DROP_POLICY", "lakespace_admin", "sales.public.mask_email"),
    ]
    assert all("definition" not in e["metadata_key"] for e in events)


async def test_conflicts_and_missing_policies_are_refused(store):  # noqa: F811
    await outcome(store, *create("sales.public.rap_orders", "row_access", ROWS))
    await outcome(store, *attach("orders", "", "row_access", "sales.public.rap_orders",
                                 ["region"]))
    start = await store.revision()
    # The same name again, as either kind.
    assert await sqlstate(store, create("sales.public.rap_orders", "masking", MASK)) == "42710"
    # A second row access policy on one table.
    assert await sqlstate(store, attach("orders", "", "row_access", "sales.public.rap_orders",
                                        ["region"])) == "42710"
    # A policy that does not exist, or exists as the other kind.
    assert await sqlstate(store, attach("orders", "email", "masking", "sales.public.nothing",
                                        ["email"])) == "42704"
    assert await sqlstate(store, attach("orders", "email", "masking",
                                        "sales.public.rap_orders", ["email"])) == "42704"
    # A kind that is not a policy kind, and a policy without a body.
    with pytest.raises(MetadataIntegrityViolation):
        await outcome(store, *create("sales.public.other", "secret", MASK))
    with pytest.raises(MetadataIntegrityViolation):
        await outcome(store, *create("sales.public.other", "masking", ""))
    assert await store.revision() == start


async def test_only_administrators_change_policies(store):  # noqa: F811
    await store.create("analyst")
    await outcome(store, *create("sales.public.rap_orders", "row_access", ROWS))
    start = await store.revision()
    changes = [
        create("sales.public.mask_email", "masking", MASK),
        attach("orders", "", "row_access", "sales.public.rap_orders", ["region"]),
        detach("orders", "", "row_access", None),
        drop("sales.public.rap_orders", "row_access"),
    ]
    for actor, workload in [
        (person("alice", "analyst"), "web"), (person("alice", "analyst"), "engine"),
        (READER, "engine"), (ADMIN, "query"), (ADMIN, "agent"), (ADMIN, "maintenance"),
    ]:
        for sql, params in changes:
            with pytest.raises(MetadataPermissionDenied):
                await outcome(store, sql, params, actor=actor, workload=workload)
    # Nor does any other role read them.
    with pytest.raises(MetadataPermissionDenied):
        await listed(store, person("alice", "analyst"))
    assert await store.revision() == start
    # An administrator on the engine's login, as the signed-in user, does.
    assert await outcome(store, *changes[1], workload="engine") == "attached"


async def test_the_migration_reverses(environment, tmp_path):  # noqa: F811
    (tmp_path / "rollback").mkdir()
    for path in sorted(MIGRATION_DIRECTORY.glob("*.sql"))[:79]:
        (tmp_path / path.name).write_bytes(path.read_bytes())
    for path in (MIGRATION_DIRECTORY / "rollback").glob("*.sql"):
        (tmp_path / "rollback" / path.name).write_bytes(path.read_bytes())
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=tmp_path)

    async def present():
        cursor = await environment.admin.execute(
            # At 0079 the store keeps the names it had before 0130.
            f"SELECT to_regclass('lakespace_meta.{EARLIER}data_policies') IS NOT NULL AND "
            f"to_regclass('lakespace_meta.{EARLIER}policy_attachments') IS NOT NULL AND "
            "to_regprocedure('lakespace_meta.policy_store_data_policies()') IS NOT NULL AS "
            "present, "
            "(SELECT schema_version FROM lakespace_meta.deployment_state) AS version")
        return await cursor.fetchone()

    assert await present() == {"present": True, "version": 79}
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=true",
        (str(uuid4()),))
    assert (await revert(migrator, version=79, directory=tmp_path)).schema_version == 78
    assert await present() == {"present": False, "version": 78}
