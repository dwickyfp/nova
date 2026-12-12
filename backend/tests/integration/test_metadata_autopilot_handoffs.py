"""Sending an Autopilot suggestion to the person it runs as, on PG17 (0138).

Only an active ACCOUNTADMIN user records a send, and only by naming the
suggestion and its version: the store fills the recipient (the suggestion's
scope principal), kind, tables and the sender's stamp. A suggestion is sent
once; a retried operation returns the recorded send. Only open suggestions at
the version read can be sent, never to the sender. The recipient reads the
rows naming them in any role, an ACCOUNTADMIN reads every row, nobody else
reads any; no login updates or deletes a send. The send is audited in its own
transaction, the bell derives its item from it, and the migration reverses.
"""

from __future__ import annotations

from uuid import uuid4

import psycopg
import pytest

from app.core.metadata_db import (
    MetadataConflict,
    MetadataIntegrityViolation,
    MetadataPermissionDenied,
)
from app.core.metadata_migrations import migrate, revert
from app.modules.notifications import service as notifications
from tests.integration.test_metadata_admin_roles_any_case import _directory
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_query_autopilot import autopilot  # noqa: F401

pytestmark = pytest.mark.metadata_pg

MIGRATION = 138
TABLE = "lakespace_meta.query_autopilot_handoffs"
ADMIN = "ap-admin"
OWNER = "priya"


def suggestion(identifier="cand-send", *, principal=OWNER, state="PROPOSED", version=1):
    return {
        "id": identifier, "version": version, "family_id": "fam-1", "state": state,
        "kind": "APPLICATION_SQL", "targets": ["sales.orders", "sales.customers"],
        "scope": {"principal": principal, "active_role": "ANALYST",
                  "security_context_version": 3, "catalog": "default_catalog",
                  "database": "sales", "policy_revision": None, "settings_hash": ""},
        "approved_by": None, "approval_digest": None, "experiment_id": None,
    }


async def proposed(ap, identifier="cand-send", **changes):  # noqa: F811
    async with ap.transaction() as (repo, _):
        return await repo.propose(identifier, suggestion(identifier, **changes),
                                  family_id="fam-1", cohort_id="coh-1")


async def moved(ap, identifier, state):  # noqa: F811
    """A suggestion whose lifecycle reached ``state`` (set directly, without its triggers)."""
    await ap.admin("SET session_replication_role=replica")
    try:
        await ap.admin(
            "UPDATE lakespace_meta.query_autopilot_opportunities SET state=%s, "
            "payload=jsonb_set(payload,'{state}',to_jsonb(%s::text)) WHERE id=%s",
            (state, state, identifier))
    finally:
        await ap.admin("SET session_replication_role=origin")


async def send(ap, identifier="cand-send", *, version=1, operation=None,  # noqa: F811
               name=ADMIN, active="ACCOUNTADMIN"):
    async with ap.transaction(name=name, active=active) as (repo, _):
        return await repo.send(identifier, version=version,
                               operation_id=operation or uuid4().hex)


async def visible(ap, name, active):  # noqa: F811
    async with ap.transaction(name=name, active=active, read_only=True) as (_, conn):
        cursor = await conn.execute(f"SELECT opportunity_id, recipient FROM {TABLE} ORDER BY 1")
        return [(row["opportunity_id"], row["recipient"]) for row in await cursor.fetchall()]


async def test_an_administrator_sends_to_the_person_the_suggestion_runs_as(autopilot):  # noqa: F811
    await proposed(autopilot)
    row, created = await send(autopilot, operation="op-send-0001")
    assert created
    assert (row["recipient"], row["kind"], row["targets"], row["candidate_version"],
            row["sender"], row["sender_role"], row["sender_context_version"]) == (
        OWNER, "APPLICATION_SQL", ["sales.orders", "sales.customers"], 1,
        ADMIN, "ACCOUNTADMIN", 5)
    [audit] = await autopilot.admin(
        "SELECT action, object_name, status, user_name, active_role, metadata_key "
        "FROM lakespace_meta.audit_log WHERE metadata_table='query_autopilot_handoffs'")
    assert (audit["action"], audit["object_name"], audit["status"], audit["user_name"],
            audit["active_role"]) == ("SEND_TO_OWNER", "cand-send", "SUCCESS", ADMIN,
                                      "ACCOUNTADMIN")
    assert audit["metadata_key"]["recipient"] == OWNER
    assert "sql" not in str(audit["metadata_key"]).lower()


async def test_a_send_is_recorded_once(autopilot):  # noqa: F811
    await proposed(autopilot)
    await proposed(autopilot, "cand-other")
    first, created = await send(autopilot, operation="op-send-0001")
    assert created
    again, created = await send(autopilot, operation="op-send-0001")
    assert (again["id"], created) == (first["id"], False)
    # Another operation for the same suggestion returns the recorded send.
    other, created = await send(autopilot, operation="op-send-0002")
    assert (other["id"], created) == (first["id"], False)
    # One operation id names one suggestion.
    with pytest.raises(ValueError, match="idempotency_key_reused"):
        await send(autopilot, "cand-other", operation="op-send-0001")
    assert len(await autopilot.admin(f"SELECT 1 FROM {TABLE}")) == 1


@pytest.mark.parametrize("active", ["ANALYST", "OPS_ADMIN", "SECURITYADMIN"])
async def test_only_an_active_accountadmin_sends(autopilot, active):  # noqa: F811
    await proposed(autopilot)
    with pytest.raises(MetadataPermissionDenied):
        await send(autopilot, active=active)
    # Folded to lower case, as a LakeSpace session carries it, it still qualifies.
    _, created = await send(autopilot, active="accountadmin")
    assert created


async def test_only_open_current_suggestions_go_to_someone_else(autopilot):  # noqa: F811
    await proposed(autopilot, "cand-dismissed")
    await moved(autopilot, "cand-dismissed", "REJECTED")
    await proposed(autopilot, "cand-applied")
    await moved(autopilot, "cand-applied", "APPLIED")
    await proposed(autopilot, "cand-mine", principal=ADMIN)
    await proposed(autopilot, "cand-send")
    for identifier in ("cand-dismissed", "cand-applied", "cand-mine"):
        with pytest.raises(MetadataIntegrityViolation):
            await send(autopilot, identifier)
    with pytest.raises(MetadataConflict):
        await send(autopilot, "cand-send", version=2)
    with pytest.raises(MetadataIntegrityViolation):
        await send(autopilot, "cand-missing")
    assert await autopilot.admin(f"SELECT 1 FROM {TABLE}") == []


async def test_the_client_names_only_the_suggestion_and_cannot_change_a_send(autopilot):  # noqa: F811
    await proposed(autopilot)
    await send(autopilot)
    async with autopilot.transaction(name=ADMIN, active="ACCOUNTADMIN") as (_, conn):
        for sql in (
            f"INSERT INTO {TABLE} (operation_id,opportunity_id,candidate_version,recipient) "
            "VALUES ('op-forged-1','cand-send',1,'mallory')",
            f"UPDATE {TABLE} SET recipient='mallory'",
            f"DELETE FROM {TABLE}",
        ):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                async with conn.transaction():
                    await conn.execute(sql)
    for login in ("query", "proxy", "automation", "scheduler"):
        async with autopilot.transaction(login, name="svc-" + login) as (_, conn):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                async with conn.transaction():
                    await conn.execute(f"SELECT count(*) FROM {TABLE}")


async def test_the_recipient_and_administrators_read_sends(autopilot):  # noqa: F811
    await proposed(autopilot, "cand-priya")
    await proposed(autopilot, "cand-bo", principal="bo")
    await send(autopilot, "cand-priya")
    await send(autopilot, "cand-bo")
    # The recipient, in any role, reads only the rows naming them.
    assert await visible(autopilot, OWNER, "ANALYST") == [("cand-priya", OWNER)]
    assert await visible(autopilot, OWNER, "FINANCE") == [("cand-priya", OWNER)]
    assert await visible(autopilot, "eve", "OPS_ADMIN") == []
    assert await visible(autopilot, ADMIN, "ACCOUNTADMIN") == [
        ("cand-bo", "bo"), ("cand-priya", OWNER)]
    # The bell's query as the recipient: one item, opening the suggestion.
    async with autopilot.transaction(name=OWNER, active="ANALYST", read_only=True) as (_, conn):
        rows = await (await conn.execute(
            notifications._AUTOPILOT, (OWNER, OWNER, notifications.LIMIT))).fetchall()
    [item] = [notifications._autopilot_item(dict(row)) for row in rows]
    assert (item.kind, item.source, item.target_id) == ("autopilot", "Autopilot", "cand-priya")
    assert item.title == (
        f"{ADMIN} sent you a suggestion: Change the query that reads sales.orders and 1 more")


async def test_the_migration_reverses(environment, tmp_path):  # noqa: F811
    directory = _directory(tmp_path, MIGRATION)
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40, directory=directory)

    async def present():
        cursor = await environment.admin.execute(
            f"SELECT to_regclass('{TABLE}') IS NOT NULL AS sends, "
            "to_regprocedure('lakespace_meta.autopilot_handoff_sender()') IS NOT NULL AS sender")
        return await cursor.fetchone()

    assert await present() == {"sends": True, "sender": True}
    await environment.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
    assert (await revert(migrator, version=MIGRATION, directory=directory)).schema_version == (
        MIGRATION - 1)
    assert await present() == {"sends": False, "sender": False}
