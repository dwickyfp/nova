"""Creating a semantic view from Ossie YAML through one function on PG17 (0131).

The query login, which answers a worksheet's CALL
SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML, stays SELECT-only on every table
and may execute create_semantic_view_from_import only. The function creates
the view for a bound USER whose active role holds CREATE SEMANTIC VIEW on the
schema (or ALL, directly or through the role hierarchy) or is ACCOUNTADMIN
(checked in the store for the query login; the web and agent logins rely on
the gateway's answer, as when they store a view directly),
publishes a passing check at once, keeps a failing one a draft, records the
author and the audit rows, and reverses cleanly."""

from __future__ import annotations

from uuid import uuid4

import pytest
from psycopg.types.json import Jsonb

from app.core.metadata_db import (
    MetadataIntegrityViolation,
    MetadataOperationFailed,
    MetadataPermissionDenied,
)
from app.core.metadata_migrations import revert
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import (  # noqa: F401
    ADMIN,
    person,
    store,
)

pytestmark = pytest.mark.metadata_pg

CREATE = (
    "SELECT lakespace_meta.create_semantic_view_from_import(%s,%s,%s,%s,%s,%s,%s) AS status"
)
DEFINITION = {"name": "revenue", "version": "0.1.1", "datasets": []}
PASSING = {"valid": True, "errors": [], "warnings": [], "regression": None,
           "fingerprint": "f" * 64, "baseline_version": None}


async def create(fixture, actor, schema="sales.public", name="revenue", *, valid=True,
                 workload="query", view_id=None):
    database, schema_name = schema.split(".")
    report = {**PASSING, "valid": valid, "errors": [] if valid else ["broken"]}
    row = await fixture.call(
        CREATE,
        (database, schema_name, name, view_id or str(uuid4()), Jsonb(DEFINITION),
         "f" * 64, Jsonb(report)),
        actor=actor, workload=workload,
    )
    return row["status"]


async def grant_schema(fixture, database, schema, privilege, role):
    await fixture.call(
        "SELECT lakespace_meta.grant_scope_privilege(%s,%s,%s,%s,%s,%s,%s)",
        ("schema", database, schema, None, privilege, role, False),
    )


async def view(fixture, name):
    rows = await fixture.inspect(
        "SELECT v.id, v.catalog_name, v.database_name, v.schema_name, v.owner_name, v.status, "
        "v.active_version, s.status AS version_status, s.created_by, s.validation "
        "FROM lakespace_meta.config_semantic_views v "
        "JOIN lakespace_meta.config_semantic_view_versions s ON s.view_id=v.id "
        "WHERE v.name=%s", (name,))
    return rows[0] if rows else None


async def test_the_query_login_stays_select_only(store):  # noqa: F811
    writable = await store.inspect(
        "SELECT c.relname, p.privilege FROM pg_class c "
        "JOIN pg_namespace n ON n.oid=c.relnamespace, "
        "unnest(ARRAY['INSERT','UPDATE','TRUNCATE','REFERENCES','TRIGGER']) p(privilege) "
        "WHERE n.nspname='lakespace_meta' AND c.relkind IN ('r','p','v') "
        "AND has_table_privilege('lakespace_meta_query', c.oid, p.privilege)")
    assert writable == []
    # Of the functions that run as the owner, the query login gains this one.
    executable = {row["proname"] for row in await store.inspect(
        "SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace "
        "WHERE n.nspname='lakespace_meta' AND p.prosecdef "
        "AND has_function_privilege('lakespace_meta_query', p.oid, 'EXECUTE')")}
    assert "create_semantic_view_from_import" in executable
    # A direct write is still refused.
    with pytest.raises(MetadataPermissionDenied):
        await store.call(
            "INSERT INTO lakespace_meta.config_semantic_views (catalog_name,database_name,"
            "schema_name,name,id,owner_name,visibility,status) VALUES "
            "('default_catalog','sales','public','x',%s,'ana','PUBLIC','DRAFT')",
            (str(uuid4()),), actor=person("ana", "ANALYST"), workload="query")


async def test_a_role_with_the_privilege_creates_and_publishes(store):  # noqa: F811
    assert await store.create("analyst") == "created"
    ana = person("ana", "ANALYST")
    with pytest.raises(MetadataPermissionDenied):
        await create(store, ana)
    assert await view(store, "revenue") is None

    await grant_schema(store, "sales", "public", "CREATE SEMANTIC VIEW", "analyst")
    assert await create(store, ana) == "ACTIVE"
    created = await view(store, "revenue")
    assert {k: created[k] for k in ("catalog_name", "database_name", "schema_name", "owner_name",
                                    "status", "active_version", "version_status", "created_by")} \
        == {"catalog_name": "default_catalog", "database_name": "sales", "schema_name": "public",
            "owner_name": "ana", "status": "ACTIVE", "active_version": 1,
            "version_status": "ACTIVE", "created_by": "ana"}
    assert created["validation"]["valid"] is True
    events = await store.inspect(
        "SELECT object_type, action FROM lakespace_meta.audit_log "
        "WHERE object_name IN (%s, %s) ORDER BY log_id",
        (created["id"], created["id"] + ":1"))
    assert ("config_semantic_views", "CREATE") in {(e["object_type"], e["action"]) for e in events}
    assert ("config_semantic_view_versions", "CREATE") in {
        (e["object_type"], e["action"]) for e in events}

    # The same name again is refused; another schema needs its own grant.
    with pytest.raises(MetadataIntegrityViolation):
        await create(store, ana)
    with pytest.raises(MetadataPermissionDenied):
        await create(store, ana, schema="sales.private", name="other")
    # The web login relies on the gateway's answer, which accepts a schema's
    # owner the store cannot see; it creates without a store grant.
    assert await create(store, ana, schema="sales.private", name="owned",
                        workload="web") == "ACTIVE"


async def test_a_failing_check_stays_a_draft(store):  # noqa: F811
    assert await store.create("analyst") == "created"
    await grant_schema(store, "sales", "public", "ALL", "analyst")
    assert await create(store, person("ana", "ANALYST"), name="draft", valid=False) == "DRAFT"
    created = await view(store, "draft")
    assert (created["status"], created["active_version"], created["version_status"]) == (
        "DRAFT", None, "DRAFT")


async def test_the_privilege_is_held_through_the_hierarchy(store):  # noqa: F811
    for role in ("modeler", "junior"):
        assert await store.create(role) == "created"
    assert await store.grant("modeler", "junior") == "granted"
    await grant_schema(store, "sales", "public", "CREATE SEMANTIC VIEW", "modeler")
    assert await create(store, person("jo", "JUNIOR"), name="inherited") == "ACTIVE"
    # ACCOUNTADMIN needs no grant.
    assert await create(store, ADMIN, schema="ops.public", name="admin_view") == "ACTIVE"


async def test_bad_input_and_unbound_callers_are_refused(store):  # noqa: F811
    assert await store.create("analyst") == "created"
    await grant_schema(store, "sales", "public", "CREATE SEMANTIC VIEW", "analyst")
    ana = person("ana", "ANALYST")
    for schema, name in (("sales.public", "bad name"), ("sales.public", "x;drop"),
                         ("Sales.public", "ok")):
        with pytest.raises(MetadataOperationFailed):
            await create(store, ana, schema=schema, name=name)
    with pytest.raises(MetadataOperationFailed):
        await create(store, ana, name="bad_id", view_id="not-a-uuid")
    # A login outside the three, or a service actor, cannot call it.
    with pytest.raises(MetadataPermissionDenied):
        await create(store, ana, name="from_task", workload="task")


async def test_the_migration_reverses(store):  # noqa: F811
    assert await create(store, ADMIN, name="kept") == "ACTIVE"
    await store.environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET maintenance=true")
    result = await revert(store.environment.role_config("lakespace_meta_migrator"), version=131)
    assert result.schema_version == 130
    assert await store.inspect(
        "SELECT to_regprocedure('lakespace_meta.create_semantic_view_from_import("
        "text,text,text,text,jsonb,text,jsonb)') AS fn, "
        "(SELECT count(*) FROM pg_policies WHERE policyname LIKE '%%import_call') AS policies, "
        "(SELECT count(*) FROM lakespace_meta.config_semantic_views WHERE name='kept') AS kept, "
        "position('lakespace_meta_query' IN pg_get_functiondef("
        "'lakespace_meta.audit_intelligence_change'::regproc)) AS audit_query"
    ) == [{"fn": None, "policies": 0, "kept": 1, "audit_query": 0}]
