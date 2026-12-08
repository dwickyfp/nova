"""Settings API router: the engine's parameters.

Endpoints under ``/api/v1/variables``:
  GET  /                  → the parameters of a scope (search + page)
  POST /set               → ``ALTER SESSION SET|UNSET`` or ``ALTER ACCOUNT SET``

A change runs as the caller through the shared pipeline, so the engine
decides who may change the account and the change is audited.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query

from app.common.responses import SanitizingJSONResponse
from app.core.deps import get_current_user

from .schemas import (
    VariableListResponse,
    VariableScope,
    VariableSetRequest,
    VariableSetResponse,
)
from .service import VariableError, variable_service

router = APIRouter()

CurrentUser = Annotated[dict, Depends(get_current_user)]


def _caller(user: dict) -> dict:
    return {
        "username": user["username"],
        "encrypted_password": user["encrypted_password"],
        "session_id": user.get("session_id"),
        "role": user.get("active_role"),
    }


@router.get(
    "",
    response_model=VariableListResponse,
    response_class=SanitizingJSONResponse,
)
async def list_variables(
    user: CurrentUser,
    scope: VariableScope = VariableScope.SESSION,
    search: str | None = None,
    limit: int = Query(100, ge=1, le=1000),
    offset: int = Query(0, ge=0),
):
    """Browse session or global variables, with search and pagination."""
    try:
        page = await variable_service.list_variables(
            scope=scope,
            search=search,
            limit=limit,
            offset=offset,
            **_caller(user),
        )
    except VariableError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return VariableListResponse(scope=scope, **page)


@router.post(
    "/set",
    response_model=VariableSetResponse,
    response_class=SanitizingJSONResponse,
)
async def set_variable(body: VariableSetRequest, user: CurrentUser):
    """Set a session or account parameter, or unset a session one."""
    try:
        result = await variable_service.set_variable(body, **_caller(user))
    except VariableError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return VariableSetResponse(**result)
