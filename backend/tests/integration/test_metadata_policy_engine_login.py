"""The engine's own policy-store login (migration 0080) on PG17.

The gateway reads and changes the policy store as ``nova_meta_engine``, not
as the app's ``nova_meta_maintenance`` login. 0080 gives the engine login
exactly the functions, tables and row policies the gateway uses, takes them
from the maintenance login, and reverses to the maintenance login.
"""

from __future__ import annotations

from uuid import uuid4

import pytest

from app.core.metadata_db import MetadataPermissionDenied
from app.core.metadata_migrations import load_migrations, migrate, revert
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_ownership import store  # noqa: F401

pytestmark = pytest.mark.metadata_pg

FUNCTIONS = (
    "nova_meta.policy_store_ownership_actor()",
    "nova_meta.grant_ownership_if_unowned(uuid,text,text)",
    "nova_meta.retire_ownership(uuid[])",
    "nova_meta.transfer_ownership(uuid,text,bigint)",
    "nova_meta.policy_store_reader()",
    "nova_meta.policy_store_roles()",
    "nova_meta.policy_store_privileges()",
    "nova_meta.retire_object_privileges(uuid[])",
    "nova_meta.policy_store_impersonations()",
    "nova_meta.policy_store_user_roles()",
    "nova_meta.grant_object_privilege(uuid,text,text,text,boolean)",
    "nova_meta.revoke_object_privilege(uuid,text,text,boolean)",
    "nova_meta.grant_scope_privilege(text,text,text,text,text,text,boolean)",
    "nova_meta.revoke_scope_privilege(text,text,text,text,text,text,boolean)",
    "nova_meta.create_data_policy(text,text,text,boolean)",
    "nova_meta.drop_data_policy(text,text)",
    "nova_meta.attach_data_policy(text,text,text,text,text,text,text[])",
    "nova_meta.detach_data_policy(text,text,text,text,text,text)",
    "nova_meta.policy_store_data_policies()",
)
TABLES = ("nova_meta.nova_object_ownership", "nova_meta.nova_policy_revision")
POLICIES = ("nova_object_ownership_read", "nova_policy_revision_read",
            "nova_policy_revision_reader")


async def holder(environment, login):  # noqa: F811
    """What ``login`` holds of the policy store: functions, tables, policies."""
    cursor = await environment.admin.execute(
        "SELECT bool_and(has_function_privilege(%s, f, 'EXECUTE')) AS functions, "
        "bool_or(has_function_privilege(%s, f, 'EXECUTE')) AS any_function "
        "FROM unnest(%s::text[]) AS f", (login, login, list(FUNCTIONS)))
    functions = await cursor.fetchone()
    cursor = await environment.admin.execute(
        "SELECT bool_and(has_table_privilege(%s, t, 'SELECT')) AS tables "
        "FROM unnest(%s::text[]) AS t", (login, list(TABLES)))
    tables = await cursor.fetchone()
    # Only the policy store's row policies: maintenance keeps its others.
    cursor = await environment.admin.execute(
        "SELECT array_agg(policyname ORDER BY policyname) AS policies FROM pg_policies "
        "WHERE schemaname='nova_meta' AND %s = ANY(roles) AND policyname = ANY(%s)",
        (login, list(POLICIES)))
    policies = await cursor.fetchone()
    return {
        "functions": functions["functions"], "any_function": functions["any_function"],
        "tables": tables["tables"], "policies": tuple(policies["policies"] or ()),
    }


ALL = {"functions": True, "any_function": True, "tables": True, "policies": POLICIES}
NOTHING = {"functions": False, "any_function": False, "tables": False, "policies": ()}


async def test_the_engine_login_holds_the_store_and_maintenance_nothing(environment):  # noqa: F811
    await environment.bootstrap()
    migrator = environment.role_config("nova_meta_migrator")
    await migrate(migrator, app_version="d" * 40)
    assert await holder(environment, "nova_meta_engine") == ALL
    assert await holder(environment, "nova_meta_maintenance") == NOTHING
    for login in ("nova_meta_web", "nova_meta_query", "nova_meta_task"):
        assert not (await holder(environment, login))["policies"]
    # The policy store's audit rows on the engine login (audit_engine_trigger_insert).
    cursor = await environment.admin.execute(
        "SELECT count(*) AS n FROM pg_policies WHERE schemaname='nova_meta' "
        "AND tablename='audit_log' AND policyname='audit_engine_trigger_insert'")
    assert (await cursor.fetchone())["n"] == 1

    # Reverses to the maintenance login, in maintenance only, and reapplies.
    await environment.admin.execute(
        "UPDATE nova_meta.deployment_state SET metadata_epoch=%s,maintenance=true",
        (str(uuid4()),))
    # The migrations after 0080 come off first, newest first.
    head = len(load_migrations())
    for version in range(head, 80, -1):
        assert (await revert(migrator, version=version)).schema_version == version - 1
    assert (await revert(migrator, version=80)).schema_version == 79
    assert await holder(environment, "nova_meta_maintenance") == ALL
    assert await holder(environment, "nova_meta_engine") == NOTHING
    cursor = await environment.admin.execute(
        "SELECT count(*) AS n FROM pg_policies WHERE policyname='audit_engine_trigger_insert'")
    assert (await cursor.fetchone())["n"] == 0
    reapplied = await migrate(migrator, app_version="d" * 40)
    assert reapplied.applied_versions == tuple(range(80, head + 1))
    assert await holder(environment, "nova_meta_engine") == ALL
    assert await holder(environment, "nova_meta_maintenance") == NOTHING


async def test_the_engine_login_writes_only_its_triggers_audit_records(store):  # noqa: F811
    """The store's audit triggers record the engine login's changes, under
    their own insert policy; the login itself writes no audit record."""
    table = uuid4()
    assert await store.grant(table, "builder") == "granted"
    [event] = await store.events(table)
    assert (event["action"], event["user_name"], event["writer_role"]) == (
        "OWNERSHIP_GRANTED", "nova-object-ownership", "nova_meta_engine")
    for object_type, table_name in (("engine_object", "nova_object_ownership"),
                                    ("nova_role", "nova_roles"), ("query", None)):
        with pytest.raises(MetadataPermissionDenied):
            await store.call(
                "INSERT INTO nova_meta.audit_log (query_id,event_type,object_type,action,"
                "status,decision,metadata_table) VALUES (%s,'metadata',%s,'FORGED',"
                "'SUCCESS','ALLOW',%s)", (str(uuid4()), object_type, table_name))
    forged = await store.inspect(
        "SELECT count(*) AS n FROM nova_meta.audit_log WHERE action='FORGED'")
    assert forged[0]["n"] == 0
