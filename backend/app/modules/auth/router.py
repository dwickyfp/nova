"""Auth API router — login, logout, setup, session info."""

from typing import Annotated

from cryptography.fernet import InvalidToken
from fastapi import APIRouter, Depends, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from jwt import InvalidTokenError

from app.common.news_entitlement import is_news_enabled
from app.common.user_flags import is_must_change_password
from app.core.deps import get_current_user
from app.core.metadata_scope import actor_for
from app.core.redis import session_store
from app.core.security import create_access_token, decode_renewable_token, session_password
from app.modules.auth.profile import ProfileFields, ProfileResponse, get_profile, save_profile
from app.modules.auth.schemas import (
    ChangePasswordRequest,
    LoginRequest,
    LoginResponse,
    SessionInfo,
    SetupRequest,
    SetupResponse,
    SwitchRoleRequest,
)
from app.modules.auth.service import auth_service

router = APIRouter()

#: ``Annotated`` dependency alias (the tree's convention; a ``Depends()`` in an
#: argument default trips ruff B008).
CurrentUser = Annotated[dict, Depends(get_current_user)]


@router.get("/profile", response_model=ProfileResponse)
async def read_profile(user: CurrentUser) -> ProfileResponse:
    return await get_profile(user)


@router.put("/profile", response_model=ProfileResponse)
async def update_profile(req: ProfileFields, user: CurrentUser) -> ProfileResponse:
    return await save_profile(user, req)


@router.post("/login", response_model=LoginResponse)
async def login(req: LoginRequest):
    """Authenticate against StarRocks and create a session.

    Returns JWT token + user info. Status may be SETUP_REQUIRED on first login.
    """
    result = await auth_service.login(req.username, req.password)
    return LoginResponse(**result)


@router.post("/setup", response_model=SetupResponse)
async def setup(
    req: SetupRequest,
    user: CurrentUser,
):
    """First-login setup: change the nova_admin password.

    Only works before setup is marked complete.
    """
    result = await auth_service.setup(
        username=user["username"],
        session_id=user["session_id"],
        new_password=req.new_password,
        confirm_password=req.confirm_password,
        current_password=req.current_password,
    )
    return SetupResponse(**result)


@router.post("/change-password")
async def change_password(
    req: ChangePasswordRequest,
    user: CurrentUser,
):
    """Change password for the authenticated user."""
    result = await auth_service.change_password(
        username=user["username"],
        current_password=req.current_password,
        new_password=req.new_password,
        confirm_password=req.confirm_password,
        actor=actor_for(user),
    )
    return result


@router.post("/renew")
async def renew(
    credentials: Annotated[HTTPAuthorizationCredentials, Depends(HTTPBearer())],
) -> dict[str, str]:
    """Exchange the caller's token for a fresh one while its session lives.

    The token may have expired (within a grace period); the Redis session is
    what decides. Renewal is not activity: it does not extend the session, so
    an idle session still ends and then this answers 401.
    """
    try:
        payload = decode_renewable_token(credentials.credentials)
    except InvalidTokenError:
        raise HTTPException(status_code=401, detail="Sign in again") from None
    session = await session_store.get(payload["sid"])
    if not session or session.get("username") != payload.get("sub"):
        raise HTTPException(status_code=401, detail="Sign in again")
    try:
        session_password(session["encrypted_password"])
    except (InvalidToken, KeyError, TypeError, ValueError):
        raise HTTPException(status_code=401, detail="Sign in again") from None
    return {
        "access_token": create_access_token(payload["sub"], payload["sid"]),
        "token_type": "bearer",
    }


@router.post("/logout")
async def logout(user: CurrentUser):
    """Delete the current session."""
    await auth_service.logout(user["session_id"])
    return {"status": "LOGGED_OUT"}


@router.get("/me", response_model=SessionInfo)
async def get_me(user: CurrentUser):
    """Get current session info.

    ``must_change_password`` is read here too, so a reload after a forced-change
    login cannot skip the requirement by going straight to a route.
    """
    try:
        actor = actor_for(user)
    except HTTPException:
        actor = None  # no valid active role: no flag can be read for this session
    return SessionInfo(
        username=user["username"],
        roles=user["roles"],
        assigned_roles=user.get("assigned_roles", user["roles"]),
        default_role=user.get("default_role"),
        active_role=user.get("active_role"),
        security_context_version=user.get("security_context_version", 1),
        session_id=user["session_id"],
        must_change_password=actor is not None and await is_must_change_password(actor),
        news_enabled=actor is not None and await is_news_enabled(user["username"], actor),
    )


@router.post("/switch-role")
async def switch_role(
    req: SwitchRoleRequest,
    user: CurrentUser,
):
    """Switch active role in the current session."""
    result = await auth_service.switch_role(user["session_id"], req.role)
    return {
        "username": user["username"],
        "roles": result["roles"],
        "assigned_roles": result["assigned_roles"],
        "default_role": result["default_role"],
        "active_role": result["active_role"],
        "security_context_version": result["security_context_version"],
        "session_id": user["session_id"],
    }
