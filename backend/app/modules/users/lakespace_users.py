"""User administration on the LakeSpace engine, over the PG user store.

On LakeSpace users, their Argon2id password hashes and their roles live in
``lakespace_meta`` (ADR-003 D3, migration 0065); StarRocks does not sign them in.
The users router sends its user endpoints here and answers in the shapes of
the StarRocks path, so the Access pages work on either engine.

Every call runs in the caller's actor-bound metadata transaction. Row
security and the 0065 triggers check the administrator again and keep at
least one unlocked ``accountadmin`` holder; a change names the revision it
read, so a concurrent change is a conflict (409), never an overwrite.

A LakeSpace user has exactly one default role and no host, connection limit
or StarRocks session properties: a request that sets those is refused rather
than ignored. A new user must change their password at the next sign-in when
the administrator asks for it; a reset password always must be changed.
"""

from __future__ import annotations

import secrets
import string
from typing import Any

from app.common import legacy_principals
from app.common.metadata_audit import AuditReader, audit_filter
from app.core.metadata_runtime import metadata_db
from app.core.metadata_scope import metadata_transaction, scoped_transaction
from app.core.redis import session_store
from app.modules.access_control.security_context import SecurityContext
from app.modules.auth.session_roles import role_change
from app.modules.auth.user_store import LakeSpaceUserRepository
from app.modules.users.schemas import UserCreate, UserUpdate
from app.sql_frontend.engine.assertion import fold_role

#: Users the administration never changes (the StarRocks path's list).
PROTECTED_USERS = set(legacy_principals.PRIVILEGED)


class UserAdminError(ValueError):
    """A request the user administration refuses before the store is asked."""


def _identity(name: str) -> dict[str, str]:
    return {"username": name, "host": "%", "identity": f"'{name}'@'%'"}


def _response(row: dict[str, Any], last_login: str | None = None) -> dict[str, Any]:
    """A stored user in the ``UserResponse`` shape."""
    password = bool(row["has_password"])
    return {
        **_identity(row["user_name"]),
        "is_protected": row["user_name"] in PROTECTED_USERS,
        "roles": list(row["roles"]),
        "default_roles": [row["default_role"]],
        "default_role_mode": "explicit",
        "auth_plugin": None,
        "auth_mode": "native_password" if password else "none",
        "password_enabled": password,
        "last_login": last_login,
        "properties": {},
        "locked": bool(row["locked"]),
        "lock_revision": int(row["revision"]),
    }


def _host(host: str) -> None:
    if host != "%":
        raise UserAdminError("LakeSpace users have no host; use '%'")


def _no_engine_properties(
    max_user_connections: int | None, catalog: str | None, database: str | None,
    session_properties: dict[str, str], clear_properties: list[str] | None = None,
) -> None:
    if (max_user_connections is not None or catalog is not None or database is not None
            or session_properties or clear_properties):
        raise UserAdminError(
            "Connection limits and session properties are not available on the LakeSpace engine"
        )


def _protect(name: str) -> None:
    if name in PROTECTED_USERS:
        raise PermissionError(f"Cannot modify protected user '{name}'")


def generated_password() -> str:
    """16 letters and digits, at least one of them a digit (the password rule)."""
    alphabet = string.ascii_letters + string.digits
    while True:
        password = "".join(secrets.choice(alphabet) for _ in range(16))
        if any(character in string.digits for character in password):
            return password


class LakeSpaceUserAdmin:
    """The users router's user endpoints on the LakeSpace engine."""

    async def _last_logins(self) -> dict[str, str]:
        async with scoped_transaction(read_only=True) as scope:
            stamps = await AuditReader(scope.connection).latest_by_user(
                audit_filter(event_type="login", status="SUCCESS")
            )
        return {name: str(stamp) for name, stamp in stamps.items()}

    async def list_users(self, actor: SecurityContext) -> list[dict[str, Any]]:
        async with metadata_db().transaction(actor, read_only=True) as connection:
            rows = await LakeSpaceUserRepository(connection, actor).users()
        logins = await self._last_logins()
        return [_response(row, logins.get(row["user_name"])) for row in rows]

    async def _stored(self, actor: SecurityContext, name: str) -> dict[str, Any]:
        async with metadata_db().transaction(actor, read_only=True) as connection:
            row = await LakeSpaceUserRepository(connection, actor).user(name)
        if row is None:
            raise UserAdminError(f"User '{name}@%' not found")
        return row

    async def detail(self, actor: SecurityContext, name: str, host: str = "%") -> dict[str, Any]:
        _host(host)
        row = await self._stored(actor, name)
        logins = await self._last_logins()
        return {
            **_response(row, logins.get(name)),
            "grants": [
                {"name": role, "granted_at": None, "granted_to": "USER", "granted_on": "ROLE",
                 "granted_by": "SYSTEM", "grant_type": "ROLE"}
                for role in row["roles"]
            ],
        }

    async def grants(self, actor: SecurityContext, name: str, host: str = "%") -> list[str]:
        _host(host)
        row = await self._stored(actor, name)
        return [f"GRANT ROLE {role} TO USER {name}" for role in row["roles"]]

    async def authentication(self, actor: SecurityContext, name: str, host: str = "%") -> dict:
        _host(host)
        row = await self._stored(actor, name)
        password = bool(row["has_password"])
        return {**_identity(name), "password_enabled": password, "auth_plugin": None,
                "auth_mode": "native_password" if password else "none", "plugin_user": None}

    async def default_roles(self, actor: SecurityContext, name: str, host: str = "%") -> dict:
        _host(host)
        row = await self._stored(actor, name)
        return {**_identity(name), "mode": "explicit", "roles": [row["default_role"]]}

    async def create(self, actor: SecurityContext, body: UserCreate) -> dict[str, Any]:
        _host(body.host)
        _no_engine_properties(body.max_user_connections, body.catalog, body.database,
                              body.session_properties)
        _protect(body.username)
        default = body.default_roles[0]
        roles = {fold_role(r.strip()) for r in body.granted_roles} | {fold_role(default.strip())}
        # Joins the caller's transaction, so the router's settings for the new
        # account (display name, News) commit or roll back with it.
        async with metadata_transaction(actor) as scope:
            row = await LakeSpaceUserRepository(scope.connection, actor).create_user(
                body.username, roles=roles, default_role=default, password=body.password,
                must_change_password=body.require_password_change,
            )
        return _response(row)

    async def update(
        self, actor: SecurityContext, name: str, body: UserUpdate, host: str = "%"
    ) -> list[str]:
        """The changes made, in order; all in one transaction."""
        _host(host)
        _no_engine_properties(body.max_user_connections, body.catalog, body.database,
                              body.session_properties, body.clear_properties)
        _protect(name)
        done: list[str] = []
        # A new password ends every session of the user: sign-in and existing
        # sessions stay refused until the store confirms the change.
        fence = (
            await session_store.begin_password_reset(name) if body.password is not None else None
        )
        # A revoked role leaves the user's open sessions: each re-reads its
        # roles, and one whose active role was revoked must choose another.
        async with role_change(actor) as roles_changed:
            if body.granted_roles_remove:
                await roles_changed.affect([name])
            async with metadata_db().transaction(actor) as connection:
                users = LakeSpaceUserRepository(connection, actor)
                current = await users.user(name)
                if current is None:
                    raise UserAdminError(f"User '{name}@%' not found")
                for role in body.granted_roles_add:
                    await users.grant_role(name, role)
                    done.append(f"GRANT ROLE {fold_role(role.strip())}")
                revision = int(current["revision"])
                if body.default_role_mode is not None:
                    revision = await users.set_default_role(
                        name, body.default_roles[0], expected_revision=revision
                    )
                    done.append(f"SET DEFAULT ROLE {fold_role(body.default_roles[0].strip())}")
                for role in body.granted_roles_remove:
                    if not await users.revoke_role(name, role):
                        raise UserAdminError(f"User '{name}' does not hold role '{role}'")
                    done.append(f"REVOKE ROLE {fold_role(role.strip())}")
                if body.password is not None:
                    revision = await users.set_password(
                        name, body.password, expected_revision=revision
                    )
                    done.append("SET PASSWORD")
        if fence is not None:
            await session_store.finish_password_reset(name, fence)
        return done

    async def reset_password(self, actor: SecurityContext, name: str, host: str = "%") -> str:
        """A new random password the user must change at the next sign-in."""
        _host(host)
        _protect(name)
        password = generated_password()
        # Every session of the user ends; until the store confirms the new
        # password, sign-in and existing sessions stay refused.
        fence = await session_store.begin_password_reset(name)
        async with metadata_db().transaction(actor) as connection:
            users = LakeSpaceUserRepository(connection, actor)
            current = await users.user(name)
            if current is None:
                raise UserAdminError(f"User '{name}@%' not found")
            await users.set_password(name, password, expected_revision=int(current["revision"]))
        await session_store.finish_password_reset(name, fence)
        return password

    async def drop(self, actor: SecurityContext, name: str, host: str = "%") -> None:
        _host(host)
        _protect(name)
        async with metadata_db().transaction(actor) as connection:
            users = LakeSpaceUserRepository(connection, actor)
            current = await users.user(name)
            if current is None:
                raise UserAdminError(f"User '{name}@%' not found")
            await users.remove_user(name, expected_revision=int(current["revision"]))


lakespace_user_admin = LakeSpaceUserAdmin()
