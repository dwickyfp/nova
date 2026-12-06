"""The D1.7 gate consumes committed PG17 rows and the pinned policy engines."""

import os
from pathlib import Path
from uuid import uuid4

import pytest

from app.integrations.ranger.applied_store import ApplyRefused, apply_grants, live_catalog, readback
from app.integrations.ranger.apply import ORACLE
from app.integrations.ranger.apply_gate import check, tables_for_gate
from app.integrations.ranger.migration import NamespaceMap, translate
from app.modules.auth.user_store import LakeSpaceUserRepository
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import ADMIN, store  # noqa: F401
from tests.policy_equivalence.corpus import INT, Corpus

pytestmark = [pytest.mark.metadata_pg, pytest.mark.policy_equivalence]


async def test_gate_checks_committed_privileges(store):  # noqa: F811
    admin = store.environment.admin
    async with admin.transaction(force_rollback=True):
        await admin.execute("CREATE SCHEMA nova_engine")
        migrations = ORACLE.parents[1] / "crates/lakespace-gateway/migrations"
        await admin.execute((migrations / "0013_object_catalog.sql").read_text())
        await admin.execute((migrations / "0015_object_schemas.sql").read_text())

        table_ids = {name: str(uuid4()) for name in ("orders", "returns")}
        for name, object_id in table_ids.items():
            await admin.execute(
                "INSERT INTO nova_engine.engine_objects "
                "(object_id,database_name,schema_name,object_name,kind,table_uuid) "
                "VALUES (%s,'sales','public',%s,'table',%s)", (object_id, name, uuid4()),
            )
        await admin.execute(
            "INSERT INTO nova_engine.engine_objects "
            "(object_id,database_name,schema_name,object_name,kind) "
            "VALUES (%s,'sales','public','public','schema')", (uuid4(),),
        )
        live = await live_catalog(admin)
    corpus = Corpus("applied", "sales", {t: [("v", INT)] for t in table_ids},
                    {"analyst": ["alice"]}, {})
    for name in table_ids:
        corpus.policies.append({
            "name": name, "resources": corpus.resources(name),
            "policyItems": [{"roles": ["analyst"], "accesses": [{"type": "select"}]}],
        })
    source = corpus.snapshot()
    plan = translate(source["roles"], source["policies"])
    tables = tables_for_gate([
        {"kind": "table", "database": "sales", "name": t, "columns": [
            {"name": "v", "arrow": "Int32", "starrocks": "INT", "lakespace": "INT"}]}
        for t in table_ids
    ], live, NamespaceMap())
    with pytest.raises(ApplyRefused):
        async with store.transaction() as connection:
            await apply_grants(connection, plan, ["analyst"], {})
    assert "analyst" not in await store.roles()

    async with store.transaction() as connection:
        await apply_grants(connection, plan, ["analyst"], live)
        await LakeSpaceUserRepository(connection, ADMIN).create_user(
            "alice", roles=["analyst"], default_role="analyst",
        )
    revision = await store.revision()
    async with store.transaction() as connection:
        await apply_grants(connection, plan, ["analyst"], live)
    assert await store.revision() == revision

    async def verify(snapshot):
        async with store.transaction() as connection:
            committed = await readback(connection)
        current_plan = translate(snapshot["roles"], snapshot["policies"])
        return check(snapshot, current_plan, committed, live, tables,
                     Path(os.environ["LAKESPACE_POLICY_DECISIONS_BIN"]), ORACLE)

    # Ranger grants table access but implicitly denies column access when the
    # policy omits the column resource. Keep every such difference as evidence.
    columns_denied = await verify(source)
    assert columns_denied["status"] == "MISMATCH", columns_denied
    column_mismatches = {
        (m["object_id"], m["ranger_table_policy_id"], m["ranger_policy_id"])
        for m in columns_denied["mismatches"] if m["mismatch"].startswith("column_access:")
    }
    assert column_mismatches == {
        (object_id, i, None) for i, object_id in enumerate(table_ids.values(), start=1)
    }
    for source_policy in source["policies"]:
        source_policy["resources"]["column"] = {"values": ["*"]}
    verified = await verify(source)
    assert verified["status"] == "VERIFIED", verified
    async with store.transaction() as connection:
        for object_id in table_ids.values():
            await connection.execute("SELECT nova_meta.revoke_object_privilege(%s,'SELECT',"
                                     "'analyst',false)", (object_id,))
    report = await verify(source)
    assert report["status"] == "MISMATCH"
    assert {(m["object_id"], m["ranger_policy_id"]) for m in report["mismatches"]
            if m["mismatch"].startswith("table_access:")} == {
        (object_id, i) for i, object_id in enumerate(table_ids.values(), start=1)
    }
