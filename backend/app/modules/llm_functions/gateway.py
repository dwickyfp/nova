"""Internal LLM gateway for the ``AI_*`` SQL functions.

StarRocks' ``ai_query()`` sends an OpenAI-style chat request to the endpoint in
the function body, with the body's ``api_key`` as a bearer token. Pointing that
at LakeSpace instead of the provider keeps the provider's key out of the engine: the
function body carries only a token that names one alias, and this gateway adds
the real key. It is also the only place the token usage of ``AI_*`` is visible.

The engine does not forward who ran the SQL, so usage is recorded per function
and alias, not per user.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import hmac
import logging
import time
from dataclasses import dataclass
from typing import Any

import httpx
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app.common.metadata_actors import metadata_scope, service_actor
from app.common.ssrf_guard import BlockedEndpointError, guarded_async_client
from app.core.config import settings
from app.core.metadata_db import MetadataOutcomeUnknown
from app.modules.ai_ml.service import ai_service
from app.modules.llm_functions.metadata_repository import LLMUsageMetadataRepository
from app.observability.metrics import LLM_FUNCTION_REQUESTS, LLM_FUNCTION_TOKENS

logger = logging.getLogger(__name__)
router = APIRouter()

GATEWAY_PATH = "/api/v1/internal/llm/chat/completions"
TOKEN_PREFIX = "nvf1"
#: Request fields a function body may set. ``model`` is not among them: the
#: alias decides the model, so a token cannot be used to reach another one.
FORWARDED_PARAMETERS = ("temperature", "max_tokens", "top_p")
_RESOLUTION_TTL_SECONDS = 30.0

#: The SERVICE actor that appends gateway usage totals.
USAGE_WRITER = service_actor("llm_gateway")


def alias_token(alias_id: str) -> str:
    """The bearer token a function body presents for ``alias_id``.

    It is an HMAC over the alias id, so it needs no storage, cannot be turned
    into a token for another alias, and stops working when the alias is deleted
    or ``SECRET_KEY`` is rotated. It is worthless against the provider.
    """
    return f"{TOKEN_PREFIX}.{alias_id}.{_signature(alias_id)}"


def alias_from_token(token: str) -> str | None:
    prefix, _, rest = token.partition(".")
    alias_id, _, signature = rest.rpartition(".")
    if prefix != TOKEN_PREFIX or not alias_id or not signature:
        return None
    return alias_id if hmac.compare_digest(signature, _signature(alias_id)) else None


def _signature(alias_id: str) -> str:
    key = settings.SECRET_KEY.encode()
    return hmac.new(key, b"lakespace-llm-function:" + alias_id.encode(), hashlib.sha256).hexdigest()


def gateway_endpoint() -> str:
    return settings.LLM_GATEWAY_URL.rstrip("/") + GATEWAY_PATH


def provider_endpoint(base: str) -> str:
    base = base.rstrip("/")
    if base.endswith("/chat/completions"):
        return base
    return f"{base}/chat/completions" if base.endswith("/v1") else f"{base}/v1/chat/completions"


@dataclass(frozen=True)
class Resolution:
    function_name: str
    alias_name: str
    model_name: str
    endpoint: str
    api_key: str


SQL_FUNCTIONS_REFUSAL = (
    "This AI provider is turned off for SQL AI functions. "
    "An administrator can allow it under AI Providers."
)


async def _audit_sql_function_refusal(alias: dict[str, Any], provider_id: str) -> None:
    from app.common.audit import write_audit_log

    try:
        await write_audit_log(
            event_type="AI_FUNCTION", user_name="lakespace-ai", action="INVOKE",
            object_type="AI_PROVIDER", object_name=provider_id[:128], status="REFUSED",
            error_message=f"sql_functions_disabled:{str(alias.get('alias_name', ''))[:64]}",
            decision="deny",
        )
    except Exception:  # noqa: BLE001 - an audit outage must not hide the refusal
        logger.warning("AI function refusal audit write failed", exc_info=True)


class GatewayRefusal(Exception):
    def __init__(self, status_code: int, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.message = message


class UsageMeter:
    """Token usage summed in memory and written in batches.

    One ``AI_*`` call per row would otherwise mean one metadata write per row.
    """

    def __init__(self) -> None:
        self._totals: dict[tuple[str, str, str, str], list[int]] = {}

    def record(
        self, resolved: Resolution, status: str, usage: dict[str, Any] | None, duration_ms: int
    ) -> None:
        usage = usage if isinstance(usage, dict) else {}
        prompt, completion = _tokens(usage.get("prompt_tokens")), _tokens(
            usage.get("completion_tokens")
        )
        total = _tokens(usage.get("total_tokens")) or prompt + completion
        key = (resolved.function_name, resolved.alias_name, resolved.model_name, status)
        totals = self._totals.setdefault(key, [0, 0, 0, 0, 0])
        for index, value in enumerate((1, prompt, completion, total, duration_ms)):
            totals[index] += value
        LLM_FUNCTION_REQUESTS.labels(function=resolved.function_name, status=status).inc()
        for kind, value in (("prompt", prompt), ("completion", completion)):
            if value:
                LLM_FUNCTION_TOKENS.labels(function=resolved.function_name, kind=kind).inc(value)

    async def flush(self) -> int:
        """Write and clear the pending totals. Returns the rows written."""
        pending, self._totals = self._totals, {}
        if not pending:
            return 0
        rows: list[tuple[str, str | None, str | None, str, int, int, int, int, int]] = [
            (*key, totals[0], totals[1], totals[2], totals[3], totals[4])
            for key, totals in pending.items()
        ]
        try:
            async with metadata_scope(USAGE_WRITER) as connection:
                await LLMUsageMetadataRepository(connection, USAGE_WRITER).record(rows)
        except MetadataOutcomeUnknown:
            # The append may have committed; re-adding the totals could count
            # them twice. Usage is metering, so the batch is dropped and logged.
            logger.warning("AI function usage batch outcome unknown; not re-sent")
            raise
        except Exception:
            # Nothing was written: keep the totals for the next flush.
            for key, totals in pending.items():
                merged = self._totals.setdefault(key, [0, 0, 0, 0, 0])
                for index, value in enumerate(totals):
                    merged[index] += value
            raise
        return len(rows)

    async def run(self, stop: asyncio.Event) -> None:
        """Flush on an interval until ``stop`` is set, then once more."""
        while not stop.is_set():
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(stop.wait(), timeout=settings.LLM_USAGE_FLUSH_SECONDS)
            try:
                await self.flush()
            except Exception as exc:
                logger.warning("Could not record AI function usage: %s", type(exc).__name__)


def _tokens(value: Any) -> int:
    return value if type(value) is int and value >= 0 else 0


class LLMGateway:
    def __init__(self) -> None:
        self.meter = UsageMeter()
        self._resolved: dict[str, tuple[float, Resolution]] = {}
        self._slots: asyncio.Semaphore | None = None

    async def ensure_schema(self) -> None:
        """No-op: usage storage is created by the metadata migrator, not at startup."""

    def forget(self, alias_id: str | None = None) -> None:
        """Drop cached alias resolutions after an alias or provider changes."""
        if alias_id is None:
            self._resolved.clear()
        else:
            self._resolved.pop(alias_id, None)

    async def resolve(self, alias_id: str) -> Resolution:
        cached = self._resolved.get(alias_id)
        if cached and cached[0] > time.monotonic():
            return cached[1]
        from app.modules.llm_functions.service import UDF_TEMPLATES, llm_function_service

        alias = await llm_function_service.get_alias(alias_id)
        if not alias or not alias.get("is_active", True):
            raise GatewayRefusal(401, "Unknown AI function token")
        template = UDF_TEMPLATES.get(alias["function_type"])
        provider = await ai_service.get_provider(alias["provider_id"])
        if not template or not provider or not provider.get("is_active", True):
            raise GatewayRefusal(503, "AI function provider is unavailable")
        if provider.get("sql_functions_enabled") is False:
            await _audit_sql_function_refusal(alias, provider["id"])
            raise GatewayRefusal(403, SQL_FUNCTIONS_REFUSAL)
        model = await ai_service.get_model(alias["model_id"]) if alias.get("model_id") else None
        api_key = await ai_service.get_provider_api_key(alias["provider_id"])
        if not api_key or not provider.get("endpoint"):
            raise GatewayRefusal(503, "AI function provider is unavailable")
        resolved = Resolution(
            function_name=template["function_name"],
            alias_name=alias["alias_name"],
            model_name=alias.get("model_name") or (model["name"] if model else "gpt-4o-mini"),
            endpoint=provider_endpoint(provider["endpoint"]),
            api_key=api_key,
        )
        self._resolved[alias_id] = (time.monotonic() + _RESOLUTION_TTL_SECONDS, resolved)
        return resolved

    async def complete(self, token: str, body: Any) -> tuple[int, dict]:
        alias_id = alias_from_token(token)
        if alias_id is None:
            raise GatewayRefusal(401, "Unknown AI function token")
        if not isinstance(body, dict) or not isinstance(body.get("messages"), list):
            raise GatewayRefusal(400, "Expected a chat completion request")
        resolved = await self.resolve(alias_id)
        payload = {"model": resolved.model_name, "messages": body["messages"]}
        payload.update({name: body[name] for name in FORWARDED_PARAMETERS if name in body})
        return 200, await self.send(resolved, payload)

    async def send(self, resolved: Resolution, payload: dict[str, Any]) -> dict:
        """Send one chat completion to the alias's provider and return its answer.

        Every call shares the gateway's concurrency slots and timeout and is
        metered under the alias. A provider failure is a :class:`GatewayRefusal`
        that names only the kind of failure.
        """
        if self._slots is None:
            self._slots = asyncio.Semaphore(settings.LLM_GATEWAY_MAX_CONCURRENCY)
        started = time.monotonic()
        status, content = "error", None
        try:
            timeout = settings.LLM_GATEWAY_TIMEOUT_SECONDS
            async with self._slots, guarded_async_client(
                timeout=timeout,
                allow_private_network=True,
                loopback_host=settings.AI_PROVIDER_LOOPBACK_HOST,
            ) as client:
                response = await client.post(
                    resolved.endpoint,
                    headers={"Authorization": f"Bearer {resolved.api_key}"},
                    json=payload,
                )
            if response.status_code != 200:
                raise GatewayRefusal(
                    response.status_code if response.status_code in {408, 429} else 502,
                    f"AI provider answered {response.status_code}",
                )
            content = response.json()
            if not isinstance(content, dict):
                raise ValueError("unexpected provider response")
            status = "success"
            return content
        except GatewayRefusal:
            raise
        except (BlockedEndpointError, httpx.HTTPError, ValueError) as exc:
            # The provider's message can echo the request or the key; only the
            # kind of failure leaves this process.
            logger.warning("AI function provider request failed: %s", type(exc).__name__)
            raise GatewayRefusal(502, "AI provider request failed") from exc
        finally:
            self.meter.record(
                resolved,
                status,
                content.get("usage") if content else None,
                int((time.monotonic() - started) * 1000),
            )


llm_gateway = LLMGateway()


@router.post("/chat/completions", include_in_schema=False)
async def chat_completions(request: Request) -> JSONResponse:
    scheme, _, token = request.headers.get("Authorization", "").partition(" ")
    try:
        if scheme.lower() != "bearer":
            raise GatewayRefusal(401, "Unknown AI function token")
        try:
            body = await request.json()
        except ValueError:
            raise GatewayRefusal(400, "Expected a chat completion request") from None
        status_code, content = await llm_gateway.complete(token.strip(), body)
    except GatewayRefusal as refusal:
        return JSONResponse(
            status_code=refusal.status_code,
            content={"error": {"message": refusal.message, "type": "lakespace_gateway_error"}},
        )
    return JSONResponse(status_code=status_code, content=content)
