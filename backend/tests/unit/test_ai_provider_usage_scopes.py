"""Frame 60d: per-provider switches for user agents and SQL AI functions.

Global ``is_active`` stays absolute. "Agents can use this provider" refuses a
user agent's turn only; Astro keeps the default provider. "SQL AI functions can
use this provider" is enforced by the function gateway. Each refusal is audited.
"""

from __future__ import annotations

from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.modules.ai_ml import default_model
from app.modules.ai_ml import router as ai_router
from app.modules.ai_ml.repository import ProviderDefinition
from app.modules.ai_ml.schemas import AIProviderUpdate
from app.modules.ai_ml.service import ai_service
from app.modules.assistant.provider import (
    AGENT_PROVIDER_REFUSAL,
    AgentProviderRefused,
    AssistantProviderClient,
    AssistantProviderError,
)
from app.modules.llm_functions import gateway
from app.modules.llm_functions.gateway import SQL_FUNCTIONS_REFUSAL, GatewayRefusal, LLMGateway

ADMIN = {
    "username": "dwicky",
    "active_role": "ACCOUNTADMIN",
    "assigned_roles": ["ACCOUNTADMIN"],
    "session_id": "s1",
}


def _provider(**overrides):
    return {
        "id": "p1",
        "type": "anthropic",
        "is_active": True,
        "has_api_key": True,
        "endpoint": "https://example.com/v1",
        "agents_enabled": True,
        "sql_functions_enabled": True,
        **overrides,
    }


@pytest.fixture
def registry(monkeypatch):
    providers = [_provider()]
    model = {"id": "m1", "provider_id": "p1", "name": "sonnet", "type": "llm", "is_active": True}
    monkeypatch.setattr(ai_service, "list_providers", AsyncMock(side_effect=lambda: providers))
    monkeypatch.setattr(
        ai_service, "get_provider", AsyncMock(side_effect=lambda *_a, **_k: providers[0])
    )
    monkeypatch.setattr(ai_service, "get_model", AsyncMock(return_value=model))
    monkeypatch.setattr(ai_service, "list_models", AsyncMock(return_value=[model]))
    monkeypatch.setattr(ai_service, "get_provider_api_key", AsyncMock(return_value="test-key"))
    default = AsyncMock(return_value=default_model.DefaultModelSettings(model_id="m1"))
    monkeypatch.setattr(default_model, "read_default_model", default)
    monkeypatch.setattr(ai_router, "read_default_model", default)
    return providers


@pytest.mark.asyncio
async def test_agents_switch_refuses_a_user_agent_even_on_the_default(registry):
    registry[0] = _provider(agents_enabled=False)
    with pytest.raises(AgentProviderRefused) as refused:
        await AssistantProviderClient().resolve(for_agent=True)
    assert refused.value.message == AGENT_PROVIDER_REFUSAL
    assert refused.value.status_code == 403


@pytest.mark.asyncio
async def test_astro_keeps_the_default_provider_when_agents_are_off(registry):
    registry[0] = _provider(agents_enabled=False)
    resolved = await AssistantProviderClient().resolve()
    assert resolved.provider_id == "p1"


@pytest.mark.asyncio
async def test_a_pinned_agent_provider_is_refused_when_agents_are_off(registry):
    registry[0] = _provider(agents_enabled=False)
    with pytest.raises(AgentProviderRefused):
        await AssistantProviderClient().resolve(provider_id="p1", model="sonnet", for_agent=True)


@pytest.mark.asyncio
async def test_global_off_is_absolute_for_astro(registry):
    registry[0] = _provider(is_active=False)
    with pytest.raises(AssistantProviderError) as refused:
        await AssistantProviderClient().resolve(provider_id="p1")
    assert not isinstance(refused.value, AgentProviderRefused)


@pytest.mark.asyncio
async def test_sql_switch_refuses_ai_functions_and_audits(monkeypatch):
    from app.modules.llm_functions.service import llm_function_service

    alias = {
        "id": "a1",
        "alias_name": "default-complete",
        "function_type": "complete",
        "provider_id": "p1",
        "model_id": None,
        "model_name": "m",
        "is_active": True,
    }
    monkeypatch.setattr(llm_function_service, "get_alias", AsyncMock(return_value=alias))
    monkeypatch.setattr(
        ai_service, "get_provider", AsyncMock(return_value=_provider(sql_functions_enabled=False))
    )
    key = AsyncMock(return_value="test-key")
    monkeypatch.setattr(ai_service, "get_provider_api_key", key)
    audit = AsyncMock()
    monkeypatch.setattr("app.common.audit.write_audit_log", audit)
    with pytest.raises(GatewayRefusal) as refused:
        await LLMGateway().resolve("a1")
    assert (refused.value.status_code, refused.value.message) == (403, SQL_FUNCTIONS_REFUSAL)
    key.assert_not_awaited()
    assert audit.await_args.kwargs["status"] == "REFUSED"
    assert audit.await_args.kwargs["object_name"] == "p1"


@pytest.mark.asyncio
async def test_sql_switch_on_keeps_ai_functions_working(monkeypatch):
    from app.modules.llm_functions.service import llm_function_service

    alias = {
        "id": "a1",
        "alias_name": "default-complete",
        "function_type": "complete",
        "provider_id": "p1",
        "model_id": None,
        "model_name": "m",
        "is_active": True,
    }
    monkeypatch.setattr(llm_function_service, "get_alias", AsyncMock(return_value=alias))
    monkeypatch.setattr(
        ai_service, "get_provider", AsyncMock(return_value=_provider(agents_enabled=False))
    )
    monkeypatch.setattr(ai_service, "get_provider_api_key", AsyncMock(return_value="test-key"))
    resolved = await LLMGateway().resolve("a1")
    assert resolved.model_name == "m"
    assert gateway.provider_endpoint("https://example.com/v1") in resolved.endpoint


@pytest.mark.asyncio
async def test_turning_off_the_default_provider_is_refused_and_audited(registry, monkeypatch):
    update = AsyncMock()
    audit = AsyncMock()
    monkeypatch.setattr(ai_service, "update_provider", update)
    monkeypatch.setattr(ai_router, "write_audit_log", audit)
    with pytest.raises(HTTPException) as refused:
        await ai_router.update_provider("p1", AIProviderUpdate(is_active=False), ADMIN)
    assert refused.value.status_code == 409
    assert refused.value.detail == ai_router.DEFAULT_PROVIDER_OFF_REFUSAL
    update.assert_not_awaited()
    assert audit.await_args.kwargs["status"] == "REFUSED"


@pytest.mark.asyncio
async def test_switches_reach_the_service_and_drop_cached_gateway_routes(registry, monkeypatch):
    update = AsyncMock(return_value={**_provider(agents_enabled=False), "name": "anthropic_main"})
    monkeypatch.setattr(ai_service, "update_provider", update)
    monkeypatch.setattr(ai_router, "write_audit_log", AsyncMock())
    monkeypatch.setattr(gateway.llm_gateway, "_resolved", {"a1": (1e18, object())})
    result = await ai_router.update_provider(
        "p1",
        AIProviderUpdate(agents_enabled=False, sql_functions_enabled=False),
        ADMIN,
    )
    assert update.await_args.args[1] == {"agents_enabled": False, "sql_functions_enabled": False}
    assert result.agents_enabled is False
    assert gateway.llm_gateway._resolved == {}


def test_provider_definition_rejects_non_boolean_switches():
    with pytest.raises(ValueError, match="Invalid provider state"):
        ProviderDefinition(
            name="p",
            type="openai",
            endpoint="https://example.com",
            agents_enabled="yes",  # type: ignore[arg-type]
        )
