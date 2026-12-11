"""Object ownership in the LakeSpace policy store on PG17 (0066): the ownership
service grants an owner only to an object without one, transfers are a
compare-and-swap that only an administrator or the owner may make, retired
objects lose their owner, every change bumps the store revision and is
audited, only the ownership service actor on the engine login (0080) can act,
and the migration reverses cleanly."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from uuid import uuid4

import pytest
import pytest_asyncio

from app.core.metadata_db import (
    MetadataConflict,
    MetadataDatabase,
    MetadataIntegrityViolation,
    MetadataOperationFailed,
    MetadataPermissionDenied,
    MetadataSchemaMismatch,
)
from app.core.metadata_migrations import migrate, revert
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from app.modules.access_control.security_context import SecurityContext
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg
# The prefix the policy store's objects had before migration 0130.
EARLIER = "nova_"  # rebrand-r8f: keep, rebrand-r8a: keep, rebrand-r8: keep

VERSION = len(load_migrations())
OWNERSHIP = SecurityContext(
    "lakespace-object-ownership", "LAKESPACE_WORKER", principal_type="SERVICE"
)
# The ownership service's name before migration 0132 renamed it.
EARLIER_OWNERSHIP = SecurityContext(
    "nova-object-ownership",  # rebrand-r8f2: keep, rebrand-r8: keep
    "NOVA_WORKER",  # rebrand-r8f2: keep, rebrand-r8: keep
    principal_type="SERVICE",
)
ADMIN = SecurityContext("lakespace_admin", "ACCOUNTADMIN", session_id="login-admin")


def person(name, role):
    return SecurityContext(name, role, session_id="login-" + name)


class Store:
    def __init__(self, env, epoch):
        self.environment = env
        self.epoch = epoch
        self.databases = {}

    async def database(self, workload):
        if workload not in self.databases:
            database = MetadataDatabase(self.environment.role_config("lakespace_meta_" + workload))
            await database.open(schema_version=VERSION, metadata_epoch=self.epoch)
            self.databases[workload] = database
        return self.databases[workload]

    @asynccontextmanager
    async def transaction(self, actor=OWNERSHIP, workload="engine"):
        async with (await self.database(workload)).transaction(actor) as connection:
            yield connection

    async def call(self, sql, params, actor=OWNERSHIP, workload="engine"):
        async with self.transaction(actor, workload) as connection:
            cursor = await connection.execute(sql, params)
            return await cursor.fetchone()

    async def grant(self, object_id, role, source="create", **kw):
        row = await self.call(
            "SELECT lakespace_meta.grant_ownership_if_unowned(%s,%s,%s) AS outcome",
            (object_id, role, source), **kw)
        return row["outcome"]

    async def retire(self, object_ids, **kw):
        row = await self.call(
            "SELECT lakespace_meta.retire_ownership(%s::uuid[]) AS retired", (object_ids,), **kw)
        return row["retired"]

    async def inspect(self, sql, params=()):
        cursor = await self.environment.admin.execute(sql, params)
        return await cursor.fetchall()

    async def owner(self, object_id):
        rows = await self.inspect(
            "SELECT owner_role, source, revision FROM lakespace_meta.lakespace_object_ownership "
            "WHERE object_id=%s", (object_id,))
        return rows[0] if rows else None

    async def revision(self):
        return (await self.inspect(
            "SELECT revision FROM lakespace_meta.lakespace_policy_revision"))[0]["revision"]

    async def events(self, object_id):
        return await self.inspect(
            "SELECT action, user_name, writer_role, metadata_key, metadata_revision "
            "FROM lakespace_meta.audit_log WHERE metadata_table='lakespace_object_ownership' "
            "AND object_name=%s ORDER BY log_id", (str(object_id),))

    async def close(self):
        for database in self.databases.values():
            await database.close()


@pytest_asyncio.fixture
async def store(environment):  # noqa: F811
    await environment.bootstrap()
    await migrate(environment.role_config("lakespace_meta_migrator"), app_version="d" * 40)
    epoch = str(uuid4())
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=false", (epoch,),
    )
    fixture = Store(environment, epoch)
    try:
        yield fixture
    finally:
        await fixture.close()


async def test_ownership_is_granted_once_and_audited(store):
    table, start = uuid4(), await store.revision()
    assert await store.grant(table, "builder") == "granted"
    assert await store.revision() == start + 1
    # A retry, or the reconciler with an older record, changes nothing.
    assert await store.grant(table, "someone_else", "reconcile") == "already_owned"
    assert await store.revision() == start + 1
    assert await store.owner(table) == {"owner_role": "builder", "source": "create", "revision": 1}
    [event] = await store.events(table)
    assert event["action"] == "OWNERSHIP_GRANTED"
    assert (event["user_name"], event["writer_role"]) == (
        "lakespace-object-ownership", "lakespace_meta_engine")
    assert event["metadata_key"] == {
        "object_id": str(table), "owner_role": "builder", "source": "create",
        "previous_owner": None}

    # The reconciler's repair is labelled as one.
    repaired = uuid4()
    assert await store.grant(repaired, "Analyst", "reconcile") == "granted"
    [event] = await store.events(repaired)
    assert event["metadata_key"]["source"] == "reconcile"
    assert event["metadata_key"]["owner_role"] == "Analyst"  # quoted roles keep their case


async def test_bad_input_is_refused(store):
    with pytest.raises(MetadataOperationFailed):
        await store.grant(uuid4(), "builder", "transfer")  # not a grant source
    for role in ("", " builder", "bad\nrole"):
        with pytest.raises(MetadataIntegrityViolation):
            await store.grant(uuid4(), role)


async def test_only_the_ownership_service_on_the_engine_login_may_act(store):
    table = uuid4()
    others = [
        person("alice", "ACCOUNTADMIN"),
        SecurityContext("lakespace-sign-in", "LAKESPACE_WORKER", principal_type="SERVICE"),
    ]
    for actor in others:
        with pytest.raises(MetadataPermissionDenied):
            await store.grant(table, "builder", actor=actor)
        with pytest.raises(MetadataPermissionDenied):
            await store.retire([table], actor=actor)
    for workload in ("web", "query", "proxy", "task", "agent", "scheduler", "maintenance"):
        with pytest.raises(MetadataPermissionDenied):
            await store.grant(table, "builder", workload=workload)
        with pytest.raises(MetadataPermissionDenied):
            async with store.transaction(OWNERSHIP, workload) as conn:
                await conn.execute("SELECT * FROM lakespace_meta.lakespace_object_ownership")
    assert await store.owner(table) is None

    await store.grant(table, "builder")
    # Reads: the ownership service sees owners and the revision; any other
    # actor on the same login sees nothing.
    async with store.transaction() as conn:
        cursor = await conn.execute(
            "SELECT owner_role FROM lakespace_meta.lakespace_object_ownership WHERE object_id=%s",
            (table,))
        assert await cursor.fetchall() == [{"owner_role": "builder"}]
        cursor = await conn.execute(
            "SELECT count(*) AS n FROM "
            "lakespace_meta.lakespace_policy_revision")
        assert (await cursor.fetchone())["n"] == 1
    async with store.transaction(person("alice", "ACCOUNTADMIN")) as conn:
        cursor = await conn.execute("SELECT count(*) AS n FROM "
                                    "lakespace_meta.lakespace_object_ownership")
        assert (await cursor.fetchone())["n"] == 0
    # No login writes the tables directly.
    for statement in (
        "INSERT INTO lakespace_meta.lakespace_object_ownership "
        "(object_id,owner_role,source,granted_by) "
        "VALUES (gen_random_uuid(),'x','create','x')",
        "UPDATE lakespace_meta.lakespace_object_ownership SET owner_role='x'",
        "DELETE FROM lakespace_meta.lakespace_object_ownership",
        "UPDATE lakespace_meta.lakespace_policy_revision SET revision=revision+1",
    ):
        with pytest.raises(MetadataPermissionDenied):
            async with store.transaction() as conn:
                await conn.execute(statement)
    assert (await store.owner(table))["owner_role"] == "builder"


async def test_retired_objects_lose_their_owner(store):
    kept, gone, never = uuid4(), uuid4(), uuid4()
    await store.grant(kept, "builder")
    await store.grant(gone, "builder")
    start = await store.revision()
    assert await store.retire([gone, never]) == [gone]
    assert await store.revision() == start + 1
    assert await store.owner(gone) is None and await store.owner(kept) is not None
    assert [e["action"] for e in await store.events(gone)] == [
        "OWNERSHIP_GRANTED", "OWNERSHIP_RETIRED"]
    # Nothing to retire: no new revision.
    assert await store.retire([never]) == []
    assert await store.revision() == start + 1


async def test_ownership_transfer_is_a_checked_compare_and_swap(store):
    table = uuid4()
    await store.grant(table, "builder")
    transfer = "SELECT lakespace_meta.transfer_ownership(%s,%s,%s) AS revision"
    # 0080 grants it to the engine login, where the gateway serves
    # GRANT OWNERSHIP of a pipe as the signed-in user; the function checks.
    for actor in (person("eve", "analyst"), OWNERSHIP):
        with pytest.raises(MetadataPermissionDenied):
            await store.call(transfer, (table, "analyst", 1), actor=actor)
    # Unknown objects are refused like unauthorized ones.
    with pytest.raises(MetadataPermissionDenied):
        await store.call(transfer, (uuid4(), "analyst", 1), actor=ADMIN)
    # Only the engine login may call it.
    for workload in ("web", "query", "task", "agent", "maintenance"):
        with pytest.raises(MetadataPermissionDenied):
            await store.call(transfer, (table, "analyst", 1), actor=ADMIN, workload=workload)

    start = await store.revision()
    row = await store.call(transfer, (table, "analyst", 1), actor=person("bob", "builder"))
    assert row["revision"] == 2
    assert await store.revision() == start + 1
    with pytest.raises(MetadataConflict):  # read before the transfer
        await store.call(transfer, (table, "ops", 1), actor=ADMIN)
    # The old owner no longer may; an administrator may.
    with pytest.raises(MetadataPermissionDenied):
        await store.call(transfer, (table, "ops", 2), actor=person("bob", "builder"))
    assert (await store.call(transfer, (table, "ops", 2), actor=ADMIN))["revision"] == 3
    assert await store.owner(table) == {"owner_role": "ops", "source": "transfer", "revision": 3}
    # A later grant never overrides a transfer.
    assert await store.grant(table, "builder", "reconcile") == "already_owned"
    events = await store.events(table)
    assert [e["action"] for e in events] == [
        "OWNERSHIP_GRANTED", "OWNERSHIP_TRANSFERRED", "OWNERSHIP_TRANSFERRED"]
    assert events[1]["metadata_key"]["previous_owner"] == "builder"
    assert events[1]["user_name"] == "bob"


async def test_concurrent_grants_leave_one_owner(store):
    table = uuid4()
    outcomes = await asyncio.gather(
        *(store.grant(table, f"role_{n}", "reconcile") for n in range(6)))
    assert sorted(outcomes) == ["already_owned"] * 5 + ["granted"]
    owner = (await store.owner(table))["owner_role"]
    assert outcomes[int(owner.removeprefix("role_"))] == "granted"
    assert len(await store.events(table)) == 1


async def test_the_migration_reverts_in_maintenance_and_reapplies(environment, tmp_path):  # noqa: F811
    (tmp_path / "rollback").mkdir()
    for path in sorted(MIGRATION_DIRECTORY.glob("*.sql"))[:66]:
        (tmp_path / path.name).write_bytes(path.read_bytes())
    for path in (MIGRATION_DIRECTORY / "rollback").glob("*.sql"):
        (tmp_path / "rollback" / path.name).write_bytes(path.read_bytes())
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=tmp_path)
    epoch = str(uuid4())
    await environment.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s,maintenance=false", (epoch,))
    # Before 0080 the gateway acts on the maintenance login.
    async with environment.actor_transaction(
        "lakespace_meta_maintenance", EARLIER_OWNERSHIP,
    ) as connection:
        await connection.execute(
            "SELECT lakespace_meta.grant_ownership_if_unowned(%s,'builder','create')", (uuid4(),))

    async def inspect(sql):
        cursor = await environment.admin.execute(sql)
        return await cursor.fetchall()

    with pytest.raises(MetadataSchemaMismatch):
        await revert(migrator, version=66, directory=tmp_path)  # not in maintenance
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    result = await revert(migrator, version=66, directory=tmp_path)
    assert result.schema_version == 65
    assert await inspect(
        f"SELECT to_regclass('lakespace_meta.{EARLIER}object_ownership') AS owners, "
        f"to_regclass('lakespace_meta.{EARLIER}policy_revision') AS revision, "
        "to_regprocedure('lakespace_meta.grant_ownership_if_unowned(uuid,text,text)') AS grant_fn, "
        "(SELECT schema_version FROM lakespace_meta.deployment_state) AS version, "
        "(SELECT count(*) FROM lakespace_meta.audit_log "
        f" WHERE metadata_table='{EARLIER}object_ownership') AS kept_audit"
    ) == [{"owners": None, "revision": None, "grant_fn": None, "version": 65, "kept_audit": 1}]

    # Reapplied as an upgrade, still in maintenance.
    reapplied = await migrate(migrator, app_version="d" * 40, directory=tmp_path)
    assert reapplied.applied_versions == (66,)
    assert await inspect(
        "SELECT (SELECT schema_version FROM lakespace_meta.deployment_state) AS version, "
        f"(SELECT count(*) FROM lakespace_meta.{EARLIER}object_ownership) AS owners, "
        f"(SELECT revision FROM lakespace_meta.{EARLIER}policy_revision) AS revision"
    ) == [{"version": 66, "owners": 0, "revision": 1}]
