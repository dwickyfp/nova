"""LakeSpace's own user store and sign-in (ADR-003 D3), prepared for the LakeSpace engine.

Users, their Argon2id password hashes, password and lock state, and their
roles live in PostgreSQL (``lakespace_meta.lakespace_users`` and
``lakespace_meta.lakespace_user_roles``, migration 0065). Role names are stored folded
to lowercase, as LakeSpace names roles (``fold_role``).

Sign-in verifies a password against the store, then opens the caller's
identity with exactly one active role, chosen from the user's stored roles
(the default role unless another assigned one is asked for). That identity is
what the app asserts to the LakeSpace gateway (``open_user_session``): the
gateway never sees a password.

On the LakeSpace engine (``LAKESPACE_ENGINE=lakespace``) product sign-in, role switch and
password change use this store (``auth/service.py``). On StarRocks, the
default until the W5 cutover, StarRocks still authenticates users.
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any, Literal

import psycopg
from psycopg.pq import TransactionStatus

from app.core.metadata_db import MetadataConflict, MetadataDatabase, MetadataPermissionDenied
from app.modules.access_control.security_context import SecurityContext
from app.modules.auth.passwords import (
    PasswordReused,
    hash_password,
    in_password_history,
    validate_new_password,
    verify_password,
)
from app.sql_frontend.engine.assertion import AssertionKey, fold_role
from app.sql_frontend.engine.gateway import GatewayClient
from app.sql_frontend.engine.lakespace import LakeSpaceSession, open_lakespace_session

#: The SERVICE actor sign-in reads credentials as. Row security lets it call
#: the two sign-in functions and nothing else.
SIGN_IN_ACTOR = SecurityContext("lakespace-sign-in", "LAKESPACE_WORKER", principal_type="SERVICE")

Connection = psycopg.AsyncConnection[dict[str, Any]]
Outcome = Literal["signed_in", "refused", "locked", "stale", "unknown"]

_USER_COLUMNS = (
    "user_name, has_password, must_change_password, locked, failed_sign_ins, default_role, "
    "revision, password_changed_at, created_by, created_at, updated_by, updated_at"
)


class SignInRefused(Exception):
    """Sign-in failed. Deliberately says nothing about why."""

    def __init__(self) -> None:
        super().__init__("The user name or password is not correct")


class RoleNotAssigned(Exception):
    """The requested role is not one of the user's roles."""

    def __init__(self) -> None:
        super().__init__("The role is not assigned to this user")


class PasswordChangeRequired(Exception):
    """The user must choose a new password before using data."""

    def __init__(self) -> None:
        super().__init__("A new password is required before continuing")


@dataclass(frozen=True, slots=True)
class StoredUser:
    """A signed-in user as the store knows them. Never carries a hash."""

    name: str
    roles: frozenset[str]
    default_role: str
    must_change_password: bool

    def identity(
        self, *, session_id: str, role: str | None = None, security_context_version: int = 1,
    ) -> SecurityContext:
        """The session identity with exactly one active role from the stored roles.

        The role is folded as LakeSpace stores it; without one, the default role.
        Fails closed (``RoleNotAssigned``) on a role the user does not hold.
        """
        active = fold_role(role.strip()) if role is not None else self.default_role
        if active not in self.roles:
            raise RoleNotAssigned()
        return SecurityContext(
            principal=self.name,
            active_role=active,
            session_id=session_id,
            security_context_version=security_context_version,
        )


def open_user_session(
    client: GatewayClient, key: AssertionKey, user: StoredUser, identity: SecurityContext,
) -> LakeSpaceSession:
    """Open a signed-in user's gateway session by identity assertion (ADR-003 D3.4).

    Fails closed unless the identity is this user, its active role (folded)
    is one of their stored roles and they have no forced password change.
    The assertion is signed where every LakeSpace session's is,
    ``open_lakespace_session``. Blocking (a Flight handshake); async callers use
    ``asyncio.to_thread``.
    """
    role = fold_role(identity.active_role)
    if identity.principal != user.name or identity.principal_type != "USER":
        raise SignInRefused()
    if role not in user.roles:
        raise RoleNotAssigned()
    if user.must_change_password:
        raise PasswordChangeRequired()
    if identity.session_id is None:
        raise ValueError("An identity assertion names the LakeSpace session")
    return open_lakespace_session(
        client,
        key,
        principal=user.name,
        role=role,
        security_context_version=identity.security_context_version,
        session=identity.session_id,
    )


#: Built-in roles the application names in upper case (role gates, audit,
#: metadata grants and row-level security compare these names exactly).
_CANONICAL_SYSTEM_ROLES = {name.lower(): name for name in ("ACCOUNTADMIN", "SECURITYADMIN")}


def session_role(role: str) -> str:
    """The name a LakeSpace session carries for a stored (folded) role.

    The user store and the gateway keep role names folded to lowercase; the
    application names its built-in system roles in upper case. A session
    carries the application's name so every role check and the metadata actor
    role match; the gateway assertion folds it again (``fold_role``).
    """
    return _CANONICAL_SYSTEM_ROLES.get(fold_role(role), role)


def _folded_roles(roles: Iterable[str]) -> list[str]:
    folded = sorted({fold_role(role.strip()) for role in roles})
    if not folded or any(not role for role in folded):
        raise ValueError("A user holds at least one named role")
    return folded


class LakeSpaceUserRepository:
    """The user store inside the caller's actor-bound metadata transaction.

    Administration needs an administrator role (``ACCOUNTADMIN``,
    ``SECURITYADMIN``, ``user_admin`` or ``security_admin``); anything about
    an ``accountadmin`` holder needs ``ACCOUNTADMIN``. Row security and the
    0065 triggers enforce both; this class names the revision it read, so a
    concurrent change is a conflict, never a silent overwrite.
    """

    def __init__(self, connection: Connection, actor: SecurityContext) -> None:
        self.connection = connection
        self.actor = actor

    async def _bound(self) -> None:
        if self.connection.info.transaction_status != TransactionStatus.INTRANS:
            raise ValueError("The user store requires an active metadata transaction")
        cursor = await self.connection.execute(
            "SELECT current_setting('lakespace.principal',true)=%s "
            "AND current_setting('lakespace.active_role',true)=%s "
            "AND current_setting('lakespace.security_context_version',true)=%s "
            "AND current_setting('lakespace.principal_type',true)=%s AS valid",
            (self.actor.principal, self.actor.active_role,
             str(self.actor.security_context_version), self.actor.principal_type),
        )
        row = await cursor.fetchone()
        if not row or row["valid"] is not True:
            raise MetadataPermissionDenied()

    async def _one(self, query: str, params: tuple[Any, ...]) -> dict[str, Any] | None:
        cursor = await self.connection.execute(query, params)
        return await cursor.fetchone()

    # ── reading ──────────────────────────────────────────────────────

    async def user_inventory(self) -> list[dict[str, Any]]:
        await self._bound()
        cursor = await self.connection.execute(
            "SELECT u.user_name,u.has_password,u.locked,u.default_role,u.revision,"
            "array(SELECT r.role_name FROM lakespace_meta.lakespace_user_roles r "
            "WHERE r.user_name=u.user_name ORDER BY r.role_name) AS roles "
            "FROM lakespace_meta.lakespace_users u ORDER BY u.user_name"
        )
        return await cursor.fetchall()

    async def known_roles(self) -> set[str]:
        """The roles the policy store has (0068), by their stored names; a
        user is granted only these (0069). Administrators only."""
        await self._bound()
        cursor = await self.connection.execute(
            "SELECT role_name FROM lakespace_meta.policy_store_roles()"
        )
        return {row["role_name"] for row in await cursor.fetchall()}

    async def user(self, name: str) -> dict[str, Any] | None:
        """One user's state and roles, without any password material."""
        await self._bound()
        row = await self._one(
            f"SELECT {_USER_COLUMNS} FROM lakespace_meta.lakespace_users WHERE "
            "user_name=%s", (name,),
        )
        if row is None:
            return None
        cursor = await self.connection.execute(
            "SELECT role_name FROM lakespace_meta.lakespace_user_roles WHERE user_name=%s "
            "ORDER BY role_name", (name,),
        )
        row["roles"] = [role["role_name"] for role in await cursor.fetchall()]
        return row

    async def users(self) -> list[dict[str, Any]]:
        """Every user's state and roles, by name, without any password material.
        Administrators see every user; anyone else only themself."""
        await self._bound()
        cursor = await self.connection.execute(
            f"SELECT {', '.join('u.' + c.strip() for c in _USER_COLUMNS.split(','))}, "
            "coalesce(array_agg(r.role_name ORDER BY r.role_name) "
            "FILTER (WHERE r.role_name IS NOT NULL), '{}') AS roles "
            "FROM lakespace_meta.lakespace_users u "
            "LEFT JOIN lakespace_meta.lakespace_user_roles r ON r.user_name=u.user_name "
            "GROUP BY u.user_name ORDER BY u.user_name"
        )
        return [{**row, "roles": list(row["roles"])} for row in await cursor.fetchall()]

    async def role_holders(self, role: str) -> list[str]:
        """The users granted ``role`` directly, by name. Administrators only."""
        await self._bound()
        cursor = await self.connection.execute(
            "SELECT user_name FROM lakespace_meta.lakespace_user_roles WHERE role_name=%s "
            "ORDER BY user_name", (fold_role(role.strip()),),
        )
        return [row["user_name"] for row in await cursor.fetchall()]

    async def accountadmin_holders(self) -> list[str]:
        """The unlocked users who hold ``accountadmin``, by name."""
        await self._bound()
        cursor = await self.connection.execute(
            "SELECT u.user_name FROM lakespace_meta.lakespace_users u "
            "JOIN lakespace_meta.lakespace_user_roles r ON r.user_name=u.user_name "
            "WHERE r.role_name='accountadmin' AND NOT u.locked ORDER BY u.user_name",
        )
        return [row["user_name"] for row in await cursor.fetchall()]

    # ── administration ───────────────────────────────────────────────

    async def create_user(
        self, name: str, *, roles: Iterable[str], default_role: str,
        password: str | None = None, must_change_password: bool = True,
    ) -> dict[str, Any]:
        """A new user with their roles. Without a password they cannot sign in
        until one is set (a user carried over from StarRocks)."""
        await self._bound()
        folded = _folded_roles(roles)
        default = fold_role(default_role.strip())
        password_hash = await asyncio.to_thread(hash_password, password) if password else None
        await self.connection.execute(
            "INSERT INTO lakespace_meta.lakespace_users "
            "(user_name,password_hash,must_change_password,default_role) VALUES (%s,%s,%s,%s)",
            (name, password_hash, must_change_password, default),
        )
        for role in folded:
            await self.connection.execute(
                "INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name) VALUES "
                "(%s,%s)",
                (name, role),
            )
        created = await self.user(name)
        assert created is not None
        return created

    async def _change(
        self, name: str, assignments: str, params: tuple[Any, ...], expected_revision: int,
    ) -> int:
        if type(expected_revision) is not int or expected_revision < 1:
            raise ValueError("A positive revision is required")
        row = await self._one(
            f"UPDATE lakespace_meta.lakespace_users SET {assignments} "
            "WHERE user_name=%s AND revision=%s RETURNING revision",
            (*params, name, expected_revision),
        )
        if row is None:
            raise MetadataConflict()
        return int(row["revision"])

    async def _refuse_reused(self, name: str, password: str, expected_revision: int) -> None:
        """Refuse ``password`` when it is one of ``name``'s last three.

        The history is read with the user's revision in one statement; a
        revision other than the one the change names is a conflict, so the
        change that follows (``_change``) cannot pass against a history another
        change has moved on. Every refusal reads the same (``PasswordReused``).
        """
        row = await self._one(
            "SELECT verifiers, revision FROM lakespace_meta.user_password_history(%s)", (name,),
        )
        if row is None or int(row["revision"]) != expected_revision:
            raise MetadataConflict()
        if await asyncio.to_thread(in_password_history, list(row["verifiers"]), password):
            raise PasswordReused()

    async def set_password(
        self, name: str, password: str, *, expected_revision: int,
        must_change_password: bool = True,
    ) -> int:
        """An administrator sets a password; by default the user must change it.

        A password that is one of the user's last three is ``PasswordReused``.
        """
        await self._bound()
        validate_new_password(password)
        await self._refuse_reused(name, password, expected_revision)
        password_hash = await asyncio.to_thread(hash_password, password)
        return await self._change(
            name, "password_hash=%s, must_change_password=%s",
            (password_hash, must_change_password), expected_revision,
        )

    async def set_must_change_password(
        self, name: str, required: bool, *, expected_revision: int,
    ) -> int:
        """Require, or stop requiring, a password change at the next sign-in."""
        await self._bound()
        return await self._change(
            name, "must_change_password=%s", (required,), expected_revision,
        )

    async def set_locked(self, name: str, locked: bool, *, expected_revision: int) -> int:
        await self._bound()
        return await self._change(name, "locked=%s", (locked,), expected_revision)

    async def set_default_role(self, name: str, role: str, *, expected_revision: int) -> int:
        await self._bound()
        return await self._change(
            name, "default_role=%s", (fold_role(role.strip()),), expected_revision,
        )

    async def grant_role(self, name: str, role: str) -> None:
        await self._bound()
        await self.connection.execute(
            "INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name) VALUES (%s,%s)",
            (name, _folded_roles([role])[0]),
        )

    async def revoke_role(self, name: str, role: str) -> bool:
        await self._bound()
        row = await self._one(
            "DELETE FROM lakespace_meta.lakespace_user_roles WHERE user_name=%s AND role_name=%s "
            "RETURNING role_name", (name, fold_role(role.strip())),
        )
        return row is not None

    async def remove_user(self, name: str, *, expected_revision: int) -> None:
        await self._bound()
        row = await self._one(
            "DELETE FROM lakespace_meta.lakespace_users WHERE user_name=%s AND revision=%s "
            "RETURNING user_name", (name, expected_revision),
        )
        if row is None:
            raise MetadataConflict()

    # ── the user themself ────────────────────────────────────────────

    async def change_own_password(self, current: str, new: str) -> int:
        """The signed-in user replaces their password, which ends a forced change.

        The current password is checked first; a wrong one is ``SignInRefused``.
        A new password that is one of their last three is ``PasswordReused``.
        """
        await self._bound()
        credential = await self.credential(self.actor.principal)
        matched, _ = await asyncio.to_thread(
            verify_password, credential["password_hash"] if credential else None, current,
        )
        if not matched or credential is None:
            raise SignInRefused()
        validate_new_password(new)
        await self._refuse_reused(self.actor.principal, new, int(credential["revision"]))
        password_hash = await asyncio.to_thread(hash_password, new)
        return await self._change(
            self.actor.principal, "password_hash=%s, must_change_password=false",
            (password_hash,), int(credential["revision"]),
        )

    # ── sign-in ──────────────────────────────────────────────────────

    async def credential(self, name: str) -> dict[str, Any] | None:
        """The stored hash, state and roles for sign-in. Never leaves this module."""
        await self._bound()
        return await self._one(
            "SELECT password_hash, must_change_password, locked, default_role, roles, revision "
            "FROM lakespace_meta.user_sign_in_credential(%s)", (name,),
        )

    async def record_sign_in(
        self, name: str, *, revision: int, succeeded: bool, rehash: str | None,
    ) -> Outcome:
        await self._bound()
        row = await self._one(
            "SELECT lakespace_meta.user_sign_in_recorded(%s,%s,%s,%s) AS outcome",
            (name, revision, succeeded, rehash),
        )
        assert row is not None
        return row["outcome"]

    async def audit_sign_in(self, name: str, *, signed_in: bool, reason: str) -> None:
        """One redacted authentication event per attempt, success or refusal."""
        await self._bound()
        await self.connection.execute(
            "INSERT INTO lakespace_meta.audit_log "
            "(query_id,event_type,object_type,object_name,action,status,decision,error_message) "
            "VALUES "
            "(gen_random_uuid()::text,'authentication','lakespace_user',%s,'SIGN_IN',%s,%s,%s)",
            (name[:512], "SUCCESS" if signed_in else "REFUSED",
             "ALLOW" if signed_in else "DENY", None if signed_in else reason),
        )


class LakeSpaceSignIn:
    """Password sign-in against the user store, as the sign-in service actor.

    The credential is read in one short transaction, the password verified
    outside any transaction (Argon2 is deliberately slow), and the outcome
    recorded against the revision that was verified: a password changed in
    between makes the attempt ``stale`` and refused. Every attempt is audited
    without the password or hash.
    """

    def __init__(self, database: MetadataDatabase) -> None:
        self._database = database

    async def authenticate(self, name: str, password: str, *, request_id: str = "") -> StoredUser:
        async with self._database.transaction(
            SIGN_IN_ACTOR, read_only=True, request_id=request_id,
        ) as connection:
            credential = await LakeSpaceUserRepository(connection, SIGN_IN_ACTOR).credential(name)
        stored = credential["password_hash"] if credential else None
        matched, rehash = await asyncio.to_thread(verify_password, stored, password)
        async with self._database.transaction(
            SIGN_IN_ACTOR, request_id=request_id,
        ) as connection:
            repository = LakeSpaceUserRepository(connection, SIGN_IN_ACTOR)
            outcome: Outcome = "unknown"
            if credential is not None:
                outcome = await repository.record_sign_in(
                    name, revision=int(credential["revision"]),
                    succeeded=matched, rehash=rehash,
                )
            signed_in = outcome == "signed_in"
            await repository.audit_sign_in(name, signed_in=signed_in, reason=outcome)
        if not signed_in or credential is None:
            raise SignInRefused()
        return StoredUser(
            name=name,
            roles=frozenset(credential["roles"]),
            default_role=credential["default_role"],
            must_change_password=bool(credential["must_change_password"]),
        )
