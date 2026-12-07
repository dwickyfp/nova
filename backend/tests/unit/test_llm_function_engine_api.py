"""The internal API that answers the LakeSpace gateway's AI functions (W5 R9).

The gateway sends one batch of rows with the caller's identity. The API
checks the internal channel, renders each row into the function's prompt,
sends it through the LLM gateway (shared slots, timeout and metering) and
answers one value per row with the tokens spent. The provider key never
leaves the app and a provider failure fails the batch. A function whose
alias, model or provider is turned off is refused with that reason, and every
batch is a redacted audit event under the caller.
"""

from __future__ import annotations

import contextlib
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core.config import settings
from app.modules.llm_functions import engine_api, gateway
from app.modules.llm_functions.engine_api import TOKEN_HEADER, render_prompt
from app.modules.llm_functions.gateway import (
    SQL_FUNCTIONS_REFUSAL,
    GatewayRefusal,
    LLMGateway,
    Resolution,
)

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
    selected = AsyncMock(return_value=(alias, None))
    monkeypatch.setattr(engine_api, "selected_function_alias", selected)
    monkeypatch.setattr(engine_api, "write_audit_log", AUDIT)
    AUDIT.reset_mock()
    AUDIT.side_effect = None
    app = FastAPI()
    app.include_router(engine_api.router, prefix="/api/v1/internal/llm")
    # TestClient's peer is "testclient": trust it as the internal proxy.
    monkeypatch.setattr(settings, "LAKESPACE_INTERNAL_TRUSTED_PROXY", "testclient")
    return TestClient(app), provider, alias, selected


#: Records the audit events the API writes.
AUDIT = AsyncMock()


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
    selected.return_value = (None, engine_api.NOT_CONFIGURED)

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


def _event() -> dict:
    assert AUDIT.await_count == 1
    return AUDIT.await_args.kwargs


def test_an_answered_batch_is_audited_under_the_caller_without_its_rows(api):
    client, _provider, _alias, _selected = api

    assert _post(client).status_code == 200

    event = _event()
    assert event["event_type"] == "AI_FUNCTION"
    assert event["object_name"] == "AI_CLASSIFY"
    assert (event["user_name"], event["active_role"]) == ("alice", "ANALYST")
    assert event["status"] == "SUCCESS"
    assert event["rows_affected"] == 2
    assert event["engine_query_ids"] == ["q-1"]
    # No argument and no answer is written.
    assert "great service" not in repr(event) and "re:" not in repr(event)


@pytest.mark.parametrize(
    "reason",
    ["ALIAS_OFF", "MODEL_OFF", "PROVIDER_OFF", "SQL_FUNCTIONS_OFF"],
)
def test_a_turned_off_function_is_refused_with_its_reason_and_audited(api, reason):
    client, provider, _alias, selected = api
    status_code, message = getattr(engine_api, reason)
    selected.return_value = (None, (status_code, message))

    response = _post(client)

    assert response.status_code == 403
    assert response.json() == {"error": {"message": message, "type": "lakespace_ai_function_error"}}
    assert "turned off" in message
    assert provider.calls == []
    event = _event()
    assert (event["status"], event["error_message"]) == ("DENIED", message)


@pytest.mark.parametrize(
    ("refusal", "status", "message"),
    [
        (GatewayRefusal(401, "Unknown AI function token"), 404, "no model configured"),
        (GatewayRefusal(503, "AI function provider is unavailable"), 404, "no endpoint or key"),
        (GatewayRefusal(403, "The AI function's provider is turned off"), 403, "turned off"),
    ],
)
def test_a_resolution_refusal_keeps_its_meaning(api, refusal, status, message):
    client, provider, _alias, _selected = api
    engine_api.llm_gateway.resolve.side_effect = refusal

    response = _post(client)

    assert response.status_code == status
    assert message in response.json()["error"]["message"]
    assert provider.calls == []
    assert _event()["status"] == "DENIED"


def test_a_provider_failure_is_audited_as_failed_without_its_text(api):
    client, provider, _alias, _selected = api
    provider.failure = httpx.ConnectError("upstream said: great service")

    assert _post(client).status_code == 502

    event = _event()
    assert event["status"] == "FAILED"
    assert "great service" not in repr(event)


def test_an_audit_failure_does_not_fail_the_answer(api):
    client, _provider, _alias, _selected = api
    AUDIT.side_effect = RuntimeError("audit store down")

    assert _post(client).status_code == 200


class _Scope:
    """Stands in for the metadata scope: the repositories are patched."""

    @contextlib.asynccontextmanager
    async def __call__(self, actor, *, read_only=False):
        assert read_only
        yield object()


def _registry(monkeypatch, *, alias, provider, model):
    class Aliases:
        def __init__(self, connection):
            pass

        async def selected_alias(self, function_type):
            return alias

    class Registry:
        def __init__(self, connection):
            pass

        async def provider(self, identity):
            return provider

        async def model(self, identity):
            return model

    monkeypatch.setattr(engine_api, "metadata_scope", _Scope())
    monkeypatch.setattr(engine_api, "ModelAliasRepository", Aliases)
    monkeypatch.setattr(engine_api, "AIRegistryRepository", Registry)


ON = {"is_active": True, "is_deleted": False}


@pytest.mark.parametrize(
    ("alias", "provider", "model", "expected"),
    [
        (None, ON, ON, "NOT_CONFIGURED"),
        ({**ALIAS, "is_active": False, "provider_id": "p", "model_id": "m"}, ON, ON, "ALIAS_OFF"),
        (
            {**ALIAS, "provider_id": "p", "model_id": "m"},
            {**ON, "is_active": False},
            ON,
            "PROVIDER_OFF",
        ),
        (
            {**ALIAS, "provider_id": "p", "model_id": "m"},
            ON,
            {**ON, "is_active": False},
            "MODEL_OFF",
        ),
        (
            {**ALIAS, "provider_id": "p", "model_id": "m"},
            {**ON, "sql_functions_enabled": False},
            ON,
            "SQL_FUNCTIONS_OFF",
        ),
        (
            {**ALIAS, "provider_id": "p", "model_id": "m"},
            {**ON, "is_deleted": True},
            ON,
            "NOT_CONFIGURED",
        ),
        ({**ALIAS, "provider_id": "p", "model_id": "m"}, None, ON, "NOT_CONFIGURED"),
        ({**ALIAS, "provider_id": "p", "model_id": "m"}, ON, None, "NOT_CONFIGURED"),
    ],
)
async def test_the_selected_alias_model_and_provider_are_read_for_each_batch(
    monkeypatch, alias, provider, model, expected
):
    _registry(monkeypatch, alias=alias, provider=provider, model=model)

    found, reason = await engine_api.selected_function_alias("classify")

    assert found is None and reason == getattr(engine_api, expected)


async def test_a_live_alias_model_and_provider_are_selected(monkeypatch):
    alias = {**ALIAS, "provider_id": "p", "model_id": None}
    _registry(monkeypatch, alias=alias, provider=ON, model=None)

    assert await engine_api.selected_function_alias("classify") == (alias, None)


async def test_a_provider_allowed_for_sql_functions_is_selected(monkeypatch):
    alias = {**ALIAS, "provider_id": "p", "model_id": "m"}
    _registry(monkeypatch, alias=alias, provider={**ON, "sql_functions_enabled": True}, model=ON)

    assert await engine_api.selected_function_alias("classify") == (alias, None)


def test_the_gateway_refusal_names_the_same_switch_as_the_function_gateway():
    assert engine_api.SQL_FUNCTIONS_OFF == (403, SQL_FUNCTIONS_REFUSAL)
