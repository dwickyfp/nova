"""CREATE OR REPLACE of a row access or masking policy on PG17 (0120).

An administrator replaces a stored policy's body in one store transaction
while its attachments stay, so no table is left unfiltered and no column
unmasked between a detach and an attach. A free name is created. A name held
by the other kind, or a replacement that reads a different number of columns
than an attachment binds, is refused and changes nothing. Only administrators
replace, on the web login and, as the signed-in user, on the engine's login.
Each replacement bumps the store revision and is audited without the body,
and the migration reverses cleanly.
"""

from __future__ import annotations

from uuid import uuid4

import pytest

from app.core.metadata_db import MetadataPermissionDenied
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_data_policies import (
    MASK,
    ROWS,
    attach,
    create,
    listed,
    outcome,
    sqlstate,
)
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

MIGRATION = 120
ROWS_SOUTH = ROWS.replace("'north'", "'south'")
ROWS_TWO = (
    'CREATE ROW ACCESS POLICY "sales"."public"."rap_orders" ON (region VARCHAR, team VARCHAR) '
    "AS CASE WHEN CURRENT_ROLE() IN (analyst) THEN region = team ELSE TRUE END"
)


def replace(name, kind, definition, arity):
    return "lakespace_meta.replace_data_policy(%s,%s,%s,%s)", (name, kind, definition, arity)


async def definitions(store, actor=ADMIN):  # noqa: F811
    return {(r["policy_name"], r["table_name"]): (r["definition"], r["bound_columns"])
            for r in await listed(store, actor)}


async def test_a_replacement_keeps_the_attachments(store):  # noqa: F811
    assert await outcome(store, *replace("sales.public.rap_orders", "row_access", ROWS, 1)) == (
        "created")
    assert await outcome(store, *attach("orders", "", "row_access", "sales.public.rap_orders",
                                        ["region"])) == "attached"
    start = await store.revision()

    assert await outcome(store, *replace("sales.public.rap_orders", "row_access", ROWS_SOUTH, 1),
                         actor=SECURITY) == "replaced"
    assert await store.revision() == start + 1
    assert await definitions(store) == {
        ("sales.public.rap_orders", None): (ROWS_SOUTH, None),
        ("sales.public.rap_orders", "orders"): (None, ["region"]),
    }
    # On the engine's login, as the signed-in administrator, too.
    assert await outcome(store, *replace("sales.public.rap_orders", "row_access", ROWS, 1),
                         workload="engine") == "replaced"
    assert await store.revision() == start + 2

    events = await store.inspect(
        "SELECT action, user_name, object_name, metadata_key FROM lakespace_meta.audit_log "
        "WHERE object_type='lakespace_data_policy' ORDER BY log_id")
    assert [(e["action"], e["user_name"], e["object_name"]) for e in events] == [
        ("CREATE_POLICY", "lakespace_admin", "sales.public.rap_orders"),
        ("ATTACH_POLICY", "lakespace_admin", "sales.public.orders"),
        ("REPLACE_POLICY", "sec", "sales.public.rap_orders"),
        ("REPLACE_POLICY", "lakespace_admin", "sales.public.rap_orders"),
    ]
    assert all("definition" not in e["metadata_key"] for e in events)


async def test_a_detached_policy_takes_a_new_signature(store):  # noqa: F811
    await outcome(store, *create("sales.public.rap_orders", "row_access", ROWS))
    assert await outcome(store, *replace("sales.public.rap_orders", "row_access", ROWS_TWO, 2)) == (
        "replaced")
    assert await outcome(store, *attach("orders", "", "row_access", "sales.public.rap_orders",
                                        ["region", "team"])) == "attached"


async def test_conflicting_replacements_change_nothing(store):  # noqa: F811
    await outcome(store, *create("sales.public.rap_orders", "row_access", ROWS))
    await outcome(store, *create("sales.public.mask_email", "masking", MASK))
    await outcome(store, *attach("orders", "", "row_access", "sales.public.rap_orders",
                                 ["region"]))
    start = await store.revision()
    before = await definitions(store)
    # A name held by the other kind.
    assert await sqlstate(store, replace("sales.public.rap_orders", "masking", MASK, 1)) == (
        "42710")
    # A replacement the attachment no longer binds, or without an arity.
    assert await sqlstate(store, replace("sales.public.rap_orders", "row_access", ROWS_TWO, 2)) == (
        "42P13")
    assert await sqlstate(store, replace("sales.public.rap_orders", "row_access", ROWS, None)) == (
        "42P13")
    assert await store.revision() == start
    assert await definitions(store) == before


async def test_only_administrators_replace_policies(store):  # noqa: F811
    await store.create("analyst")
    await outcome(store, *create("sales.public.rap_orders", "row_access", ROWS))
    start = await store.revision()
    for actor, workload in [
        (person("alice", "analyst"), "web"), (person("alice", "analyst"), "engine"),
        (READER, "engine"), (ADMIN, "query"), (ADMIN, "agent"), (ADMIN, "maintenance"),
    ]:
        for call in (replace("sales.public.rap_orders", "row_access", ROWS_SOUTH, 1),
                     replace("sales.public.other", "row_access", ROWS, 1)):
            with pytest.raises(MetadataPermissionDenied):
                await outcome(store, *call, actor=actor, workload=workload)
    assert await store.revision() == start
    assert await definitions(store) == {("sales.public.rap_orders", None): (ROWS, None)}


async def test_the_migration_reverses(environment, tmp_path):  # noqa: F811
    (tmp_path / "rollback").mkdir()
    for path in sorted(MIGRATION_DIRECTORY.glob("*.sql"))[:MIGRATION]:
        (tmp_path / path.name).write_bytes(path.read_bytes())
    for path in (MIGRATION_DIRECTORY / "rollback").glob("*.sql"):
        (tmp_path / "rollback" / path.name).write_bytes(path.read_bytes())
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=tmp_path)

    async def state():
        cursor = await environment.admin.execute(
            "SELECT to_regprocedure('lakespace_meta.replace_data_policy(text,text,text,integer)') "
            "IS NOT NULL AS present, "
            # Before 0130 the trigger keeps its earlier name.
            f"(SELECT tgtype FROM pg_trigger WHERE tgname='{EARLIER}data_policies_audit') AS "
            "events, "
            "(SELECT schema_version FROM lakespace_meta.deployment_state) AS version")
        return await cursor.fetchone()

    upgraded = await state()
    assert (upgraded["present"], upgraded["version"]) == (True, MIGRATION)
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=true",
        (str(uuid4()),))
    assert (await revert(migrator, version=MIGRATION, directory=tmp_path)).schema_version == (
        MIGRATION - 1)
    reverted = await state()
    assert (reverted["present"], reverted["version"]) == (False, MIGRATION - 1)
    # The audit trigger fires on INSERT and DELETE only again (tgtype bit 16: UPDATE).
    assert upgraded["events"] & 16 and not reverted["events"] & 16
