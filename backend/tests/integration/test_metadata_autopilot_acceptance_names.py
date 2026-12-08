"""Query Autopilot's acceptance names follow the policy store on PG17 (0123).

Rows written before 0123 under the Ranger names (the evidence kind and
source, the enrollment's reference, the judge's metric and reason codes) are
renamed in place by the migrator, keeping ids and versions, and the reversal
restores them.
"""

from __future__ import annotations

import json

import pytest

from app.core.metadata_migrations import migrate, revert
from tests.integration.test_metadata_admin_roles_any_case import _directory
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg

MIGRATION = 123
_OLD_EVIDENCE = {"id": "ev-1", "kind": "ranger_acceptance", "source": "patched_fe_acceptance",
                 "reason": "ranger_acceptance_binding_changed",
                 "refusal": "ranger_governed_result_changed"}
_OLD_ENROLLMENT = {"id": "en-1", "version": 1, "ranger_acceptance_ref": "ev-1",
                   "metrics": {"ranger_acceptance_proven": True}}


async def _seed(admin):
    # Written as they were before 0123, past the runtime guards.
    await admin.execute("SET session_replication_role=replica")
    for table, row_id, payload in (("query_autopilot_evidence", "ev-1", _OLD_EVIDENCE),
                                   ("query_autopilot_enrollments", "en-1", _OLD_ENROLLMENT)):
        await admin.execute(
            f"INSERT INTO lakespace_meta.{table} (id,family_id,cohort_id,version,state,payload,"
            "created_at,updated_at) VALUES (%s,'f','c',1,'ACTIVE',%s,now(),now())",
            (row_id, json.dumps(payload)))
    await admin.execute("SET session_replication_role=origin")


async def _payloads(admin):
    found = {}
    for table, row_id in (("query_autopilot_evidence", "ev-1"),
                          ("query_autopilot_enrollments", "en-1")):
        cursor = await admin.execute(
            f"SELECT payload,version FROM lakespace_meta.{table} WHERE id=%s", (row_id,))
        row = await cursor.fetchone()
        found[row_id] = (row["payload"], row["version"])
    return found


async def test_the_names_are_renamed_and_the_migration_reverses(environment, tmp_path):  # noqa: F811
    (tmp_path / "before").mkdir()
    (tmp_path / "after").mkdir()
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="d" * 40,
                  directory=_directory(tmp_path / "before", MIGRATION - 1))
    await _seed(environment.admin)

    directory = _directory(tmp_path / "after", MIGRATION)
    await migrate(migrator, app_version="d" * 40, directory=directory)
    renamed = await _payloads(environment.admin)
    assert renamed["ev-1"] == ({"id": "ev-1", "kind": "policy_acceptance",
                                "source": "gateway_acceptance",
                                "reason": "policy_acceptance_binding_changed",
                                "refusal": "policy_governed_result_changed"}, 1)
    assert renamed["en-1"] == ({"id": "en-1", "version": 1, "policy_acceptance_ref": "ev-1",
                                "metrics": {"policy_acceptance_proven": True}}, 1)

    assert (await revert(migrator, version=MIGRATION, directory=directory)).schema_version == (
        MIGRATION - 1)
    restored = await _payloads(environment.admin)
    assert restored == {"ev-1": (_OLD_EVIDENCE, 1), "en-1": (_OLD_ENROLLMENT, 1)}
