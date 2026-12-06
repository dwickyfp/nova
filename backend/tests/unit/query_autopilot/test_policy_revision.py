from unittest.mock import AsyncMock

import pytest

from app.integrations.ranger.client import RangerClient, ranger_client
from app.modules.query_autopilot.models import Scope
from app.modules.query_autopilot.runtime import (
    AuthorizationUnavailable,
    AuthorizedSQL,
    EvidenceUnavailable,
    validate_policy_revision,
)


@pytest.mark.parametrize(
    "metadata,expected",
    [
        ({"version": 3, "policyVersion": 58, "tagVersion": 2}, "3:58:2"),
        ({"version": 3, "policyVersion": 58, "tagVersion": 3}, "3:58:3"),
        ({"policyVersion": 0}, "unknown:0:unknown"),
        ({"version": 3}, None),
        ({"policyVersion": True}, None),
        ({"policyVersion": -1}, None),
        ({"policyVersion": "58"}, None),
    ],
)
async def test_revision_uses_only_available_control_plane_counters(metadata, expected):
    client = RangerClient()
    client.get_service = AsyncMock(return_value={**metadata, "configs": {"password": "private"}})
    value = await client.policy_revision()
    assert value == expected
    assert value is None or "private" not in value


@pytest.mark.parametrize("recorded,current,blocked", [
    ("3:58:2", "3:58:2", False),
    ("3:58:2", "3:59:2", True),
    (None, "3:58:2", True),
    (None, None, False),
])
async def test_changed_or_newly_available_revision_invalidates_scope(
    monkeypatch, recorded, current, blocked,
):
    monkeypatch.setattr(ranger_client, "policy_revision", AsyncMock(return_value=current))
    scope = Scope(
        principal="alice", active_role="analyst", security_context_version=1,
        policy_revision=recorded,
    )
    if blocked:
        with pytest.raises(AuthorizationUnavailable, match="ranger_policy_revision_changed"):
            await validate_policy_revision(scope)
    else:
        await validate_policy_revision(scope)


async def test_metadata_outage_blocks_delegated_statement_before_engine_execution(monkeypatch):
    from app.modules.query.service import query_service

    monkeypatch.setattr(ranger_client, "policy_revision", AsyncMock(side_effect=RuntimeError()))
    execute = AsyncMock()
    monkeypatch.setattr(query_service, "execute", execute)
    scope = Scope(principal="alice", active_role="analyst", security_context_version=1)
    with pytest.raises(AuthorizationUnavailable, match="ranger_policy_revision_unavailable"):
        await AuthorizedSQL().execute(
            "SELECT 1", scope, connection=object(), category="experiment",
        )
    execute.assert_not_awaited()


@pytest.mark.parametrize("code,refused", [
    (1044, True), (1045, True), (1142, True), (1143, True), (5203, True), (5204, True),
    (1064, False), (2003, False),
])
async def test_engine_authorization_codes_remain_distinct_from_operational_outages(
    monkeypatch, code, refused,
):
    from asyncmy.errors import OperationalError

    from app.core.exceptions import StarRocksError
    from app.modules.query.service import query_service

    monkeypatch.setattr(ranger_client, "policy_revision", AsyncMock(return_value=None))
    failure = StarRocksError("redacted engine refusal")
    failure.__cause__ = OperationalError(code, "fixture failure")
    execute = AsyncMock(side_effect=failure)
    monkeypatch.setattr(query_service, "execute", execute)
    scope = Scope(principal="alice", active_role="analyst", security_context_version=1)
    with pytest.raises(AuthorizationUnavailable if refused else EvidenceUnavailable):
        await AuthorizedSQL().execute(
            "SELECT COUNT(*) FROM sales", scope, connection=object(), category="experiment",
        )
    execute.assert_awaited_once()


@pytest.mark.parametrize("changed", [
    None, "reenrolled", "disabled", "policy_disabled", "policy_changed",
    "other_role", "swapped_principal", "lost_job",
])
@pytest.mark.parametrize("sandbox", [False, True])
async def test_job_assertion_requires_current_enrollment(monkeypatch, changed, sandbox):
    from app.modules.query_autopilot import runtime
    from tests.unit.query_autopilot.test_policy_experiments import fixtures
    from tests.unit.query_autopilot.test_service import MemoryRepository

    _, enrollment, policy = fixtures()
    store = MemoryRepository()
    job = {
        "id": "finance-7", "enrollment_id": enrollment.id,
        "enrollment_revision": enrollment.version, "policy_version": policy.version,
        "cohort_id": enrollment.scope.cohort_id,
    }
    scope = enrollment.scope
    if sandbox:
        scope = Scope(
            principal=enrollment.execution_principal, active_role=enrollment.execution_role,
            database=enrollment.sandbox_database, security_context_version=enrollment.version,
            policy_revision=enrollment.scope.policy_revision,
        )
    if changed == "reenrolled":
        enrollment = enrollment.model_copy(update={"version": enrollment.version + 1})
    if changed == "disabled":
        enrollment = enrollment.model_copy(update={"enabled": False})
    if changed == "policy_disabled":
        policy = policy.model_copy(update={"collection_enabled": False})
    if changed == "policy_changed":
        policy = policy.model_copy(update={"version": policy.version + 1})
    if changed == "other_role":
        scope = scope.model_copy(update={"active_role": "ACCOUNTADMIN"})
    if changed == "swapped_principal":
        scope = scope.model_copy(update={"principal": "another-user"})
    store.delegated_job = AsyncMock(return_value=None if changed == "lost_job" else job)
    await store.put("enrollments", enrollment.id, enrollment.model_dump())
    await store.put("policies", "default", policy.model_dump())
    monkeypatch.setattr(runtime, "repository", store)
    if changed is not None:
        with pytest.raises(AuthorizationUnavailable):
            await AuthorizedSQL().job_binding(scope, sandbox=sandbox)
    else:
        binding = await AuthorizedSQL().job_binding(scope, sandbox=sandbox)
        assert (binding.owner, binding.role, binding.work) == (
            scope.principal, scope.active_role,
            "autopilot-sandbox:finance-7" if sandbox else "autopilot:finance-7",
        )
        assert binding.sandbox_database == (enrollment.sandbox_database if sandbox else None)
        assert (binding.enrollment_id, binding.enrollment_revision) == (enrollment.id, 1)
