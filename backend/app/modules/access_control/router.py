"""Access Control API on the LakeSpace policy store."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Response

from app.core.deps import get_current_user

from .schemas import (
    AccessPolicyRequest,
    DataScopeRequest,
    EffectiveAccessRequest,
    NamedMaskRequest,
    NamedRowConditionRequest,
    PreviewRowsRequest,
    RoleCreateRequest,
    RoleMemberRequest,
)
from .security_context import SecurityContext, SecurityContextError
from .service import AccessControlError, access_control_service

router = APIRouter()
CurrentUser = Annotated[dict, Depends(get_current_user)]


def _security(user: dict) -> SecurityContext:
    try:
        return SecurityContext.from_session(user)
    except SecurityContextError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc


def _require_security_admin(user: dict) -> None:
    """Refuse a caller whose active role cannot administer access control (403)."""
    try:
        access_control_service.require_security_admin(_security(user))
    except AccessControlError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc


@router.get("/health")
async def health(user: CurrentUser):
    _require_security_admin(user)
    return await access_control_service.health(_security(user))


@router.get("/policies")
async def list_policies(user: CurrentUser):
    _require_security_admin(user)
    policies = await access_control_service.list_rule_definitions(_security(user))
    return {
        "policies": policies, "count": len(policies), "provider": "LakeSpace",
        "synthetic_examples": {
            "id_label": "example_id",
            "rows": [[1, "example A"], [2, "example B"], [3, "example C"]],
        },
    }


@router.get("/roles")
async def list_roles(user: CurrentUser):
    _require_security_admin(user)
    roles = await access_control_service.list_roles(_security(user))
    return {"roles": roles, "count": len(roles), "provider": "LakeSpace"}


@router.post("/roles", status_code=201)
async def create_role(body: RoleCreateRequest, user: CurrentUser):
    try:
        projection = await access_control_service.create_role(
            _security(user), body.name, body.description
        )
        return {"name": projection.name, "status": projection.state.value}
    except AccessControlError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.delete("/roles/{name}", status_code=204)
async def drop_role(name: str, user: CurrentUser):
    try:
        await access_control_service.drop_role(_security(user), name)
    except AccessControlError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return Response(status_code=204)


@router.post("/roles/{role}/members", status_code=201)
async def assign_role(role: str, body: RoleMemberRequest, user: CurrentUser):
    try:
        await access_control_service.assign_role(
            _security(user), role=role, username=body.username, host=body.host
        )
    except AccessControlError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"role": role, "username": body.username, "status": "ACTIVE"}


@router.delete("/roles/{role}/members/{username}", status_code=204)
async def revoke_role(role: str, username: str, user: CurrentUser, host: str = "%"):
    try:
        await access_control_service.revoke_role(
            _security(user), role=role, username=username, host=host
        )
    except AccessControlError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return Response(status_code=204)


@router.post("/data-access", status_code=201)
async def grant_access(body: AccessPolicyRequest, user: CurrentUser):
    try:
        policy = await access_control_service.grant_access(
            _security(user), role=body.role, accesses=body.accesses, **body.target())
    except AccessControlError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"policy": policy, "provider": "LakeSpace", "status": policy["status"]}


@router.post("/data-scopes", status_code=201)
async def put_data_scope(body: DataScopeRequest, user: CurrentUser):
    bindings = [(binding.dimension, binding.column, binding.values) for binding in body.bindings]
    try:
        policy = await access_control_service.put_data_scope(
            _security(user),
            principal=body.principal,
            role=body.role,
            bindings=bindings,
            **body.target(),
        )
    except AccessControlError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"policy": policy, "provider": "LakeSpace", "status": policy["status"]}


@router.post("/named-masks")
async def save_named_mask(body: NamedMaskRequest, user: CurrentUser):
    _require_security_admin(user)
    try:
        return await access_control_service.save_named_mask(_security(user), body)
    except AccessControlError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/effective-access")
async def effective_access(body: EffectiveAccessRequest, user: CurrentUser):
    _require_security_admin(user)
    try:
        return await access_control_service.effective_access(
            **body.model_dump(), actor=_security(user))
    except AccessControlError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/preview-rows")
async def preview_rows(body: PreviewRowsRequest, user: CurrentUser, response: Response):
    from .preview import live_rows

    _require_security_admin(user)
    response.headers["Cache-Control"] = "no-store"
    try:
        return {"preview": await live_rows(
            user, body.principal, body.role, body.database, body.table,
            schema=body.schema_name, include_count=body.include_count,
            condition=body.condition)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Invalid preview condition") from exc


@router.post("/row-conditions", status_code=201)
async def add_row_condition(body: NamedRowConditionRequest, user: CurrentUser):
    _require_security_admin(user)
    try:
        policy = await access_control_service.add_row_condition(
            _security(user), name=body.name, role=body.role, condition=body.condition,
            **body.target())
    except AccessControlError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"policy": policy, "status": policy["status"]}
