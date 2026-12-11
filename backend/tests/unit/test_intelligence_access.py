"""Intelligence access checks never fall back to native grants."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.modules.agents import access
from app.modules.query.service import query_service


async def test_policy_outage_never_uses_native_grants(monkeypatch):
    from app.modules.access_control.service import access_control_service

    monkeypatch.setattr(
        access, "resolve_agent_dependencies", AsyncMock(return_value=[("table", "sales.orders")])
    )
    native = AsyncMock()
    monkeypatch.setattr(query_service, "execute", native)
    monkeypatch.setattr(
        access_control_service, "effective_access", AsyncMock(side_effect=RuntimeError("offline"))
    )
    with pytest.raises(RuntimeError, match="offline"):
        await access.verify_access(
            agent={},
            role_name="FINANCE",
            username="alice",
            encrypted_password="cipher",
            session_id="session",
        )
    native.assert_not_awaited()


@pytest.mark.parametrize("source_count", [1, 4, 8, 23])
async def test_semantic_probes_batch_without_sharing_delegated_connections(
    monkeypatch, source_count,
):
    """Each source is asked of the policy store (SHOW EFFECTIVE ACCESS); no
    query runs as the user, so nothing reaches their query history (QA D14)."""
    import asyncio

    from app.modules.intelligence.semantic_views import SemanticViewService
    from app.modules.query.service import delegated_connection

    active, peak = 0, 0
    calls = []

    async def effective(**kwargs):
        nonlocal active, peak
        calls.append(kwargs)
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0)
        active -= 1
        return {"object_access": ["SELECT"]}

    monkeypatch.setattr(
        "app.modules.access_control.service.access_control_service.effective_access", effective,
    )
    native = AsyncMock()
    monkeypatch.setattr(query_service, "execute", native)
    definition = {
        "datasets": [{"source": f"sales.table_{index}"} for index in range(source_count)]
    }
    user = {
        "username": "reader",
        "encrypted_password": "opaque",
        "active_role": "ANALYST",
        "session_id": "current",
        "security_context_version": 7,
    }
    with delegated_connection("reader", object()):
        assert await SemanticViewService._source_access(definition, user)
    assert peak == 1 and len(calls) == source_count
    assert all(
        call["principal"] == "reader" and call["active_role"] == "ANALYST" for call in calls
    )
    calls.clear()
    peak = 0
    assert await SemanticViewService._source_access(definition, user)
    assert len(calls) == source_count
    assert peak == min(4, source_count)
    native.assert_not_awaited()


async def test_semantic_source_timeout_cancels_work_and_never_grants_access(monkeypatch):
    import asyncio

    from app.modules.intelligence.semantic_views import SemanticViewService

    cancelled = asyncio.Event()
    original_wait = asyncio.wait_for

    async def blocked(**kwargs):
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    async def short_deadline(awaitable, *, timeout):
        assert 0 < timeout <= 120
        return await original_wait(awaitable, timeout=0.01)

    monkeypatch.setattr(
        "app.modules.access_control.service.access_control_service.effective_access", blocked,
    )
    monkeypatch.setattr(asyncio, "wait_for", short_deadline)
    assert not await SemanticViewService._source_access(
        {"datasets": [{"source": "sales.orders"}]},
        {"username": "reader", "encrypted_password": "opaque", "active_role": "ANALYST"},
    )
    assert cancelled.is_set()


async def test_semantic_source_cycle_expiry_discards_successful_probes(monkeypatch):
    import asyncio
    from contextlib import asynccontextmanager

    from app.modules.intelligence.semantic_views import SemanticViewService

    effective = AsyncMock(return_value={"object_access": ["SELECT"]})
    monkeypatch.setattr(
        "app.modules.access_control.service.access_control_service.effective_access", effective,
    )

    @asynccontextmanager
    async def expired(seconds):
        assert seconds == 120
        yield
        raise TimeoutError()

    monkeypatch.setattr(asyncio, "timeout", expired)
    assert not await SemanticViewService._source_access(
        {"datasets": [{"source": "sales.orders"}]},
        {"username": "reader", "encrypted_password": "opaque", "active_role": "ANALYST"},
    )
    effective.assert_awaited_once()


@pytest.mark.parametrize("permission", [[], ["USAGE"], ["EXECUTE"]])
async def test_policy_semantic_metadata_requires_current_select_policy(monkeypatch, permission):
    from app.modules.access_control.service import access_control_service
    from app.modules.intelligence.semantic_views import SemanticViewService

    policies = AsyncMock(return_value={"object_access": permission})
    probe = AsyncMock(return_value=SimpleNamespace(error=None))
    monkeypatch.setattr(access_control_service, "effective_access", policies)
    monkeypatch.setattr(query_service, "execute", probe)
    user = {
        "username": "reader",
        "encrypted_password": "opaque",
        "active_role": "ANALYST",
        "session_id": "current",
        "security_context_version": 7,
    }
    assert not await SemanticViewService._source_access(
        {"datasets": [{"source": "sales.orders"}]}, user
    )
    policies.assert_awaited_once_with(
        principal="reader", active_role="ANALYST", resource="sales.orders"
    )
    probe.assert_not_awaited()


@pytest.mark.parametrize("failure", ["no_failure", "policy_outage", "engine_denied"])
async def test_policy_semantic_probe_asks_the_gateway_under_current_identity(
    monkeypatch, failure,
):
    """``engine_denied``: SHOW EFFECTIVE ACCESS refuses, e.g. a missing table."""
    from app.modules.access_control.service import AccessControlError, access_control_service
    from app.modules.intelligence.semantic_views import SemanticViewService

    policies = AsyncMock(return_value={"object_access": ["SELECT"]})
    if failure == "policy_outage":
        policies.side_effect = RuntimeError("unavailable")
    if failure == "engine_denied":
        policies.side_effect = AccessControlError("The object or role does not exist")
    probe = AsyncMock(return_value=SimpleNamespace(error=None))
    monkeypatch.setattr(access_control_service, "effective_access", policies)
    monkeypatch.setattr(query_service, "execute", probe)
    user = {
        "username": "reader",
        "encrypted_password": "opaque",
        "active_role": "ANALYST",
        "session_id": "current",
        "security_context_version": 7,
    }
    assert await SemanticViewService._source_access(
        {"datasets": [{"source": "sales.orders"}]}, user
    ) is (failure == "no_failure")
    policies.assert_awaited_once_with(
        principal="reader", active_role="ANALYST", resource="sales.orders"
    )
    probe.assert_not_awaited()


async def test_a_source_check_is_never_reused_across_requests(monkeypatch):
    # A revoked grant denies on the next request, wherever it was revoked.
    from app.modules.intelligence.semantic_views import SemanticViewService

    effective = AsyncMock(return_value={"object_access": ["SELECT"]})
    monkeypatch.setattr(
        "app.modules.access_control.service.access_control_service.effective_access", effective
    )
    definition = {"datasets": [{"source": "sales.orders"}, {"source": "sales.items"}]}
    user = {
        "username": "reader", "encrypted_password": "opaque", "active_role": "ANALYST",
        "session_id": "current", "security_context_version": 7,
    }

    assert await SemanticViewService._source_access(definition, user)
    assert await SemanticViewService._source_access(definition, user)
    assert effective.await_count == 4  # both sources, checked again on the second request

    effective.return_value = {"object_access": []}
    assert not await SemanticViewService._source_access(definition, user)

_READER = {
    "username": "reader",
    "encrypted_password": "opaque",
    "active_role": "ANALYST",
    "session_id": "current",
    "security_context_version": 7,
}


async def _feature_source(relation: str, user: dict) -> bool:
    from app.modules.intelligence import feature_store

    return await feature_store._source_access(relation, ["customer", "occurred", "spend"], user)


async def _search_source(relation: str, user: dict) -> bool:
    from app.modules.intelligence.search import SearchService

    return await SearchService._source_access(
        {
            "source_relation": relation,
            "key_columns": ["ticket_id"],
            "content_columns": ["body"],
            "filter_columns": ["region"],
        },
        user,
    )


_SOURCE_CHECKS = [
    pytest.param(_feature_source, id="feature_store"),
    pytest.param(_search_source, id="search"),
]


@pytest.mark.parametrize("check", _SOURCE_CHECKS)
@pytest.mark.parametrize(
    ("permission", "allowed"),
    [(["SELECT"], True), (["ALL"], True), ([], False), (["USAGE"], False)],
)
async def test_feature_and_search_sources_ask_the_gateway_not_a_user_query(
    monkeypatch, check, permission, allowed,
):
    """Feature Store and AI Search source checks use the gateway's effective
    access under the caller's identity; no probe runs as the user (QA D14)."""
    from app.modules.access_control.service import access_control_service

    policies = AsyncMock(return_value={"object_access": permission})
    probe = AsyncMock(return_value=SimpleNamespace(error=None))
    monkeypatch.setattr(access_control_service, "effective_access", policies)
    monkeypatch.setattr(query_service, "execute", probe)

    assert await check("sales.orders", dict(_READER)) is allowed
    policies.assert_awaited_once_with(
        principal="reader", active_role="ANALYST", resource="sales.orders"
    )
    probe.assert_not_awaited()


@pytest.mark.parametrize("check", _SOURCE_CHECKS)
@pytest.mark.parametrize("failure", ["policy_outage", "engine_denied"])
async def test_feature_and_search_source_check_failure_denies(monkeypatch, check, failure):
    """``engine_denied``: SHOW EFFECTIVE ACCESS refuses, e.g. a missing table."""
    from app.modules.access_control.service import AccessControlError, access_control_service

    error = (
        RuntimeError("unavailable")
        if failure == "policy_outage"
        else AccessControlError("The object or role does not exist")
    )
    policies = AsyncMock(side_effect=error)
    probe = AsyncMock(return_value=SimpleNamespace(error=None))
    monkeypatch.setattr(access_control_service, "effective_access", policies)
    monkeypatch.setattr(query_service, "execute", probe)

    assert not await check("sales.orders", dict(_READER))
    policies.assert_awaited_once()
    probe.assert_not_awaited()


@pytest.mark.parametrize("check", _SOURCE_CHECKS)
@pytest.mark.parametrize(
    ("relation", "user"),
    [
        ("sales.orders", {"active_role": "ANALYST"}),  # no caller identity
        ("sales.orders; DROP TABLE x", _READER),  # not a plain relation name
        ("orders", _READER),  # no database
    ],
)
async def test_feature_and_search_sources_refuse_without_asking(monkeypatch, check, relation, user):
    from app.modules.access_control.service import access_control_service

    policies = AsyncMock(return_value={"object_access": ["SELECT"]})
    probe = AsyncMock(return_value=SimpleNamespace(error=None))
    monkeypatch.setattr(access_control_service, "effective_access", policies)
    monkeypatch.setattr(query_service, "execute", probe)

    assert not await check(relation, dict(user))
    policies.assert_not_awaited()
    probe.assert_not_awaited()


async def test_search_stage_sources_keep_their_registration_check(monkeypatch):
    from app.modules.access_control.service import access_control_service
    from app.modules.intelligence import search, stage_search

    registration = AsyncMock()
    policies = AsyncMock()
    monkeypatch.setattr(stage_search, "registration", registration)
    monkeypatch.setattr(search.StageSearchSource, "model_validate", lambda value: value)
    monkeypatch.setattr(search, "user_actor", lambda user: user["username"])
    monkeypatch.setattr(access_control_service, "effective_access", policies)

    assert await search.SearchService._source_access({"stage_source": {"stage": "docs"}}, _READER)
    registration.assert_awaited_once_with({"stage": "docs"}, "reader")
    policies.assert_not_awaited()
