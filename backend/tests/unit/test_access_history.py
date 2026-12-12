"""Data Access → History lists access changes from the audit record (QA D6).

On the policy store, a role or grant made in SQL or another client is
recorded only by the store's own events (``event_type='metadata'``), which
the History filter used to leave out. These tests pin which events the filter
selects and how a store event is named.
"""

from __future__ import annotations

from unittest.mock import AsyncMock

import pytest

from app.common.metadata_audit import AuditFilter, store_change
from app.modules.monitoring import repository as monitoring_repository

#: The store's object type prefix before metadata migration 0129.
OLD = "nova"  # rebrand-r8b: keep, rebrand-r8: keep


def test_history_selects_page_and_store_events_of_access_changes():
    where, params = AuditFilter(rule_changes_only=True).where()
    assert params == []
    # LakeSpace's pages: grants, rules, roles and memberships.
    for kind in ("PRIVILEGE", "ROW_ACCESS_POLICY", "MASKING_POLICY", "ROLE",
                 "ROLE_MEMBERSHIP", "ROLE_HIERARCHY"):
        assert f"'{kind}'" in where
    # The policy store's own record, under its current and its earlier names.
    for kind in ("role", "privilege", "data_policy", "impersonation"):
        assert f"'lakespace_{kind}'" in where and f"'{OLD}_{kind}'" in where
    assert "a.action IN ('GRANT_ROLE','REVOKE_ROLE')" in where
    # Only changes that took effect; a store event a page already recorded is left out.
    assert where.startswith("a.status='SUCCESS'")
    assert "NOT EXISTS (SELECT 1 FROM lakespace_meta.audit_log page" in where
    assert f"WHEN a.object_type IN ('lakespace_privilege','{OLD}_privilege') " \
           "THEN ARRAY['PRIVILEGE']::text[]" in where
    assert where.count("(") == where.count(")")


def test_detaching_a_policy_counts_as_a_removal():
    where, params = AuditFilter(rule_changes_only=True, change_kind="Removed").where()
    assert "('DELETE','DROP','REVOKE','DETACH')" in where
    assert params == ["Removed"]


@pytest.mark.parametrize(("event", "expected"), [
    ({"object_type": "lakespace_role", "action": "CREATE_ROLE",
      "metadata_key": {"role_name": "qa_ui_role"}},
     ("qa_ui_role", "Created role qa_ui_role")),
    ({"object_type": "lakespace_role", "action": "REVOKE_ROLE",
      "metadata_key": {"grantee_role": "analyst", "granted_role": "reader"}},
     ("analyst", "Revoked role reader from role analyst")),
    ({"object_type": "lakespace_privilege", "action": "GRANT_PRIVILEGE",
      "metadata_key": {"object_id": "0b6d6f1e-6a43-4d2b-9a59-6b3c2c1d1e0f",
                       "object_kind": "table", "privilege": "SELECT",
                       "grantee_role": "qa_ui_role"}},
     ("qa_ui_role on a table", "Granted SELECT on a table to qa_ui_role")),
    ({"object_type": f"{OLD}_privilege", "action": "REVOKE_PRIVILEGE",
      "metadata_key": {"scope": "future", "database_name": "lake", "schema_name": "sales",
                       "object_kind": "table", "privilege": "SELECT",
                       "grantee_role": "analyst"}},
     ("analyst on future tables in lake.sales",
      "Revoked SELECT on future tables in lake.sales from analyst")),
    ({"object_type": "lakespace_user", "action": "GRANT_ROLE",
      "metadata_key": {"user_name": "bob", "role_name": "analyst"}},
     ("bob", "Granted role analyst to bob")),
    ({"object_type": "lakespace_data_policy", "action": "ATTACH_POLICY",
      "metadata_key": {"database_name": "lake", "schema_name": "sales", "table_name": "orders",
                       "column_name": "email", "policy_kind": "masking",
                       "policy_name": "email_mask"}},
     ("lake.sales.orders",
      "Attached masking policy email_mask to column email of lake.sales.orders")),
    ({"object_type": "lakespace_impersonation", "action": "GRANT_IMPERSONATION",
      "metadata_key": {"grantee_role": "support", "user_name": "bob"}},
     ("bob", "Allowed role support to act as bob")),
])
def test_store_events_are_named_in_words(event, expected):
    assert store_change({"event_type": "metadata", **event}) == expected


def test_page_events_keep_their_own_words():
    assert store_change({"event_type": "security_admin", "object_type": "PRIVILEGE",
                         "action": "GRANT_ACCESS", "metadata_key": None}) == (None, None)


async def test_history_items_name_store_events_without_the_raw_row(monkeypatch):
    from contextlib import asynccontextmanager
    from datetime import UTC, datetime

    row = {
        "log_id": 7, "event_type": "metadata", "object_type": "lakespace_privilege",
        "object_name": "0b6d6f1e-6a43-4d2b-9a59-6b3c2c1d1e0f", "action": "GRANT_PRIVILEGE",
        "change_summary": None, "sql_text": None, "client_category": None, "file_name": None,
        "file_id": None, "ranger_policy_ids": None,
        "event_time": datetime(2026, 12, 11, tzinfo=UTC),
        "metadata_key": {"object_id": "0b6d6f1e-6a43-4d2b-9a59-6b3c2c1d1e0f",
                         "object_kind": "table", "privilege": "SELECT",
                         "grantee_role": "qa_ui_role"},
    }

    class Reader:
        def __init__(self, connection):
            pass
        count = AsyncMock(return_value=1)
        audit_page = AsyncMock(return_value=[row])
        audit_people = AsyncMock(return_value=[])

    @asynccontextmanager
    async def transaction(actor, read_only):
        yield type("Scope", (), {"connection": None})()

    monkeypatch.setattr(monitoring_repository, "AuditReader", Reader)
    monkeypatch.setattr(monitoring_repository, "metadata_transaction", transaction)
    monkeypatch.setattr(monitoring_repository, "audit_statements", AsyncMock(return_value={}))
    result = await monitoring_repository.MonitoringRepository().get_audit_trail(
        actor=object(), rule_changes_only=True)
    item = result["items"][0]
    assert "metadata_key" not in item
    assert item["object_label"] == "qa_ui_role on a table"
    assert item["change_summary"] == "Granted SELECT on a table to qa_ui_role"
    assert Reader.count.await_args.args[0].rule_changes_only is True
