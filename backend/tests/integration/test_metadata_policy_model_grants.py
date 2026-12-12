"""The model grants the ML API reads from the policy store, on PG17 (0135).

policy_store_session_model_grants() returns the USAGE (or ALL) grants on one
model or on ALL or FUTURE models of a database or schema that reach the
caller's active role, directly or through the role hierarchy, with the store
revision. Grants to roles the active role does not reach (including other
roles the person holds), other privileges and other kinds are never
returned. The workloads that read models for a person may call it; the
others are refused. The app's reader and rule (``model_access``) read it as
the ML API does. The migration reverses.
"""

from __future__ import annotations

from uuid import uuid4

import pytest

from app.core.metadata_db import MetadataPermissionDenied
from app.core.metadata_migrations import migrate, revert
from app.modules.access_control import model_access
from app.modules.access_control.model_access import ModelGrants
from app.modules.access_control.policy_store import LakeSpacePolicyRepository
from app.modules.access_control.security_context import SecurityContext
from tests.integration.test_metadata_admin_roles_any_case import _directory
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import person, store  # noqa: F401

pytestmark = pytest.mark.metadata_pg

MIGRATION = 135
GRANTS = "SELECT * FROM lakespace_meta.policy_store_session_model_grants()"
CHURN, DEMAND, ETA = (str(uuid4()) for _ in range(3))


async def reached(store, actor, workload="web"):  # noqa: F811
    async with store.transaction(actor, workload) as connection:
        cursor = await connection.execute(GRANTS)
        return await cursor.fetchall()


async def _object(store, model_id, role, privilege="USAGE", kind="model"):  # noqa: F811
    row = await store.call(
        "SELECT lakespace_meta.grant_object_privilege(%s,%s,%s,%s,false) AS outcome",
        (model_id, kind, privilege, role))
    assert row["outcome"] == "granted"


async def _scope(store, scope, database, schema, role, kind="model",  # noqa: F811
                 privilege="USAGE"):
    row = await store.call(
        "SELECT lakespace_meta.grant_scope_privilege(%s,%s,%s,%s,%s,%s,false) AS outcome",
        (scope, database, schema, kind, privilege, role))
    assert row["outcome"] == "granted"


async def _graph(store):  # noqa: F811
    # analyst inherits reader, reader inherits viewer; steward is unrelated.
    for role in ("viewer", "reader", "analyst", "steward"):
        await store.create(role)
    await store.grant("viewer", "reader")
    await store.grant("reader", "analyst")
    await _object(store, CHURN, "viewer")                         # two levels down
    await _scope(store, "all", "sales", "public", "reader")       # one level down
    await _scope(store, "future", "sales", None, "analyst", privilege="ALL")
    await _object(store, DEMAND, "steward")                       # not reached
    await _object(store, ETA, "analyst", privilege="ALL")
    # Not model USAGE: left out.
    await _scope(store, "all", "sales", "public", "analyst", kind="table", privilege="SELECT")
    await _object(store, str(uuid4()), "analyst", privilege="SELECT", kind="table")


async def test_the_active_role_reads_the_model_grants_it_reaches_through_the_hierarchy(store):  # noqa: F811
    await _graph(store)
    rows = await reached(store, person("ana", "analyst"))
    found = {(r["scope"], str(r["object_id"]) if r["object_id"] else None, r["database_name"],
              r["schema_name"], r["privilege"], r["grantee_role"]) for r in rows}
    assert found == {
        ("object", CHURN, None, None, "USAGE", "viewer"),
        ("object", ETA, None, None, "ALL", "analyst"),
        ("all", None, "sales", "public", "USAGE", "reader"),
        ("future", None, "sales", None, "ALL", "analyst"),
    }
    assert {r["store_revision"] for r in rows} == {await store.revision()}
    # The active role counts in any case; a role lower in the graph reaches less.
    assert len(await reached(store, person("ana", "ANALYST"))) == 4
    assert {r["grantee_role"] for r in await reached(store, person("ana", "reader"))} == {
        "reader", "viewer"}
    assert await reached(store, person("ana", "accountadmin")) == []


async def test_other_roles_the_person_holds_do_not_count(store):  # noqa: F811
    await _graph(store)
    await store.raw(
        "INSERT INTO lakespace_meta.lakespace_users (user_name,default_role,created_by,updated_by) "
        "VALUES ('ana','analyst','t','t')")
    for role in ("analyst", "steward"):
        await store.raw(
            "INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name,granted_by) "
            "VALUES ('ana',%s,'t')", (role,))
    ids = {str(r["object_id"]) for r in await reached(store, person("ana", "analyst"))}
    assert DEMAND not in ids
    assert {str(r["object_id"]) for r in await reached(store, person("ana", "steward"))} == {
        DEMAND}


@pytest.mark.parametrize("workload", ["web", "query", "proxy", "agent", "automation"])
async def test_the_workloads_that_read_models_may_ask(store, workload):  # noqa: F811
    await _graph(store)
    rows = await reached(store, person("ana", "analyst"), workload)
    assert len(rows) == 4
    service = SecurityContext("lakespace-worker", "analyst", principal_type="SERVICE")
    assert len(await reached(store, service, workload)) == 4


@pytest.mark.parametrize("workload", ["ml", "maintenance", "scheduler"])
async def test_other_workloads_are_refused(store, workload):  # noqa: F811
    await _graph(store)
    with pytest.raises(MetadataPermissionDenied):
        await reached(store, person("ana", "analyst"), workload)


async def test_the_ml_api_rule_reads_the_store_and_a_revoke_ends_it(store):  # noqa: F811
    await _graph(store)
    bo = person("bo", "analyst")

    async def rule():
        async with store.transaction(bo) as connection:
            snapshot = await LakeSpacePolicyRepository(connection, bo).session_model_grants()
        return ModelGrants.from_snapshot(snapshot)

    def owned_by(owner, model_id, database="sales", schema="public"):
        return {"model_id": model_id, "created_by": owner, "database_name": database,
                "schema_name": schema}

    grants = await rule()
    assert model_access.may("use", bo, owned_by("ana", CHURN, "hr", None), grants)  # object
    assert model_access.may("use", bo, owned_by("ana", str(uuid4())), grants)       # ALL in schema
    assert model_access.may("use", bo, owned_by("ana", str(uuid4()), schema="ops"), grants)
    assert not model_access.may("use", bo, owned_by("ana", DEMAND, "hr", None), grants)
    assert not model_access.may("manage", bo, owned_by("ana", CHURN), grants)

    row = await store.call(
        "SELECT lakespace_meta.revoke_object_privilege(%s,'USAGE','viewer',false) AS outcome",
        (CHURN,))
    assert row["outcome"] == "revoked"
    revoked = await rule()
    assert revoked.revision > grants.revision
    assert not model_access.may("use", bo, owned_by("ana", CHURN, "hr", None), revoked)


async def test_the_migration_reverses(environment, tmp_path):  # noqa: F811
    directory = _directory(tmp_path, MIGRATION)
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=directory)
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=false",
        (str(uuid4()),))

    async def defined():
        cursor = await environment.admin.execute(
            "SELECT to_regprocedure('lakespace_meta.policy_store_session_model_grants()') "
            "IS NOT NULL AS present")
        return (await cursor.fetchone())["present"]

    assert await defined()
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    assert (await revert(migrator, version=MIGRATION, directory=directory)).schema_version == (
        MIGRATION - 1)
    assert not await defined()
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=false")
