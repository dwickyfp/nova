"""AI Provider Management API router — provider and model CRUD endpoints.

Endpoints under /api/v1/ai:
  GET    /providers                  → list all providers
  POST   /providers                 → create provider (admin)
  DELETE /providers/{id}            → delete provider (admin, cascades models)
  PUT    /providers/{id}            → update provider (admin)
  GET    /providers/{id}/models     → list models for provider
  POST   /providers/{id}/models     → create model
  DELETE /models/{id}               → delete model
  PUT    /providers/{id}/api-key    → update provider API key (admin)
  GET    /web-search                → whether the Tavily web-search key is set
  PUT    /web-search/api-key        → store the Tavily API key, write-only (admin)
  DELETE /web-search/api-key        → remove the Tavily API key (admin)

Provider records are **system configuration**: the stored ``endpoint`` is later
called server-side by ``test_connection`` and by the assistant. The write routes
are therefore gated to the repo's existing admin role set, and the endpoint is
validated through ``app.common.ssrf_guard`` at store time so a private/loopback/
link-local target cannot be persisted in the first place (NOVA-119). The
per-request guard remains the authoritative check.
"""

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app.common import roles
from app.common.audit import write_audit_log
from app.common.metadata_actors import session_actor
from app.common.ssrf_guard import BlockedEndpointError, resolve_and_validate_url
from app.core.deps import get_current_user
from app.core.exceptions import LakeSpaceException
from app.core.metadata_scope import actor_for, metadata_transaction
from app.core.role_gates import require_active_role
from app.modules.ai_ml import stage_embedding
from app.modules.ai_ml.default_model import (
    DefaultModelSettings,
    read_default_model,
    save_default_model,
)
from app.modules.ai_ml.schemas import (
    AIModelCreate,
    AIModelListResponse,
    AIModelResponse,
    AIModelUpdate,
    AIProviderCreate,
    AIProviderListResponse,
    AIProviderResponse,
    AIProviderUpdate,
    TestConnectionRequest,
    TestConnectionResponse,
)
from app.modules.ai_ml.service import ai_service
from app.modules.ai_ml.web_search_settings import (
    TavilyKeyRequest,
    WebSearchStatus,
    clean_tavily_key,
    clear_tavily_api_key,
    save_tavily_api_key,
    web_search_status,
)
from app.modules.users.router import ADMIN_ROLES

router = APIRouter()

# Provider config is system config. Reused, not re-declared, from the repo's
# admin role set (same list ``/users``, monitoring and task orchestration use).
require_admin = Depends(require_active_role(*ADMIN_ROLES))

# Read routes still require only authentication. Built once so routes use a
# module-level dependency instead of calling ``Depends(...)`` in argument
# defaults (ruff B008), matching the admin surface.
require_user = Depends(get_current_user)


def _validate_provider_endpoint(endpoint: str) -> None:
    """Reject a link-local, metadata or malformed endpoint before it is stored.

    Provider writes are admin-only, so a model served on localhost or the
    private network is accepted. The message is fixed and carries no resolved
    address, matching the wording in ``ai_ml.service.test_connection``
    (NOVA-107).
    """
    try:
        resolve_and_validate_url(endpoint, allow_private_network=True)
    except BlockedEndpointError:
        raise HTTPException(
            status_code=400,
            detail=(
                "Endpoint is not allowed: use an http(s) URL on the internet "
                "or your local network"
            ),
        ) from None


# ── Providers ──────────────────────────────────────────────────


@router.get("/default-model", response_model=DefaultModelSettings)
async def get_default_model(user: dict = require_user):
    return await read_default_model(actor_for(user))


@router.put("/default-model", response_model=DefaultModelSettings)
async def update_default_model(body: DefaultModelSettings, user: dict = require_admin):
    actor = actor_for(user)
    try:
        # The setting and its success audit commit together.
        async with metadata_transaction(actor):
            result = await save_default_model(body, actor)
            await write_audit_log(
                event_type="AI_PROVIDER", user_name=user["username"], action="UPDATE",
                object_type="DEFAULT_MODEL", object_name=body.model_id or "automatic",
                status="SUCCESS", session_id=user.get("session_id"),
                active_role=user.get("active_role"),
                security_context_version=actor.security_context_version,
            )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    return result


@router.get("/web-search", response_model=WebSearchStatus)
async def get_web_search(user: dict = require_user):
    """Whether Studio web search has a Tavily key. The key itself is never returned."""
    return await web_search_status(actor_for(user))


@router.put("/web-search/api-key", response_model=WebSearchStatus)
async def update_web_search_key(body: TavilyKeyRequest, user: dict = require_admin):
    """Store the Tavily API key encrypted. Write-only: the response carries status only."""
    from app.common.crypto import EncryptionError

    api_key = clean_tavily_key(body.api_key)
    if api_key is None:
        raise HTTPException(status_code=400, detail="Enter a valid Tavily API key.")
    actor = actor_for(user)
    try:
        async with metadata_transaction(actor):
            result = await save_tavily_api_key(api_key, actor)
            await write_audit_log(
                event_type="AI_PROVIDER", user_name=user["username"], action="UPDATE",
                object_type="WEB_SEARCH_KEY", object_name="tavily", status="SUCCESS",
                session_id=user.get("session_id"), active_role=user.get("active_role"),
                security_context_version=actor.security_context_version,
            )
    except EncryptionError:
        raise HTTPException(
            status_code=500, detail="The key could not be stored securely."
        ) from None
    return result


@router.delete("/web-search/api-key", response_model=WebSearchStatus)
async def delete_web_search_key(user: dict = require_admin):
    """Remove the Tavily API key; agents then report that web search is not configured."""
    actor = actor_for(user)
    async with metadata_transaction(actor):
        result = await clear_tavily_api_key(actor)
        await write_audit_log(
            event_type="AI_PROVIDER", user_name=user["username"], action="DELETE",
            object_type="WEB_SEARCH_KEY", object_name="tavily", status="SUCCESS",
            session_id=user.get("session_id"), active_role=user.get("active_role"),
            security_context_version=actor.security_context_version,
        )
    return result


@router.get("/providers", response_model=AIProviderListResponse)
async def list_providers(
    user: dict = require_user,
):
    """List all registered AI providers."""
    providers = await ai_service.list_providers(actor=session_actor(user))
    provider_responses = [AIProviderResponse(**p) for p in providers]
    return AIProviderListResponse(providers=provider_responses, count=len(provider_responses))


@router.post("/providers", response_model=AIProviderResponse, status_code=201)
async def create_provider(
    body: AIProviderCreate,
    user: dict = require_admin,
):
    """Create a new AI provider. Admin-only: provider config is system config."""
    _validate_provider_endpoint(body.endpoint)
    try:
        result = await ai_service.create_provider(
            body.model_dump(), user["username"], actor=session_actor(user)
        )
        if result is None:
            raise RuntimeError("Created AI provider is unavailable")
    except LakeSpaceException:
        raise
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    await write_audit_log(
        event_type="AI_PROVIDER", user_name=user["username"], action="CREATE",
        object_type="AI_PROVIDER", object_name=result["id"], status="SUCCESS",
        session_id=user.get("session_id"), active_role=user.get("active_role"),
    )
    return AIProviderResponse(**result)


@router.delete("/providers/{provider_id}", status_code=204)
async def delete_provider(
    provider_id: str,
    user: dict = require_admin,
):
    """Delete an AI provider and cascade-delete all its models. Admin-only."""
    deleted = await ai_service.delete_provider(provider_id, actor=session_actor(user))
    if not deleted:
        raise HTTPException(status_code=404, detail=f"Provider '{provider_id}' not found")
    await write_audit_log(
        event_type="AI_PROVIDER", user_name=user["username"], action="DELETE",
        object_type="AI_PROVIDER", object_name=provider_id, status="SUCCESS",
        session_id=user.get("session_id"), active_role=user.get("active_role"),
    )


@router.put("/providers/{provider_id}", response_model=AIProviderResponse)
async def update_provider(
    provider_id: str,
    body: AIProviderUpdate,
    user: dict = require_admin,
):
    """Update an existing AI provider. Admin-only: provider config is system config."""
    data = body.model_dump(exclude_none=True)
    if not data:
        raise HTTPException(status_code=400, detail="No fields to update")
    if data.get("endpoint") is not None:
        _validate_provider_endpoint(data["endpoint"])
    if data.get("is_active") is False and await _holds_default_model(provider_id, user):
        await write_audit_log(
            event_type="AI_PROVIDER", user_name=user["username"], action="UPDATE",
            object_type="AI_PROVIDER", object_name=provider_id, status="REFUSED",
            error_message="default assistant model",
            session_id=user.get("session_id"), active_role=user.get("active_role"),
        )
        raise HTTPException(status_code=409, detail=DEFAULT_PROVIDER_OFF_REFUSAL)
    try:
        result = await ai_service.update_provider(provider_id, data, actor=session_actor(user))
    except LakeSpaceException:
        raise
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    if not result:
        raise HTTPException(status_code=404, detail=f"Provider '{provider_id}' not found")
    from app.modules.llm_functions.gateway import llm_gateway

    llm_gateway.forget()
    await write_audit_log(
        event_type="AI_PROVIDER", user_name=user["username"], action="UPDATE",
        object_type="AI_PROVIDER", object_name=provider_id, status="SUCCESS",
        session_id=user.get("session_id"), active_role=user.get("active_role"),
    )
    return AIProviderResponse(**result)


DEFAULT_PROVIDER_OFF_REFUSAL = (
    "This provider serves the default assistant model. "
    "Choose another default model before turning it off."
)


async def _holds_default_model(provider_id: str, user: dict) -> bool:
    preference = await read_default_model(session_actor(user))
    if not preference.model_id:
        return False
    model = await ai_service.get_model(preference.model_id, actor=session_actor(user))
    return bool(model and model.get("provider_id") == provider_id)


class StageEmbeddingAllowance(BaseModel):
    role: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z_][A-Za-z0-9_$]*$")
    allowed: bool


@router.get("/providers/{provider_id}/stage-embedding-roles")
async def list_stage_embedding_roles(provider_id: str, user: dict = require_admin):
    return {"roles": await stage_embedding.allowed_roles(provider_id, actor_for(user))}


@router.put("/providers/{provider_id}/stage-embedding-roles")
async def set_stage_embedding_role(
    provider_id: str, body: StageEmbeddingAllowance, user: dict = require_admin,
):
    from app.modules.access_control.service import access_control_service

    if body.role.upper() in {"DEFAULT", "NONE", "ALL"}:
        raise HTTPException(status_code=422, detail="Choose one named role")
    actor = actor_for(user)
    if body.allowed and not any(
        roles.is_role(role["name"], body.role)
        for role in await access_control_service.list_roles(actor)
    ):
        raise HTTPException(status_code=404, detail="Role is unavailable")
    found = await stage_embedding.change_allowance(
        provider_id, body.role, actor, allow=body.allowed,
    )
    if not found:
        raise HTTPException(status_code=404, detail="Provider is unavailable")
    return {"roles": await stage_embedding.allowed_roles(provider_id, actor)}


# ── Test Connection ──────────────────────────────────────────────


@router.post("/test-connection", response_model=TestConnectionResponse)
async def test_connection(
    body: TestConnectionRequest,
    user: dict = require_user,
):
    """Test connectivity to an LLM provider endpoint.

    Hits the provider's /models endpoint to verify:
    - Endpoint URL is reachable
    - API key (if required) is valid
    - Returns list of available model IDs
    """
    result = await ai_service.test_connection(
        provider_type=body.type,
        endpoint=body.endpoint,
        api_key=body.api_key,
        # Only administrators can save a provider, so only they may probe the
        # local network; everyone else keeps the public-only check.
        allow_private_network=roles.is_any_role(user.get("active_role"), ADMIN_ROLES),
    )
    return TestConnectionResponse(**result)


# ── Models ─────────────────────────────────────────────────────


@router.get("/providers/{provider_id}/models", response_model=AIModelListResponse)
async def list_models(
    provider_id: str,
    user: dict = require_user,
):
    """List all AI models for a specific provider."""
    models = await ai_service.list_models(provider_id, actor=session_actor(user))
    model_responses = [AIModelResponse(**m) for m in models]
    return AIModelListResponse(models=model_responses, count=len(model_responses))


@router.post("/providers/{provider_id}/models", response_model=AIModelResponse, status_code=201)
async def create_model(
    provider_id: str,
    body: AIModelCreate,
    user: dict = require_admin,
):
    """Create a new AI model under a provider."""
    # Ensure provider_id in path matches body (use path value)
    data = body.model_dump()
    data["provider_id"] = provider_id
    try:
        result = await ai_service.create_model(
            data, user["username"], actor=session_actor(user)
        )
        if result is None:
            raise RuntimeError("Created AI model is unavailable")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    await write_audit_log(
        event_type="AI_MODEL",
        user_name=user["username"],
        action="CREATE",
        object_type="AI_MODEL",
        object_name=result["id"],
        status="SUCCESS",
        session_id=user.get("session_id"),
        active_role=user.get("active_role"),
    )
    return AIModelResponse(**result)


@router.delete("/models/{model_id}", status_code=204)
async def delete_model(
    model_id: str,
    user: dict = require_admin,
):
    """Delete an AI model by ID."""
    try:
        deleted = await ai_service.delete_model(model_id, actor=session_actor(user))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    if not deleted:
        raise HTTPException(status_code=404, detail=f"Model '{model_id}' not found")
    await write_audit_log(
        event_type="AI_MODEL",
        user_name=user["username"],
        action="DELETE",
        object_type="AI_MODEL",
        object_name=model_id,
        status="SUCCESS",
        session_id=user.get("session_id"),
        active_role=user.get("active_role"),
    )


@router.put("/models/{model_id}", response_model=AIModelResponse)
async def update_model(
    model_id: str,
    body: AIModelUpdate,
    user: dict = require_admin,
):
    """Update an existing AI model."""
    data = body.model_dump(exclude_none=True)
    if not data:
        raise HTTPException(status_code=400, detail="No fields to update")
    try:
        result = await ai_service.update_model(model_id, data, actor=session_actor(user))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    if not result:
        raise HTTPException(status_code=404, detail=f"Model '{model_id}' not found")
    await write_audit_log(
        event_type="AI_MODEL",
        user_name=user["username"],
        action="UPDATE",
        object_type="AI_MODEL",
        object_name=model_id,
        status="SUCCESS",
        session_id=user.get("session_id"),
        active_role=user.get("active_role"),
    )
    return AIModelResponse(**result)


# ── API Key Update ─────────────────────────────────────────────


class UpdateAPIKeyRequest(BaseModel):
    """Update API key for a provider."""
    api_key: str = Field(..., min_length=1)


@router.put("/providers/{provider_id}/api-key")
async def update_api_key(
    provider_id: str,
    req: UpdateAPIKeyRequest,
    user: dict = require_admin,
):
    """Update only the API key for a provider. Key is encrypted before storage.

    Admin-only: it rotates a system credential.
    """
    try:
        updated = await ai_service.set_provider_api_key(
            provider_id, req.api_key, actor=session_actor(user)
        )
    except LakeSpaceException:
        raise
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    if not updated:
        raise HTTPException(status_code=404, detail=f"Provider '{provider_id}' not found")
    await write_audit_log(
        event_type="AI_PROVIDER", user_name=user["username"], action="UPDATE",
        object_type="AI_PROVIDER_KEY", object_name=provider_id, status="SUCCESS",
        session_id=user.get("session_id"), active_role=user.get("active_role"),
    )
    return {"success": True, "message": "API key updated and encrypted"}
