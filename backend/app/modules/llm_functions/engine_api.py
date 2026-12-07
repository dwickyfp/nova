"""The internal API that answers the LakeSpace gateway's AI functions (W5 R9).

What: ``POST /api/v1/internal/llm/functions/{function_type}`` takes one batch
of rows of ``AI_COMPLETE``, ``AI_SENTIMENT``, ``AI_CLASSIFY``,
``AI_SUMMARIZE``, ``AI_EXTRACT``, ``AI_TRANSLATE`` or ``AI_FILTER``, with the
user, active role and query ID of the statement that called it, and answers
one value per row with the tokens spent.

Why: on StarRocks the functions were global UDFs that reached the provider
from the engine with a token in the function body, and the engine never said
who ran the SQL. The gateway now asks this service instead. The provider
configuration administrators choose in LakeStudio (the function's selected
alias, its model, prompt and parameters), the provider key and the usage
metering stay here; the engine holds only this API's address and the
internal service token, and bounds each statement's rows, tokens, requests
in flight and time itself.

How: the caller is the gateway, checked like every internal endpoint (a
loopback or trusted peer, and the internal token, here presented in
``X-LakeSpace-Internal-Token``). The rows are rendered into the same prompts
as the StarRocks function bodies (the alias's own system prompt when it has
one), sent through :meth:`LLMGateway.send` so they share its concurrency
slots, timeout and metering, and answered in order. A function without a
selected alias is ``404``. A function whose alias, model or provider an
administrator turned off is ``403`` with that reason, which the gateway
repeats to the SQL caller: turning one off is absolute, so the three are
read for every batch rather than from the gateway's resolution cache. Any
other refusal keeps its own status and fixed message. A provider failure
fails the whole batch; no row is answered with a guess. Every batch,
answered or refused, is an audit event under the caller (``AI_FUNCTION``)
with the function, the row count and the statement's query ID, never a row,
an answer or the provider's reply.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from app.common.audit import write_audit_log
from app.common.metadata_actors import metadata_scope
from app.modules.ai_ml.repository import AIRegistryRepository
from app.modules.ai_ml.service import REGISTRY_READER
from app.modules.llm_functions.gateway import (
    FORWARDED_PARAMETERS,
    SQL_FUNCTIONS_REFUSAL,
    GatewayRefusal,
    Resolution,
    llm_gateway,
)
from app.modules.llm_functions.repository import ModelAliasRepository
from app.modules.ml_engine.internal_auth import check_internal_caller

logger = logging.getLogger(__name__)
router = APIRouter()

#: The header the gateway presents the internal service token in.
TOKEN_HEADER = "X-LakeSpace-Internal-Token"
#: Rows in one request; the gateway sends at most 256.
MAX_ROWS = 256
#: Characters in one argument.
MAX_ARGUMENT_CHARS = 100_000

#: Each function's arguments, in order. The first is the text the prompt is
#: about; the others fill the prompt's placeholders of the same name.
ARGUMENTS: dict[str, tuple[str, ...]] = {
    "complete": ("prompt",),
    "sentiment": ("txt",),
    "classify": ("txt", "categories"),
    "summarize": ("txt",),
    "extract": ("txt", "json_schema"),
    "translate": ("txt", "target_lang"),
    "filter": ("txt", "criteria"),
}


class FunctionRows(BaseModel):
    """One batch: the caller and the rows' arguments."""

    model_config = ConfigDict(extra="forbid")

    user: str = Field(min_length=1, max_length=256)
    role: str = Field(min_length=1, max_length=256)
    query_id: str = Field(min_length=1, max_length=128)
    rows: list[list[str]] = Field(min_length=1, max_length=MAX_ROWS)


def require_gateway_caller(request: Request) -> None:
    """The internal-channel gates, with the token the gateway presents."""
    check_internal_caller(request, request.headers.get(TOKEN_HEADER, ""))


def render_prompt(function_type: str, system_prompt: str | None, args: list[str]) -> str:
    """The prompt for one row, as the StarRocks function body built it.

    Arguments are inserted with plain replacement, never formatting, so a row
    that holds braces is sent as written.
    """
    from app.modules.llm_functions.service import UDF_TEMPLATES

    values = dict(zip(ARGUMENTS[function_type], args, strict=True))
    text = args[0]
    if system_prompt:
        # The alias's own prompt, followed by the arguments the same way
        # ``_body_with_prompt`` concatenates them.
        if function_type == "classify":
            return f"{system_prompt}{values['categories']}]: {text}"
        if function_type == "extract":
            return (
                f"{system_prompt}{values['json_schema']}. Reply with ONLY the JSON.\n\nText: {text}"
            )
        if function_type == "translate":
            return (
                f"{system_prompt}{values['target_lang']}. Reply with ONLY the translation."
                f"\n\nText: {text}"
            )
        if function_type == "filter":
            return f"{system_prompt}{values['criteria']}\n\nText: {text}"
        return f"{system_prompt}{text}"
    prompt = UDF_TEMPLATES[function_type]["system_prompt"]
    for name in ARGUMENTS[function_type][1:]:
        prompt = prompt.replace("{" + name + "}", values[name])
    return prompt + text


def _parameters(raw: Any) -> dict[str, Any]:
    if isinstance(raw, str) and raw.strip():
        try:
            raw = json.loads(raw)
        except ValueError:
            return {}
    if not isinstance(raw, dict):
        return {}
    return {name: raw[name] for name in FORWARDED_PARAMETERS if name in raw}


def _answer(content: dict) -> str | None:
    choices = content.get("choices")
    if not isinstance(choices, list) or not choices:
        return None
    message = choices[0].get("message") if isinstance(choices[0], dict) else None
    text = message.get("content") if isinstance(message, dict) else None
    return text if isinstance(text, str) else None


def _tokens(content: dict) -> int:
    usage = content.get("usage")
    if not isinstance(usage, dict):
        return 0

    def count(name: str) -> int:
        value = usage.get(name)
        return value if type(value) is int and value >= 0 else 0

    return count("total_tokens") or count("prompt_tokens") + count("completion_tokens")


def _refusal(status_code: int, message: str) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content={"error": {"message": message, "type": "lakespace_ai_function_error"}},
    )


#: Why a function cannot be answered, as (status, message). The message names
#: the configuration, never a row.
NOT_CONFIGURED = (404, "The AI function has no model configured")
NOT_SET_UP = (404, "The AI function's provider has no endpoint or key")
ALIAS_OFF = (403, "The AI function's model alias is turned off")
MODEL_OFF = (403, "The AI function's model is turned off")
PROVIDER_OFF = (403, "The AI function's provider is turned off")
SQL_FUNCTIONS_OFF = (403, SQL_FUNCTIONS_REFUSAL)


def _live(row: dict[str, Any] | None) -> bool | None:
    """``None`` for a missing or deleted row, else whether it is turned on."""
    if row is None or row.get("is_deleted"):
        return None
    return row.get("is_active") is not False


async def selected_function_alias(
    function_type: str,
) -> tuple[dict[str, Any] | None, tuple[int, str] | None]:
    """The function's selected alias, or why it cannot be answered.

    The alias, its model and its provider are read together, fresh for each
    batch, so a provider an administrator turns off, or keeps away from SQL AI
    functions, refuses the next batch.
    """
    async with metadata_scope(REGISTRY_READER, read_only=True) as connection:
        alias = await ModelAliasRepository(connection).selected_alias(function_type)
        if not alias:
            return None, NOT_CONFIGURED
        if alias.get("is_active") is False:
            return None, ALIAS_OFF
        registry = AIRegistryRepository(connection)
        provider_row = await registry.provider(str(alias["provider_id"]))
        provider = _live(provider_row)
        model = (
            _live(await registry.model(str(alias["model_id"]))) if alias.get("model_id") else True
        )
    if provider is None or model is None:
        return None, NOT_CONFIGURED
    if not provider:
        return None, PROVIDER_OFF
    if not model:
        return None, MODEL_OFF
    if provider_row is not None and provider_row.get("sql_functions_enabled") is False:
        return None, SQL_FUNCTIONS_OFF
    return alias, None


async def _audit(
    function_type: str,
    batch: FunctionRows,
    *,
    status: str,
    started: float,
    error: str | None = None,
) -> None:
    """One redacted audit event for a batch: who, which function, how many rows.

    The statement's query ID is recorded as the engine query; no argument,
    answer or provider reply is written.
    """
    try:
        await write_audit_log(
            event_type="AI_FUNCTION",
            user_name=batch.user,
            active_role=batch.role,
            action="EXECUTE",
            object_type="AI_FUNCTION",
            object_name=f"AI_{function_type.upper()}",
            status=status,
            error_message=error,
            duration_ms=int((time.monotonic() - started) * 1000),
            rows_affected=len(batch.rows),
            engine_query_ids=[batch.query_id],
        )
    except Exception as exc:
        logger.warning("Could not audit AI function %s: %s", function_type, type(exc).__name__)


@router.post(
    "/functions/{function_type}",
    include_in_schema=False,
    dependencies=[Depends(require_gateway_caller)],
)
async def answer_rows(function_type: str, batch: FunctionRows) -> JSONResponse:
    """Answer one batch of an AI function's rows for the gateway."""
    started = time.monotonic()
    arguments = ARGUMENTS.get(function_type)
    if arguments is None:
        return _refusal(404, "Unknown AI function")

    async def refuse(status_code: int, message: str, status: str = "DENIED") -> JSONResponse:
        await _audit(function_type, batch, status=status, started=started, error=message)
        return _refusal(status_code, message)

    if any(len(row) != len(arguments) for row in batch.rows):
        return await refuse(422, f"Each row takes {len(arguments)} arguments")
    if any(len(value) > MAX_ARGUMENT_CHARS for row in batch.rows for value in row):
        return await refuse(413, "An argument is too long")
    alias, unavailable = await selected_function_alias(function_type)
    if alias is None:
        return await refuse(*(unavailable or NOT_CONFIGURED))
    try:
        resolved: Resolution = await llm_gateway.resolve(str(alias["id"]))
    except GatewayRefusal as refusal:
        # The resolution speaks the StarRocks gateway's language: 401 is an
        # alias that no longer resolves, 503 a provider without an endpoint
        # or key. Anything else keeps its status and fixed message.
        if refusal.status_code == 401:
            return await refuse(*NOT_CONFIGURED)
        if refusal.status_code == 503:
            return await refuse(*NOT_SET_UP)
        return await refuse(refusal.status_code, refusal.message)
    parameters = _parameters(alias.get("default_params"))
    system_prompt = alias.get("system_prompt") or None

    async def one(row: list[str]) -> dict:
        payload = {
            "model": resolved.model_name,
            "messages": [
                {"role": "user", "content": render_prompt(function_type, system_prompt, row)}
            ],
            **parameters,
        }
        return await llm_gateway.send(resolved, payload)

    # A failed row cancels the rest of the batch: nothing more is spent on a
    # statement that is going to fail.
    refused: GatewayRefusal | None = None
    try:
        async with asyncio.TaskGroup() as group:
            tasks = [group.create_task(one(row)) for row in batch.rows]
    except* GatewayRefusal as failures:
        first = failures.exceptions[0]
        refused = first if isinstance(first, GatewayRefusal) else None
    if refused is not None:
        logger.warning(
            "AI function %s refused for user=%s role=%s query_id=%s: %s",
            function_type,
            batch.user,
            batch.role,
            batch.query_id,
            refused.status_code,
        )
        status_code = 429 if refused.status_code in {408, 429} else 502
        # The refusal's message names only the kind of failure, never a row.
        return await refuse(status_code, refused.message, "FAILED")
    answers = [task.result() for task in tasks]
    await _audit(function_type, batch, status="SUCCESS", started=started)
    return JSONResponse(
        content={
            "results": [_answer(content) for content in answers],
            "usage": {"total_tokens": sum(_tokens(content) for content in answers)},
        }
    )
