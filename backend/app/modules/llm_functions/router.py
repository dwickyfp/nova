"""LLM Function Management API router — alias CRUD and UDF registration endpoints.

Endpoints under /api/v1/ai:
  GET    /aliases                   → list all aliases
  POST   /aliases                   → create alias
  PUT    /aliases/{id}              → update alias
  DELETE /aliases/{id}              → delete alias
  POST   /aliases/register-udfs     → re-register all UDFs in StarRocks
  GET    /aliases/udf-status        → check which UDFs are registered
  GET    /aliases/usage             → calls per AI function over recent days
"""

from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Query

from app.common.metadata_actors import metadata_scope, session_actor
from app.core.deps import get_current_user
from app.core.exceptions import LakeSpaceException
from app.core.role_gates import require_active_role
from app.modules.llm_functions.metadata_repository import LLMUsageMetadataRepository
from app.modules.llm_functions.schemas import (
    VALID_FUNCTION_TYPES,
    AliasCreate,
    AliasListResponse,
    AliasResponse,
    AliasUpdate,
    UDFRegisterResponse,
    UDFStatusItem,
    UDFStatusResponse,
)
from app.modules.llm_functions.service import llm_function_service
from app.modules.users.router import ADMIN_ROLES

router = APIRouter()
require_user = Depends(get_current_user)
require_admin = Depends(require_active_role(*ADMIN_ROLES))


# ── Aliases ───────────────────────────────────────────────────


@router.get("/aliases", response_model=AliasListResponse)
async def list_aliases(
    user: dict = require_user,
):
    """List all LLM function aliases."""
    aliases = await llm_function_service.list_aliases(actor=session_actor(user))
    alias_responses = [AliasResponse(**a) for a in aliases]
    return AliasListResponse(aliases=alias_responses, count=len(alias_responses))


@router.post("/aliases", response_model=AliasResponse, status_code=201)
async def create_alias(
    body: AliasCreate,
    user: dict = require_admin,
):
    """Create a new LLM function alias and register the UDF."""
    if body.function_type not in VALID_FUNCTION_TYPES:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Invalid function_type. Must be one of: {', '.join(sorted(VALID_FUNCTION_TYPES))}"
            ),
        )
    try:
        result = await llm_function_service.create_alias(
            body.model_dump(), user["username"], actor=session_actor(user)
        )
    except LakeSpaceException:
        raise
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from None
    return AliasResponse(**result)


@router.put("/aliases/{alias_id}", response_model=AliasResponse)
async def update_alias(
    alias_id: str,
    body: AliasUpdate,
    user: dict = require_admin,
):
    """Update an existing alias."""
    data = body.model_dump(exclude_none=True)
    if not data:
        raise HTTPException(status_code=400, detail="No fields to update")
    if "function_type" in data and data["function_type"] not in VALID_FUNCTION_TYPES:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Invalid function_type. Must be one of: {', '.join(sorted(VALID_FUNCTION_TYPES))}"
            ),
        )
    try:
        result = await llm_function_service.update_alias(
            alias_id, data, actor=session_actor(user)
        )
    except LakeSpaceException:
        raise
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from None
    if not result:
        raise HTTPException(status_code=404, detail=f"Alias '{alias_id}' not found")
    return AliasResponse(**result)


@router.delete("/aliases/{alias_id}", status_code=204)
async def delete_alias(
    alias_id: str,
    user: dict = require_admin,
):
    """Delete an alias."""
    deleted = await llm_function_service.delete_alias(alias_id, actor=session_actor(user))
    if not deleted:
        raise HTTPException(status_code=404, detail=f"Alias '{alias_id}' not found")


# ── UDF Management ────────────────────────────────────────────


@router.post("/aliases/register-udfs", response_model=UDFRegisterResponse)
async def register_udfs(
    user: dict = require_admin,
):
    """Queue registration for every AI function whose configuration changed.

    The maintenance worker applies and verifies the engine functions; the
    response reports what the engine has right now.
    """
    result = await llm_function_service.register_all_udfs(actor=session_actor(user))
    details = [UDFStatusItem(**d) for d in result["details"]]
    return UDFRegisterResponse(
        success=result["success"],
        registered=result["registered"],
        failed=result["failed"],
        details=details,
    )


@router.get("/aliases/usage")
async def get_function_usage(
    days: int = Query(7, ge=1, le=90),
    user: dict = require_admin,
) -> dict:
    """Calls each ``AI_*`` function received in the last ``days`` days, per the gateway."""
    end = datetime.now(UTC)
    actor = session_actor(user)
    async with metadata_scope(actor, read_only=True) as connection:
        calls = await LLMUsageMetadataRepository(connection, actor).function_calls(
            end - timedelta(days=days), end
        )
    return {"days": days, "calls": calls}


@router.get("/aliases/udf-status", response_model=UDFStatusResponse)
async def get_udf_status(
    user: dict = require_user,
):
    """Which AI functions the engine can answer now: on StarRocks, the
    registered UDFs; on LakeSpace, the functions whose alias, model and
    provider are turned on."""
    statuses = await llm_function_service.get_udf_status(actor=session_actor(user))
    items = [UDFStatusItem(**s) for s in statuses]
    registered = sum(1 for i in items if i.registered)
    failed = sum(1 for i in items if not i.registered)
    return UDFStatusResponse(
        functions=items,
        total=len(items),
        registered=registered,
        failed=failed,
    )
