"""The internal API that answers the LakeSpace gateway's AI functions (W5 R9).

The gateway sends one batch of rows with the caller's identity. The API
checks the internal channel, renders each row into the function's prompt,
sends it through the LLM gateway (shared slots, timeout and metering) and
answers one value per row with the tokens spent. The provider key never
leaves the app and a provider failure fails the batch.
"""

from __future__ import annotations

from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core.config import settings
from app.modules.llm_functions import engine_api, gateway
from app.modules.llm_functions.engine_api import TOKEN_HEADER, render_prompt
from app.modules.llm_functions.gateway import GatewayRefusal, LLMGateway, Resolution

PROVIDER_KEY = "sk-provider-secret-do-not-leak"
SERVICE_TOKEN = "internal-service-token-for-tests"
RESOLVED = Resolution(
    function_name="AI_CLASSIFY",
    alias_name="default-classify",
    model_name="provider-model",
    endpoint="https://llm.example.com/v1/chat/completions",
    api_key=PROVIDER_KEY,
)
ALIAS = {
    "id": "alias-1",
    "function_type": "classify",
    "system_prompt": None,
    "default_params": '{"temperature": 0.0, "model": "other", "api_key": "x"}',
    "is_active": True,
}


class _Provider:
    """Stands in for the guarded HTTP client; answers each row in turn."""

    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.failure: Exception | None = None

    def client(self, *, timeout, allow_private_network=False, loopback_host=None):
        return self

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def post(self, url, *, headers, json):
        self.calls.append({"url": url, "headers": headers, "json": json})
        if self.failure is not None:
            raise self.failure
        text = json["messages"][0]["content"]
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"role": "assistant", "content": f"re:{text[-5:]}"}}],
                "usage": {"prompt_tokens": 7, "completion_tokens": 3},
            },
        )


@pytest.fixture
def api(monkeypatch):
    provider = _Provider()
    llm = LLMGateway()
    alias = dict(ALIAS)
    monkeypatch.setattr(settings, "LAKESPACE_INTERNAL_TOKEN", SERVICE_TOKEN)
    monkeypatch.setattr(gateway, "guarded_async_client", provider.client)
    monkeypatch.setattr(engine_api, "llm_gateway", llm)
    monkeypatch.setattr(llm, "resolve", AsyncMock(return_value=RESOLVED))
    selected = AsyncMock(return_value=alias)
    monkeypatch.setattr(engine_api, "_selected", selected)
    app = FastAPI()
    app.include_router(engine_api.router, prefix="/api/v1/internal/llm")
    # TestClient's peer is "testclient": trust it as the internal proxy.
    monkeypatch.setattr(settings, "LAKESPACE_INTERNAL_TRUSTED_PROXY", "testclient")
    return TestClient(app), provider, alias, selected


BATCH = {
    "user": "alice",
    "role": "ANALYST",
    "query_id": "q-1",
    "rows": [["great service", "good,bad"], ["slow and rude", "good,bad"]],
}


def _post(client: TestClient, function_type: str = "classify", body=BATCH, token=SERVICE_TOKEN):
    return client.post(
        f"/api/v1/internal/llm/functions/{function_type}",
        json=body,
        headers={TOKEN_HEADER: token} if token is not None else {},
    )


def test_a_batch_is_answered_in_order_with_its_tokens(api):
    client, provider, _alias, _selected = api

    response = _post(client)

    assert response.status_code == 200
    assert response.json() == {
        "results": ["re:rvice", "re: rude"],
        "usage": {"total_tokens": 20},
    }
    assert len(provider.calls) == 2
    sent = provider.calls[0]
    # The alias decides the model and only forwarded parameters pass.
    assert sent["json"]["model"] == "provider-model"
    assert sent["json"]["temperature"] == 0.0
    assert "api_key" not in sent["json"]
    assert sent["headers"]["Authorization"] == f"Bearer {PROVIDER_KEY}"
    assert sent["json"]["messages"][0]["content"].startswith(
        "Classify the following text into ONE of these categories: [good,bad]."
    )
    # The key never reaches the gateway's answer.
    assert PROVIDER_KEY not in response.text


@pytest.mark.parametrize(
    ("token", "status"),
    [(None, 401), ("wrong", 401)],
)
def test_the_internal_token_is_required(api, token, status):
    client, provider, _alias, _selected = api

    response = _post(client, token=token)

    assert response.status_code == status
    assert provider.calls == []


def test_an_untrusted_peer_is_refused(api, monkeypatch):
    client, provider, _alias, _selected = api
    monkeypatch.setattr(settings, "LAKESPACE_INTERNAL_TRUSTED_PROXY", "")

    assert _post(client).status_code == 403
    assert provider.calls == []


def test_a_function_without_a_model_is_not_found(api):
    client, provider, _alias, selected = api
    selected.return_value = None

    response = _post(client)

    assert response.status_code == 404
    assert "no model configured" in response.json()["error"]["message"]
    assert provider.calls == []


@pytest.mark.parametrize(
    ("function_type", "body", "status"),
    [
        ("embed", BATCH, 404),
        ("classify", {**BATCH, "rows": [["only one"]]}, 422),
        ("classify", {**BATCH, "rows": []}, 422),
        ("classify", {**BATCH, "user": ""}, 422),
        ("classify", {**BATCH, "extra": 1}, 422),
        ("classify", {**BATCH, "rows": [["x" * 100_001, "a"]]}, 413),
    ],
)
def test_malformed_batches_are_refused(api, function_type, body, status):
    client, provider, _alias, _selected = api

    assert _post(client, function_type, body).status_code == status
    assert provider.calls == []


def test_a_provider_failure_fails_the_batch_without_its_text(api):
    client, provider, _alias, _selected = api
    provider.failure = httpx.ConnectError("upstream said: great service")

    response = _post(client)

    assert response.status_code == 502
    assert "great service" not in response.text


def test_a_busy_provider_is_busy(api, monkeypatch):
    client, provider, _alias, _selected = api

    async def busy(resolved, payload):
        raise GatewayRefusal(429, "AI provider answered 429")

    monkeypatch.setattr(engine_api.llm_gateway, "send", busy)

    assert _post(client).status_code == 429


def test_prompts_match_the_starrocks_function_bodies():
    assert render_prompt("complete", None, ["hello"]) == "hello"
    assert render_prompt("translate", None, ["hola", "French"]) == (
        "Translate the following text to French. Reply with ONLY the translation, "
        "no explanation.\n\nText: hola"
    )
    # Braces in a row are sent as written.
    assert render_prompt("filter", None, ["{x}", "{criteria}"]).endswith(
        "Criteria: {criteria}\n\nText: {x}"
    )
    # An alias's own prompt is followed by the arguments.
    assert render_prompt("classify", "Pick one of [", ["t", "a,b"]) == "Pick one of [a,b]: t"
    assert render_prompt("sentiment", "Mood: ", ["t"]) == "Mood: t"
