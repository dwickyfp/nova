"""Auth service: sign-in, role switch, password change and sessions.

On the StarRocks engine (the default until the W5 cutover) StarRocks checks
passwords and holds role assignments. On the LakeSpace engine (``LAKESPACE_ENGINE=nova``)
LakeSpace's PostgreSQL user store does (ADR-003 D3, ``auth/user_store.py``) and the
Rust gateway confirms each identity by assertion before a session is used.
"""

import logging
from contextlib import suppress

import asyncmy
import asyncmy.errors

from app import mysql_driver_guard  # noqa: F401 - refuse mapping parameters
from app.common.audit import write_audit_log
from app.common.setup_state import is_setup_complete, mark_setup_complete
from app.common.user_flags import (
    clear_must_change_password,
    is_must_change_password,
)
from app.core.config import settings
from app.core.exceptions import StarRocksError
from app.core.metadata_db import (
    MetadataOutcomeUnknown,
    MetadataPermissionDenied,
    MetadataUnavailable,
)
from app.core.metadata_runtime import metadata_db
from app.core.metadata_scope import acting_actor
from app.core.redis import session_store
from app.core.security import create_access_token, decrypt_password, encrypt_password
from app.modules.access_control.role_activation import (
    RoleActivationError,
    parse_assigned_roles,
)
from app.modules.access_control.security_context import SecurityContext, SecurityContextError
from app.modules.auth.exceptions import (
    DefaultPasswordError,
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


def _admin(purpose: str = "access_administration"):
    """Engine administration for this module (default purpose: access_administration)."""
    from app.sql_frontend.engine import current_engine

    return current_engine().admin(purpose)


logger = logging.getLogger(__name__)

#: The engine's answer to a wrong user name or password (ER_ACCESS_DENIED_ERROR).
ER_ACCESS_DENIED = 1045


def _on_nova() -> bool:
    return True


class AuthService:
    """Authenticate against the engine's user source and manage sessions."""

    async def verify_credentials(self, username: str, password: str) -> bool:
        """Try a real MySQL connection to verify credentials."""
        try:
            conn = await asyncmy.connect(
                host=settings.STARROCKS_HOST,
                port=settings.STARROCKS_FE_MYSQL_PORT,
                user=username,
                password=password,
                connect_timeout=5,
            )
            conn.close()
            return True
        except asyncmy.errors.OperationalError as exc:
            # Only the engine's own access-denied answer is a wrong password. An
            # unreachable or overloaded engine must not read as one.
            if exc.args and exc.args[0] == ER_ACCESS_DENIED:
                return False
            logger.warning("Sign-in check failed: engine unavailable (code %s)",
                           exc.args[0] if exc.args else None)
            raise SignInUnavailableError() from None
        except (OSError, TimeoutError):
            logger.warning("Sign-in check failed: engine unreachable")
            raise SignInUnavailableError() from None

    async def get_user_roles(self, username: str, password: str) -> list[str]:
        """Fetch all granted/applicable roles for this user.

        On the gateway engine the user store holds role assignments; it is read
        as the signed-in user, who may see only their own row.
        """
        if _on_nova():
            return await self._stored_roles(username)
        conn = await asyncmy.connect(
            host=settings.STARROCKS_HOST,
            port=settings.STARROCKS_FE_MYSQL_PORT,
            user=username,
            password=password,
            connect_timeout=5,
        )
        try:
            async with conn.cursor() as cur:
                try:
                    await cur.execute("SELECT ROLE_NAME FROM information_schema.applicable_roles")
                    rows = await cur.fetchall()
                    roles = sorted({str(row[0]) for row in rows if row and row[0]})
                    if roles:
                        return roles
                except Exception:
                    pass

                await cur.execute("SHOW GRANTS")
                rows = await cur.fetchall()
                return sorted(set(self._parse_roles(rows)))
        finally:
            conn.close()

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
        return sorted(row["roles"]) if row else []

    async def _resolve_security_state(self, username: str, password: str) -> dict:
        """Resolve and verify the explicit default role on a real user session."""
        try:
            async with current_engine().connect_as_caller(username, password) as session:
                active_role, assignments = await session.activate_role(None)
        except RoleActivationError as exc:
            raise InvalidCredentialsError(str(exc)) from exc
        roles = list(assignments.assigned_roles)
        return {
            "roles": roles,
            "assigned_roles": roles,
            "default_role": assignments.default_role,
            "active_role": active_role,
            "security_context_version": 1,
        }

    async def login(self, username: str, password: str) -> dict:
        """Full login flow.

        1. Verify credentials against StarRocks
        2. Check if setup is required
        3. Block default password after setup
        4. Create session + JWT

        Returns:
            Login response dict with status, token, user info.
        """
        credential_epoch = await session_store.credential_epoch(username)
        if credential_epoch.startswith("pending:"):
            raise InvalidCredentialsError()
        if _on_nova():
            return await self._login_nova(username, password, credential_epoch)

        # 1. Verify credentials
        if not await self.verify_credentials(username, password):
            raise InvalidCredentialsError()

        # 2. Check setup status
        setup_done = await is_setup_complete()

        # 3. Force setup on first login (nova_admin only)
        if not setup_done and username == "nova_admin":
            security = await self._resolve_security_state(username, password)
            enc_password = encrypt_password(password)
            session_id = await session_store.create(
                username,
                enc_password,
                security["roles"],
                default_role=security["default_role"],
                active_role=security["active_role"],
                credential_epoch=credential_epoch,
            )
            token = create_access_token(username, session_id)
            await write_audit_log(
                event_type="login",
                user_name=username,
                action="LOGIN",
                object_type="user",
                object_name=username,
                status="SUCCESS",
                session_id=session_id,
            active_role=security["active_role"],
            security_context_version=security.get("security_context_version", 1),
            )
            return {
                "status": "SETUP_REQUIRED",
                "access_token": token,
                "token_type": "bearer",
                "user": username,
                **security,
                "message": "First login — set a new admin password",
            }

        # 4. Block default password after setup
        if setup_done and password == "nova" and username == "nova_admin":
            raise DefaultPasswordError()

        # 5. A user created with a generated password must change it at first
        # login. They are authenticated (the credential is valid), but the
        # session is marked so the UI routes them to the change-password screen
        # before anything else. This is the same shape as SETUP_REQUIRED above.
        # The verified default role is resolved once and also names the actor
        # that reads the user's own password-change flag.
        security = await self._resolve_security_state(username, password)
        if await is_must_change_password(self._actor(username, security)):
            enc_password = encrypt_password(password)
            session_id = await session_store.create(
                username,
                enc_password,
                security["roles"],
                default_role=security["default_role"],
                active_role=security["active_role"],
                credential_epoch=credential_epoch,
            )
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
            return {
                "status": "PASSWORD_CHANGE_REQUIRED",
                "access_token": token,
                "token_type": "bearer",
                "user": username,
                **security,
                "message": "Your administrator requires a password change before first use",
            }

        # 6. Normal authenticated session
        enc_password = encrypt_password(password)
        session_id = await session_store.create(
            username,
            enc_password,
            security["roles"],
            default_role=security["default_role"],
            active_role=security["active_role"],
            credential_epoch=credential_epoch,
        )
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
        await self._warm_news(username, session_id, security)

        return {
            "status": "AUTHENTICATED",
            "access_token": token,
            "token_type": "bearer",
            "user": username,
            **security,
        }

    async def switch_role(self, session_id: str, requested_role: str) -> dict:
        session = await session_store.get(session_id)
        if not session:
            raise InvalidCredentialsError("Session expired")

        roles = session.get("assigned_roles") or session.get("roles", [])
        if _on_nova():
            return await self._switch_role_nova(session_id, session, roles, requested_role)
        if requested_role not in roles:
            raise InvalidCredentialsError("Role is not granted to this user")

        password = decrypt_password(session["encrypted_password"])
        try:
            async with current_engine().connect_as_caller(
                session["username"], password
            ) as engine_session:
                active_role, assignments = await engine_session.activate_role(requested_role)
        except RoleActivationError as exc:
            raise InvalidCredentialsError(str(exc)) from exc
        try:
            version = await session_store.set_active_role(session_id, active_role)
        except ValueError:
            raise InvalidCredentialsError("Session changed; sign in again") from None

        return {
            "roles": list(assignments.assigned_roles),
            "assigned_roles": list(assignments.assigned_roles),
            "default_role": assignments.default_role,
            "active_role": active_role,
            "security_context_version": version,
        }

    async def setup(
        self,
        username: str,
        session_id: str,
        new_password: str,
        confirm_password: str,
        current_password: str | None = None,
    ) -> dict:
        """First-login setup: change admin password.

        Only nova_admin can run setup. Only works before setup is marked complete.
        On the gateway engine the session holds no password, so the current one
        is required, as for any password change there.
        """
        if username != "nova_admin":
            raise SetupAlreadyCompleteError("Only nova_admin can run setup")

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

        if _on_nova():
            if not current_password:
                raise InvalidCredentialsError("Enter your current password")
            # The store checks the current password and ends the forced change
            # in the same transaction. The session holds no password to update.
            await self._change_own_password_in_user_store(actor, current_password, new_password)
        else:
            # Change password in StarRocks via root connection
            await _admin().change(
                f"ALTER USER 'nova_admin' IDENTIFIED BY '{self._escape(new_password)}'",
                action="set_password",
                object_type="user",
                object_name="nova_admin",
            )

            # Update session with new encrypted password
            enc_password = encrypt_password(new_password)
            session = await session_store.get(session_id)
            if session:
                # Delete old session, create new with updated password
                roles = session["roles"]
                await session_store.delete(session_id)
                await session_store.create(
                    "nova_admin",
                    enc_password,
                    roles,
                    default_role=session.get("default_role"),
                    active_role=session.get("active_role"),
                )
                # Note: caller should issue new JWT with new session_id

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

        if _on_nova():
            if actor.principal != username:
                raise InvalidCredentialsError("Session expired")
            await self._change_own_password_in_user_store(actor, current_password, new_password)
            return {"status": "PASSWORD_CHANGED", "message": "Password updated successfully"}

        # Verify current password
        if not await self.verify_credentials(username, current_password):
            raise InvalidCredentialsError("Current password is incorrect")

        # Change in StarRocks
        await _admin().change(
            f"ALTER USER '{self._escape(username)}' IDENTIFIED BY '{self._escape(new_password)}'",
            action="set_password",
            object_type="user",
            object_name=username,
        )

        # The requirement is satisfied: clear it so the next login is normal.
        await clear_must_change_password(actor)

        return {"status": "PASSWORD_CHANGED", "message": "Password updated successfully"}

    # ── the LakeSpace engine (ADR-003 D3) ─────────────────────────────────

    @staticmethod
    async def _nova_sign_in(username: str, password: str) -> StoredUser:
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

    async def _login_nova(self, username: str, password: str, credential_epoch: str) -> dict:
        user = await self._nova_sign_in(username, password)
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

    async def _switch_role_nova(
        self, session_id: str, session: dict, roles: list[str], requested_role: str
    ) -> dict:
        wanted = session_role(fold_role(requested_role.strip()))
        if wanted not in roles:
            raise InvalidCredentialsError("Role is not granted to this user")
        try:
            current = SecurityContext.from_session(session)
        except SecurityContextError:
            raise InvalidCredentialsError("Session expired") from None
        # The gateway confirms the role before the session commits to it. The
        # committed switch advances the security context version, so gateway
        # sessions opened for the previous role are never reused.
        await self._confirm_on_gateway(SecurityContext(
            principal=current.principal,
            active_role=wanted,
            session_id=session_id,
            security_context_version=current.security_context_version,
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
        except PasswordRefused:
            raise WeakPasswordError() from None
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

    @staticmethod
    def _parse_roles(grants_rows: list) -> list[str]:
        """Parse StarRocks role-marker assignments from SHOW GRANTS output."""
        return parse_assigned_roles(grants_rows)

    @staticmethod
    def _escape(value: str) -> str:
        """Basic SQL string escaping for identifiers/passwords."""
        return value.replace("'", "\\'").replace("\\", "\\\\")


# Singleton
auth_service = AuthService()
