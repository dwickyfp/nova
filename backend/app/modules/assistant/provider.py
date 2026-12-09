"""LLM provider client for the assistant (E4a).

The assistant **reuses** ``NOVA_SYSTEM.CONFIG_AI_PROVIDERS`` via
``ai_service`` (``app/modules/ai_ml/service.py``); it does not add a second
provider table or a second credential to manage. That was decision E4a.

Credential handling, stated because it is the whole risk surface:

* The provider API key is read with ``AIService.get_provider_api_key`` and held
  only for the duration of one outbound HTTP call. It is never logged, returned
  to a client, or placed on a thread/event.
* ``list_providers`` / ``get_provider`` already mask the key; this module must
  not bypass that for anything a client can see.
* A failure from the provider is surfaced as a redacted, generic message. The
  raw request body (which carries the user's schema context) is never echoed.
* The stored ``endpoint`` is run through ``app.common.ssrf_guard`` before every
  call (and at write time in ``ai_ml.router``), and the request itself uses the
  guard's transport so each redirect hop is re-checked (NOVA-119). The guard is
  the single home for URL validation — this module does not fork it. Provider
  endpoints may name a local or private-network model server; link-local and
  metadata addresses stay blocked.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import time
from collections.abc import AsyncIterator, Callable
from contextlib import contextmanager, suppress
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, TypedDict

import httpx

from app.common.ssrf_guard import (
    BlockedEndpointError,
    guarded_async_client,
    resolve_and_validate_url,
)
from app.core.config import settings
from app.core.exceptions import LakeSpaceException
from app.modules.ai_ml.service import ai_service
from app.modules.assistant.measurements import (
    current_measurements,
    observe_http_dispatches,
    provider_response,
    provider_started,
)
from app.modules.assistant.provider_capabilities import (
    CONSERVATIVE_OPENAI_COMPATIBLE,
    ProviderCapabilities,
)
from app.modules.assistant.streaming import StreamAccumulator, parse_sse_data_line

logger = logging.getLogger(__name__)

_RETRYABLE_STATUS_CODES = frozenset({429, *range(500, 600)})
_retry_allowance: ContextVar[Callable[[], bool] | None] = ContextVar(
    "assistant_provider_retry_allowance", default=None,
)


@contextmanager
def provider_retry_scope(allowance: Callable[[], bool]):
    token = _retry_allowance.set(allowance)
    try:
        yield
    finally:
        _retry_allowance.reset(token)


def normalize_tool_schema_for_provider(schema: dict[str, Any]) -> tuple[dict[str, Any], bool]:
    """Return a strict-compatible copy when the supported JSON subset permits it."""
    if not isinstance(schema, dict) or schema.get("type") != "object":
        return schema, False
    normalized = dict(schema)
    properties = normalized.get("properties", {})
    if not isinstance(properties, dict):
        return schema, False
    normalized_properties: dict[str, Any] = {}
    compatible = True
    for name, rule in properties.items():
        if not isinstance(rule, dict):
            compatible = False
            normalized_properties[name] = rule
            continue
        updated = dict(rule)
        if isinstance(updated.get("type"), list) or any(
            key in updated for key in ("$ref", "anyOf", "oneOf", "allOf")
        ):
            compatible = False
        if updated.get("type") == "object":
            updated, child_compatible = normalize_tool_schema_for_provider(updated)
            compatible = compatible and child_compatible
        elif updated.get("type") == "array" and isinstance(updated.get("items"), dict):
            items = dict(updated["items"])
            if items.get("type") == "object":
                items, child_compatible = normalize_tool_schema_for_provider(items)
                compatible = compatible and child_compatible
            updated["items"] = items
        normalized_properties[name] = updated
    normalized["properties"] = normalized_properties
    if normalized.get("additionalProperties") not in (None, False):
        compatible = False
    else:
        normalized["additionalProperties"] = False
    required = normalized.get("required", [])
    if not isinstance(required, list) or set(required) != set(normalized_properties):
        compatible = False
    return normalized, compatible


def _system_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            str(part.get("text", "")) for part in content if isinstance(part, dict)
        )
    return str(content or "")


def _one_system_message(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Send every system instruction as one leading system message.

    Some OpenAI-compatible gateways keep only the first system message and drop
    the rest without an error, including the page context, the turn plan and
    the loop's later corrections. The system texts keep their order among
    themselves, but a correction added mid-turn now sits before the
    conversation rather than after it; every provider reads it, which matters
    more than its position.
    """
    texts = [
        _system_text(message.get("content"))
        for message in messages
        if message.get("role") == "system"
    ]
    if len(texts) <= 1 and (not messages or messages[0].get("role") == "system" or not texts):
        return messages
    rest = [message for message in messages if message.get("role") != "system"]
    return [{"role": "system", "content": "\n\n".join(text for text in texts if text)}, *rest]


AGENT_PROVIDER_REFUSAL = (
    "This agent's AI provider is turned off for agents. "
    "An administrator can allow it under AI Providers."
)


class AssistantProviderError(LakeSpaceException):
    """The provider could not be reached or refused the request.

    ``message`` is safe to surface: it carries a status code and a generic
    reason, never the API key, the request body, or the full response body.
    """

    def __init__(self, message: str) -> None:
        super().__init__(message, status_code=502)


class AgentProviderRefused(AssistantProviderError):
    """An administrator turned the provider off for user agents."""

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.status_code = 403


@dataclass(frozen=True)
class ProviderConfig:
    """Everything needed for one outbound call, resolved fresh per request."""

    provider_id: str
    model: str
    endpoint: str
    api_key: str
    capabilities: ProviderCapabilities = CONSERVATIVE_OPENAI_COMPATIBLE


class ProviderSelection(TypedDict, total=False):
    provider: ProviderConfig


def _plain_status(status: int) -> str:
    """What a failed AI service call means for the person waiting on it."""
    if status in (401, 403):
        return (
            "The AI service did not accept LakeSpace's access key. "
            "An administrator can update it in AI Providers."
        )
    if status == 429:
        return "The AI service is busy right now. Try again in a moment."
    if status == 404:
        return (
            "The AI service does not offer the selected model. "
            "Pick another model or ask an administrator to check AI Providers."
        )
    return "The AI service could not answer right now. Try again in a moment."


class AssistantProviderClient:
    """Calls an OpenAI-compatible ``/chat/completions`` endpoint.

    LakeSpace's AI SQL functions already assume this shape (see
    ``llm_functions.service`` endpoint composition), so the assistant follows
    the same convention rather than inventing a provider abstraction.
    """

    def __init__(
        self,
        timeout_seconds: float = 60.0,
        *,
        max_attempts: int = 3,
        retry_base_seconds: float = 0.25,
        call_timeout_seconds: float = 180.0,
    ) -> None:
        self._timeout = timeout_seconds
        # httpx's timeout bounds each read; a stream that keeps trickling bytes, or
        # stalls after its headers, needs a bound on the whole call as well.
        self._call_timeout = call_timeout_seconds
        self._max_attempts = max(1, max_attempts)
        self._retry_base_seconds = max(0.0, retry_base_seconds)

    @staticmethod
    def _chat_endpoint(endpoint: str) -> str:
        """Normalise a configured endpoint to its chat-completions path.

        Mirrors the composition in ``llm_functions.service`` so a provider
        configured for AI SQL functions also works for the assistant.
        """
        endpoint = endpoint.rstrip("/")
        if endpoint.endswith("/chat/completions"):
            return endpoint
        if endpoint.endswith("/v1"):
            return f"{endpoint}/chat/completions"
        return f"{endpoint}/v1/chat/completions"

    async def resolve(
        self, *, provider_id: str | None = None, model: str | None = None,
        for_agent: bool = False,
    ) -> ProviderConfig:
        """Pick the active provider/model pair.

        Uses the configured default LLM, or the first active keyed provider
        when no default is configured. A caller may
        pin ``provider_id`` and/or ``model`` for one turn (the panel's model
        selector); a provider whose key is unreadable is skipped rather than
        crashing the turn.

        ``model`` is accepted only when it is a registered, active model of the
        chosen provider. An unknown name is rejected here rather than sent
        upstream, so a stale selection fails with a clear message instead of a
        provider-side error.

        ``for_agent`` marks a user agent's turn. A provider whose
        "Agents can use this provider" switch is off is refused for it, even
        when it serves the default model. Astro keeps using the default.
        """
        if provider_id is None and model is None:
            from app.modules.ai_ml.default_model import read_default_model, registered_model

            try:
                preference = await read_default_model()
            except Exception as exc:
                raise AssistantProviderError("Default LLM settings are unavailable") from exc
            if preference.model_id:
                try:
                    selected, _ = await registered_model(preference.model_id, "llm")
                except ValueError as exc:
                    raise AssistantProviderError(
                        "The default LLM is unavailable. Update it under AI Providers."
                    ) from exc
                provider_id, model = selected["provider_id"], selected["name"]
        providers = await ai_service.list_providers()
        refused_for_agents = False
        for provider in providers:
            if not provider.get("is_active", True) or not provider.get("has_api_key"):
                continue
            if provider_id and provider["id"] != provider_id:
                continue
            if for_agent and provider.get("agents_enabled") is False:
                refused_for_agents = True
                continue
            api_key = await ai_service.get_provider_api_key(provider["id"])
            if not api_key:
                continue
            resolved_model = await self._resolve_model(provider["id"], model)
            provider_params = provider.get("default_params") or {}
            capabilities = ProviderCapabilities.from_mapping(
                provider_params.get("capabilities") if isinstance(provider_params, dict) else None,
                base=CONSERVATIVE_OPENAI_COMPATIBLE,
            )
            for model_record in await ai_service.list_models(provider["id"]):
                if model_record.get("name") != resolved_model:
                    continue
                model_params = model_record.get("default_params") or {}
                capabilities = ProviderCapabilities.from_mapping(
                    model_params.get("capabilities") if isinstance(model_params, dict) else None,
                    base=capabilities,
                )
                max_tokens = model_record.get("max_tokens")
                if isinstance(max_tokens, int) and max_tokens > 0:
                    capabilities = ProviderCapabilities.from_mapping(
                        {"context_window": max_tokens}, base=capabilities
                    )
                break
            return ProviderConfig(
                provider_id=provider["id"],
                model=resolved_model,
                endpoint=self._chat_endpoint(provider["endpoint"]),
                api_key=api_key,
                capabilities=capabilities,
            )
        if refused_for_agents:
            raise AgentProviderRefused(AGENT_PROVIDER_REFUSAL)
        if provider_id:
            raise AssistantProviderError(
                "The selected AI provider is not available. "
                "Pick another model or provider in the assistant panel."
            )
        raise AssistantProviderError(
            "LakeSpace has no AI service set up yet. "
            "An administrator can add one in AI Providers."
        )

    async def _resolve_model(self, provider_id: str, requested: str | None) -> str:
        """First active model, or the caller's choice when it is registered.

        A provider that has no registered models falls back to a conservative
        default name; the provider itself then rejects it with a clear error.
        """
        models = await ai_service.list_models(provider_id)
        active = [
            m["name"] for m in models
            if m.get("is_active", True) and m.get("type", "llm") == "llm"
        ]
        if requested:
            if requested not in active:
                raise AssistantProviderError(
                    "The selected model is not available for this provider. "
                    "Pick another model in the assistant panel."
                )
            return requested
        if active:
            return active[0]
        return "gpt-4o-mini"

    @staticmethod
    def _request_body(
        config: ProviderConfig,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        *,
        tool_choice: str | dict[str, Any] | None = None,
        response_format: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        first = messages[0] if messages else {}
        system = first.get("content") if first.get("role") == "system" else None
        body: dict[str, Any] = {"model": config.model, "messages": _one_system_message(messages)}
        if tools and config.capabilities.supports_tools:
            prepared_tools: list[dict[str, Any]] = []
            for tool in tools:
                function = dict(tool.get("function") or {})
                parameters, strict_compatible = normalize_tool_schema_for_provider(
                    function.get("parameters") or {}
                )
                function["parameters"] = parameters
                if config.capabilities.supports_strict_tool_schema and strict_compatible:
                    function["strict"] = True
                prepared_tools.append({**tool, "function": function})
            tools = prepared_tools
            body["tools"] = tools
            if tool_choice is not None and config.capabilities.supports_tool_choice:
                body["tool_choice"] = tool_choice
            if not config.capabilities.supports_parallel_tool_calls:
                body["parallel_tool_calls"] = False
        if response_format is not None and config.capabilities.supports_json_schema:
            body["response_format"] = response_format
        if config.capabilities.supports_prompt_cache_key and isinstance(system, str):
            # The platform and agent prompt is the stable prefix of every call.
            body["prompt_cache_key"] = "lakespace-" + hashlib.sha256(system.encode()).hexdigest()[:32]
        if config.capabilities.reasoning_effort:
            body["reasoning_effort"] = config.capabilities.reasoning_effort
        return body

    @staticmethod
    def _headers(config: ProviderConfig) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {config.api_key}",
            "Content-Type": "application/json",
        }

    @staticmethod
    def _endpoint_error(exc: BlockedEndpointError) -> AssistantProviderError:
        if exc.retryable:
            return AssistantProviderError(
                "LakeSpace could not reach the AI service: its address could not be resolved. "
                "Try again in a moment."
            )
        return AssistantProviderError(
            "This AI service address is not allowed. Use an address on the internet "
            "or your local network."
        )

    async def _validate_endpoint(self, config: ProviderConfig) -> None:
        # The endpoint is a stored config value, not a literal the caller
        # controls, so it is validated here before the request as well as at
        # write time. The guard's transport re-checks every redirect hop, so a
        # provider that redirects to a private address is refused too. Same seam
        # as ``ai_ml.service.test_connection`` (NOVA-107/NOVA-119).
        for attempt in range(self._max_attempts):
            try:
                resolve_and_validate_url(config.endpoint, allow_private_network=True)
                return
            except BlockedEndpointError as exc:
                if exc.retryable and attempt + 1 < self._max_attempts:
                    logger.info(
                        "Retrying assistant provider DNS resolution (provider=%s attempt=%s)",
                        config.provider_id,
                        attempt + 2,
                    )
                    await self._backoff(attempt)
                    continue
                if exc.retryable:
                    logger.warning(
                        "Assistant provider hostname could not be resolved (provider=%s)",
                        config.provider_id,
                    )
                else:
                    logger.warning(
                        "Blocked assistant call to a non-public provider endpoint (provider=%s)",
                        config.provider_id,
                    )
                raise self._endpoint_error(exc) from None

    def _raise_for_status(self, response: httpx.Response, config: ProviderConfig) -> None:
        if response.status_code >= 400:
            # The status is safe; the body may echo the request, so it is not
            # put in the message (it goes to the debug log only, key-free).
            logger.warning(
                "Assistant provider call returned HTTP %s (provider=%s)",
                response.status_code,
                config.provider_id,
            )
            raise AssistantProviderError(_plain_status(response.status_code))

    async def _backoff(self, attempt: int, response: httpx.Response | None = None) -> None:
        """Bound retry delay without exposing provider response content."""
        allowance = _retry_allowance.get()
        if allowance is not None and not allowance():
            raise AssistantProviderError("This turn exhausted its recovery allowance.")
        delay = min(self._retry_base_seconds * (2**attempt), 2.0)
        if response is not None:
            retry_after = response.headers.get("retry-after")
            if retry_after:
                with suppress(ValueError):
                    delay = min(max(float(retry_after), 0.0), 5.0)
        if delay:
            await asyncio.sleep(delay)

    async def complete(
        self,
        *,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        provider: ProviderConfig | None = None,
        tool_choice: str | dict[str, Any] | None = None,
        response_format: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """One non-streaming chat-completions call. Returns the assistant message.

        ``messages`` must already contain only content that is safe to send:
        redacted SQL, no credentials. This method does not redact — the caller
        owns context construction.
        """
        provider_started(messages, {"tools": tools, "response_format": response_format})
        config = provider or await self.resolve()
        body = self._request_body(
            config,
            messages,
            tools,
            tool_choice=tool_choice,
            response_format=response_format,
        )
        await self._validate_endpoint(config)

        response: httpx.Response | None = None
        for attempt in range(self._max_attempts):
            try:
                async with (
                    guarded_async_client(
                        timeout=self._timeout,
                        allow_private_network=True,
                        loopback_host=settings.AI_PROVIDER_LOOPBACK_HOST,
                    ) as client,
                    observe_http_dispatches(client),
                ):
                    try:
                        response = await asyncio.wait_for(
                            client.post(config.endpoint, headers=self._headers(config), json=body),
                            self._call_timeout,
                        )
                    except TimeoutError:
                        raise httpx.ReadTimeout(
                            "AI provider call exceeded its time limit"
                        ) from None
            except BlockedEndpointError as exc:
                # A redirect hop was refused by the guarded transport.
                measured = current_measurements()
                if measured is not None:
                    measured.unavailable_provider("blocked_transport_unmeasured")
                if exc.retryable and attempt + 1 < self._max_attempts:
                    await self._backoff(attempt)
                    continue
                logger.warning(
                    "Blocked assistant call redirect or resolution (provider=%s)",
                    config.provider_id,
                )
                raise self._endpoint_error(exc) from None
            except httpx.HTTPError as exc:
                if attempt + 1 < self._max_attempts:
                    logger.info(
                        "Retrying assistant provider transport failure (provider=%s attempt=%s)",
                        config.provider_id,
                        attempt + 2,
                    )
                    await self._backoff(attempt)
                    continue
                # ``str(exc)`` can carry the URL, never the key or the body.
                raise AssistantProviderError(
                    f"AI provider request failed: {type(exc).__name__}"
                ) from exc

            if response.status_code in _RETRYABLE_STATUS_CODES and attempt + 1 < self._max_attempts:
                logger.info(
                    "Retrying assistant provider HTTP %s (provider=%s attempt=%s)",
                    response.status_code,
                    config.provider_id,
                    attempt + 2,
                )
                await self._backoff(attempt, response)
                continue
            self._raise_for_status(response, config)
            break

        if response is None:  # Defensive; the loop either assigns or raises.
            raise AssistantProviderError("AI provider request failed")

        try:
            payload = response.json()
            message = dict(payload["choices"][0]["message"])
            # Nested model calls (for example semantic SQL generation) use
            # ``complete`` rather than the streaming accumulator. Preserve
            # usage on the returned message so the enclosing agent run can
            # account for every provider call, not only the final response.
            if isinstance(payload.get("usage"), dict):
                message["usage"] = payload["usage"]
            provider_response(message)
            return message
        except (ValueError, KeyError, IndexError, TypeError) as exc:
            raise AssistantProviderError(
                "AI provider returned an unexpected response shape"
            ) from exc

    async def stream(
        self,
        *,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        provider: ProviderConfig | None = None,
        tool_choice: str | dict[str, Any] | None = None,
    ) -> AsyncIterator[tuple[str, Any]]:
        """One streaming chat-completions call.

        Yields ``("delta", text)`` for each content fragment as it arrives and
        ``("reasoning", text)`` for each fragment of a reasoning summary the
        provider streams (none for providers that send no reasoning), then
        exactly one ``("message", dict)`` with the assembled assistant message
        (the same shape ``complete`` returns). Tool calls are accumulated from
        their fragmented deltas and only surfaced in that final message, because
        a tool call is not actionable until its arguments are complete.

        Raises ``AssistantProviderError`` for any transport or status failure;
        the caller maps that to an ``error`` frame.
        """
        provider_started(messages, {"tools": tools})
        config = provider or await self.resolve()
        body = self._request_body(config, messages, tools, tool_choice=tool_choice)
        body["stream"] = True
        # Ask the provider to report token usage on the final chunk. Without
        # this, OpenAI-compatible streamers omit `usage` entirely, and Studio
        # Observability has nothing to total. Providers that ignore the option
        # simply send no usage, which the accumulator tolerates.
        body["stream_options"] = {"include_usage": True}
        await self._validate_endpoint(config)

        for attempt in range(self._max_attempts):
            accumulator = StreamAccumulator()
            emitted_delta = False
            response: httpx.Response | None = None
            try:
                async with (
                    guarded_async_client(
                        timeout=self._timeout,
                        allow_private_network=True,
                        loopback_host=settings.AI_PROVIDER_LOOPBACK_HOST,
                    ) as client,
                    observe_http_dispatches(client),
                    client.stream(
                        "POST",
                        config.endpoint,
                        headers=self._headers(config),
                        json=body,
                    ) as response,
                ):
                    if (
                        response.status_code in _RETRYABLE_STATUS_CODES
                        and attempt + 1 < self._max_attempts
                    ):
                        await self._backoff(attempt, response)
                        continue
                    self._raise_for_status(response, config)
                    async for line in _lines_until(
                        response, time.monotonic() + self._call_timeout
                    ):
                        payload = parse_sse_data_line(line)
                        if payload is None:
                            continue
                        delta = accumulator.feed(payload)
                        if delta.reasoning:
                            emitted_delta = True
                            yield ("reasoning", delta.reasoning)
                        if delta.text:
                            emitted_delta = True
                            yield ("delta", delta.text)
            except BlockedEndpointError as exc:
                measured = current_measurements()
                if measured is not None:
                    measured.unavailable_provider("blocked_transport_unmeasured")
                if exc.retryable and not emitted_delta and attempt + 1 < self._max_attempts:
                    await self._backoff(attempt, response)
                    continue
                logger.warning(
                    "Blocked assistant call redirect or resolution (provider=%s)",
                    config.provider_id,
                )
                raise self._endpoint_error(exc) from None
            except httpx.HTTPError as exc:
                # Retrying after a visible delta would duplicate user-visible
                # text. Fail that run and let the caller persist the partial
                # trace instead. Handshake/transport failures are safe to retry.
                if not emitted_delta and attempt + 1 < self._max_attempts:
                    await self._backoff(attempt, response)
                    continue
                raise AssistantProviderError(
                    f"AI provider request failed: {type(exc).__name__}"
                ) from exc

            message = accumulator.message()
            provider_response(message)
            yield ("message", message)
            return


async def _lines_until(response: httpx.Response, deadline: float) -> AsyncIterator[str]:
    """The stream's lines, ending in a timeout once the call's deadline passes."""
    lines = response.aiter_lines().__aiter__()
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise httpx.ReadTimeout("AI provider stream exceeded its time limit")
        try:
            line = await asyncio.wait_for(lines.__anext__(), remaining)
        except StopAsyncIteration:
            return
        except TimeoutError:
            raise httpx.ReadTimeout("AI provider stream exceeded its time limit") from None
        yield line


assistant_provider = AssistantProviderClient()
