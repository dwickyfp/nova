"""Shared FastAPI dependencies — authentication, authorization, DB connections."""

from typing import Annotated

from cryptography.fernet import InvalidToken
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from app.common import roles
from app.core.console_query_session import console_identity
from app.core.exceptions import InsufficientRoleError, LakeSpaceException, SessionExpiredError
from app.core.metadata_actor import bind_request_actor
from app.core.redis import session_store
from app.core.security import decode_token, session_password
from app.modules.access_control.security_context import SecurityContext, SecurityContextError
from app.sql_frontend.engine import current_engine

bearer_scheme = HTTPBearer()


async def get_current_user(
    credentials: Annotated[HTTPAuthorizationCredentials, Depends(bearer_scheme)],
) -> dict:
    """Extract user from JWT → verify session in Redis.

    Returns:
        {"username": str, "session_id": str, "roles": list[str], "encrypted_password": str}
    """
    try:
        payload = decode_token(credentials.credentials)
    except Exception:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired token",
        ) from None

    subject, session_id = payload.get("sub"), payload.get("sid")
    if (
        not isinstance(subject, str)
        or not subject
        or not isinstance(session_id, str)
        or not session_id
    ):
        raise SessionExpiredError() from None
    session = await session_store.get(session_id)
    if not session or session.get("username") != subject:
        raise SessionExpiredError()

    # On StarRocks sessions store an encrypted engine password; on the gateway
    # engine they hold none (``session_password``). If the backend restarted
    # with a different Fernet key, old sessions become unreadable and should be
    # treated as expired instead of surfacing 500s from downstream handlers.
    try:
        session_password(session["encrypted_password"])
    except (InvalidToken, KeyError, TypeError, ValueError):
        await session_store.delete(payload["sid"])
        raise SessionExpiredError() from None

    # Refresh session TTL on activity
    await session_store.refresh(payload["sid"])

    user = {
        "username": payload["sub"],
        "session_id": payload["sid"],
        "roles": session["roles"],
        "assigned_roles": session["assigned_roles"],
        "default_role": session.get("default_role"),
        "active_role": session.get("active_role"),
        "security_context_version": session.get("security_context_version", 1),
        "encrypted_password": session["encrypted_password"],
        "signed_in_at": session.get("signed_in_at"),
    }
    # Metadata transactions on this request run as this caller only.
    console_identity.set((subject, session_id, session.get("active_role") or ""))
    bind_request_actor(user)
    return user


def require_role(*allowed_roles: str):
    """Dependency factory: require the user to have one of the specified roles.

    Usage:
        @router.post("/admin-only")
        async def admin_endpoint(user=Depends(require_role("ACCOUNTADMIN"))):
            ...
    """

    async def _check(user: Annotated[dict, Depends(get_current_user)]) -> dict:
        if not any(roles.is_any_role(r, allowed_roles) for r in user["roles"]):
            raise InsufficientRoleError(f"Requires one of: {', '.join(allowed_roles)}")
        return user

    return _check


async def get_user_connection(user: Annotated[dict, Depends(get_current_user)]):
    """The authenticated user's own engine session, through the Engine Port.

    Usage:
        @router.get("/tables")
        async def list_tables(session=Depends(get_user_connection)):
            async with session.cursor() as cur:
                await cur.execute("SHOW TABLES")
    """
    engine = current_engine()
    if engine.signs_in_by_identity:
        # The gateway signs the caller in by identity under the session's one
        # active role; nothing falls back to a password or another identity.
        try:
            identity = SecurityContext.from_session(user)
        except SecurityContextError:
            raise InsufficientRoleError("An active role is required") from None
        async with engine.connect_as_caller(
            user["username"], "", identity=identity
        ) as session:
            yield session
        return
    password = session_password(user["encrypted_password"])
    async with engine.connect_as_caller(user["username"], password) as session:
        yield session


async def get_starrocks_user_connection(user: Annotated[dict, Depends(get_current_user)]):
    """The caller's own session for routes whose SQL is StarRocks syntax.

    Backticked names, ``DISTRIBUTED BY``, ``SET ROLE``, StarRocks indexes,
    Java UDFs and ``SUBMIT TASK`` have no LakeSpace form, so on the gateway
    engine these routes answer 501 before any session opens instead of
    sending StarRocks SQL to it.
    """
    engine = current_engine()
    if engine.signs_in_by_identity:
        raise LakeSpaceException(
            "This operation is not available on LakeSpace; run the SQL in a worksheet",
            status_code=501,
        )
    password = session_password(user["encrypted_password"])
    async with engine.connect_as_caller(user["username"], password) as session:
        yield session
