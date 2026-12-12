"""Auth service: sign-in, role switch, password change and sessions.

LakeSpace's PostgreSQL user store checks passwords and holds role
assignments (ADR-003 D3, ``auth/user_store.py``), and the gateway confirms
each identity by assertion before a session is used. Nothing here connects
to StarRocks.
"""

import logging
from contextlib import suppress

from app.common import legacy_principals
from app.common.audit import write_audit_log
from app.common.setup_state import is_setup_complete, mark_setup_complete
from app.core.exceptions import StarRocksError
from app.core.metadata_db import (
    MetadataOutcomeUnknown,
    MetadataPermissionDenied,
    MetadataUnavailable,
)
from app.core.metadata_runtime import metadata_db
from app.core.metadata_scope import acting_actor
from app.core.redis import session_store
from app.core.security import create_access_token
from app.modules.access_control.role_activation import RoleActivationError
from app.modules.access_control.security_context import SecurityContext, SecurityContextError
from app.modules.auth.exceptions import (
    InvalidCredentialsError,
    PasswordMismatchError,
    SetupAlreadyCompleteError,
    SignInUnavailableError,
    WeakPasswordError,
)
from app.modules.auth.passwords import PasswordRefused, validate_new_password
from app.modules.auth.user_store import (
    LakeSpaceSignIn,
    LakeSpaceUserRepository,
    SignInRefused,
    StoredUser,
    session_role,
)
from app.sql_frontend.engine import current_engine
from app.sql_frontend.engine.assertion import fold_role
from app.sql_frontend.engine.lakespace import EngineIdentityRefused

logger = logging.getLogger(__name__)


class AuthService:
    """Authenticate against the user store and manage sessions."""

    async def get_user_roles(self, username: str) -> list[str]:
        """The user's assigned roles from the user store, read as that user."""
        return await self._stored_roles(username)

    @staticmethod
    async def _stored_roles(username: str) -> list[str]:
        """The user's roles from the user store, read as that user.

        Fails closed without the request's own actor for this user: role lists
        are never read on another identity's behalf.
        """
        actor = acting_actor()
        if actor is None or actor.principal_type != "USER" or actor.principal != username:
            raise MetadataPermissionDenied()
        async with metadata_db().transaction(actor, read_only=True) as connection:
            row = await LakeSpaceUserRepository(connection, actor).user(username)
        # Named as the session names them, so the list holds the active role.
        return sorted(session_role(role) for role in row["roles"]) if row else []

    async def login(self, username: str, password: str) -> dict:
        """Sign in against the user store and open a session.

        Returns the login response: status, token and the user's roles.
        """
        credential_epoch = await session_store.credential_epoch(username)
        if credential_epoch.startswith("pending:"):
            raise InvalidCredentialsError()
        # Read before the store is, so a role change that commits during
        # sign-in leaves the new session to re-read its roles.
        role_epoch = await session_store.role_epoch(username)
        return await self._login_lakespace(username, password, credential_epoch, role_epoch)

    async def switch_role(self, session_id: str, requested_role: str) -> dict:
        session = await session_store.get(session_id)
        if not session:
            raise InvalidCredentialsError("Session expired")

        roles = session.get("assigned_roles") or session.get("roles", [])
        return await self._switch_role_lakespace(session_id, session, roles, requested_role)

    async def setup(
        self,
        username: str,
        session_id: str,
        new_password: str,
        confirm_password: str,
        current_password: str | None = None,
    ) -> dict:
        """First-login setup: change admin password.

        Only lakespace_admin can run setup. Only works before setup is marked complete.
        The session holds no password, so the current one is required, as for
        any password change.
        """
        if username not in (legacy_principals.ADMIN, legacy_principals.LEGACY_ADMIN):
            raise SetupAlreadyCompleteError("Only lakespace_admin can run setup")

        if await is_setup_complete():
            raise SetupAlreadyCompleteError()

        if new_password != confirm_password:
            raise PasswordMismatchError()

        try:
            validate_new_password(new_password)
        except PasswordRefused as exc:
            raise WeakPasswordError() from exc

        # The setup marker is written as the signed-in administrator (RLS
        # requires active ACCOUNTADMIN). Resolve it before changing anything.
        current = await session_store.get(session_id)
        try:
            actor = SecurityContext.from_session(current or {})
        except SecurityContextError:
            raise InvalidCredentialsError("Session expired") from None

        if not current_password:
            raise InvalidCredentialsError("Enter your current password")
        # The store checks the current password and ends the forced change in
        # the same transaction. The session holds no password to update.
        await self._change_own_password_in_user_store(actor, current_password, new_password)

        # Mark setup complete
        await mark_setup_complete(actor)

        return {"status": "SETUP_COMPLETE", "message": "Password changed. Welcome to LakeSpace!"}

    async def change_password(
        self,
        username: str,
        current_password: str,
        new_password: str,
        confirm_password: str,
        *,
        actor: SecurityContext,
    ) -> dict:
        """Change password for any authenticated user."""
        if new_password != confirm_password:
            raise PasswordMismatchError()

        try:
            validate_new_password(new_password)
        except PasswordRefused as exc:
            raise WeakPasswordError() from exc

        if actor.principal != username:
            raise InvalidCredentialsError("Session expired")
        await self._change_own_password_in_user_store(actor, current_password, new_password)
        return {"status": "PASSWORD_CHANGED", "message": "Password updated successfully"}

    # ── the LakeSpace engine (ADR-003 D3) ─────────────────────────────────

    @staticmethod
    async def _lakespace_sign_in(username: str, password: str) -> StoredUser:
        """The user store's verdict. Every failure reads the same; an outage is not one."""
        try:
            return await LakeSpaceSignIn(metadata_db()).authenticate(username, password)
        except SignInRefused:
            raise InvalidCredentialsError() from None
        except (MetadataUnavailable, MetadataOutcomeUnknown):
            logger.warning("Sign-in check failed: user store unavailable")
            raise SignInUnavailableError() from None

    @staticmethod
    async def _confirm_on_gateway(identity: SecurityContext) -> None:
        """Open one gateway session for ``identity``. The gateway checks the
        assertion and the role grant itself, so an identity it refuses never
        becomes a LakeSpace session."""
        try:
            async with current_engine().connect_as_caller(
                identity.principal, "", identity=identity
            ) as engine_session:
                await engine_session.activate_role(identity.active_role)
        except (EngineIdentityRefused, RoleActivationError):
            raise InvalidCredentialsError(
                "The data engine did not accept this role for this user"
            ) from None
        except StarRocksError:
            logger.warning("Sign-in check failed: engine unavailable")
            raise SignInUnavailableError() from None

    async def _login_lakespace(
        self, username: str, password: str, credential_epoch: str, role_epoch: str = "0",
    ) -> dict:
        user = await self._lakespace_sign_in(username, password)
        roles = sorted(session_role(role) for role in user.roles)
        default_role = session_role(user.default_role)
        security = {
            "roles": roles,
            "assigned_roles": roles,
            "default_role": default_role,
            "active_role": default_role,
            "security_context_version": 1,
        }
        # The session holds no password: the gateway signs the caller in by
        # identity assertion (ADR-003 D3.3).
        session_id = await session_store.create(
            username,
            "",
            roles,
            default_role=default_role,
            active_role=default_role,
            credential_epoch=credential_epoch,
            role_epoch=role_epoch,
        )
        if not user.must_change_password:
            try:
                await self._confirm_on_gateway(user.identity(session_id=session_id))
            except BaseException:
                await session_store.delete(session_id)
                raise
        token = create_access_token(username, session_id)
        await write_audit_log(
            event_type="login",
            user_name=username,
            action="LOGIN",
            object_type="user",
            object_name=username,
            status="SUCCESS",
            session_id=session_id,
        )
        if user.must_change_password:
            return {
                "status": "PASSWORD_CHANGE_REQUIRED",
                "access_token": token,
                "token_type": "bearer",
                "user": username,
                **security,
                "message": "Your administrator requires a password change before first use",
            }
        await self._warm_news(username, session_id, security)
        return {
            "status": "AUTHENTICATED",
            "access_token": token,
            "token_type": "bearer",
            "user": username,
            **security,
        }

    async def _switch_role_lakespace(
        self, session_id: str, session: dict, roles: list[str], requested_role: str
    ) -> dict:
        wanted = session_role(fold_role(requested_role.strip()))
        if wanted not in roles:
            raise InvalidCredentialsError("Role is not granted to this user")
        principal = str(session.get("username") or "")
        if not principal:
            raise InvalidCredentialsError("Session expired")
        # A session whose active role was revoked has none and chooses again
        # here. The gateway confirms the role before the session commits to it.
        # The committed switch advances the security context version, so
        # gateway sessions opened for the previous role are never reused.
        await self._confirm_on_gateway(SecurityContext(
            principal=principal,
            active_role=wanted,
            session_id=session_id,
            security_context_version=int(session.get("security_context_version") or 1),
        ))
        try:
            version = await session_store.set_active_role(session_id, wanted)
        except ValueError:
            raise InvalidCredentialsError("Session changed; sign in again") from None
        return {
            "roles": list(roles),
            "assigned_roles": list(roles),
            "default_role": session.get("default_role"),
            "active_role": wanted,
            "security_context_version": version,
        }

    @staticmethod
    async def _change_own_password_in_user_store(
        actor: SecurityContext, current_password: str, new_password: str
    ) -> None:
        try:
            async with metadata_db().transaction(actor) as connection:
                await LakeSpaceUserRepository(connection, actor).change_own_password(
                    current_password, new_password
                )
        except SignInRefused:
            raise InvalidCredentialsError("Current password is incorrect") from None
        except PasswordRefused as exc:
            # The length rule, or a password that is one of the last three.
            raise WeakPasswordError(str(exc)) from None
        except (MetadataUnavailable, MetadataOutcomeUnknown):
            raise SignInUnavailableError() from None

    async def logout(self, session_id: str) -> None:
        """Delete session from Redis."""
        await session_store.delete(session_id)
        from app.modules.intelligence.newsroom_cache import proof_cache

        with suppress(Exception):
            await proof_cache.forget(session_id)

    @staticmethod
    def _actor(username: str, security: dict, session_id: str | None = None) -> SecurityContext:
        return SecurityContext(
            principal=username,
            active_role=str(security.get("active_role") or ""),
            session_id=session_id,
            security_context_version=int(security.get("security_context_version") or 1),
        )

    async def _warm_news(self, username: str, session_id: str, security: dict) -> None:
        """Queue a News reader's first access proof so their first open is quick."""
        from app.common.news_entitlement import is_news_enabled
        from app.modules.intelligence.newsroom_cache import proof_cache

        with suppress(Exception):
            if await is_news_enabled(username, self._actor(username, security, session_id)):
                await proof_cache.touch(session_id)


# Singleton
auth_service = AuthService()
