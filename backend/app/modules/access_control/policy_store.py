"""The LakeSpace policy store's roles, privileges and impersonation, for the app.

ADR-003 D1.1 keeps roles, the role hierarchy and object privileges in
``lakespace_control.lakespace_meta`` (migrations 0068-0070; POLICY_STORE.md). The store is
changed only through its fixed functions, which check the actor, take the
role-change lock, bump the store revision and write the audit record in the
same transaction. This repository calls those functions inside the caller's
actor-bound metadata transaction and returns typed rows; it adds no rule of
its own, so the store's answers (``42501`` not permitted, ``40001`` a stale
revision, ``23503`` a missing or still-used role, ``23514`` a refused grant)
reach the caller as the metadata database's errors.

Callers: the users and roles administration on the LakeSpace engine, and the
user import (D3.6), which writes users through ``LakeSpaceUserRepository``
and reads the roles here. Users and their role assignments are in
``app.modules.auth.user_store``.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal
from uuid import UUID

import psycopg
from psycopg.pq import TransactionStatus

from app.core.metadata_db import MetadataPermissionDenied
from app.modules.access_control.security_context import SecurityContext

Connection = psycopg.AsyncConnection[dict[str, Any]]

#: A grant by name: on the account, a database, or ALL or FUTURE objects of a kind.
Scope = Literal["account", "database", "all", "future"]


@dataclass(frozen=True)
class StoreRole:
    """One role: what it inherits directly, and the row revision a change names."""

    name: str
    comment: str | None
    built_in: bool
    revision: int
    inherits: tuple[str, ...]


@dataclass(frozen=True)
class StoreGrant:
    """One privilege. ``scope`` is ``object`` for a grant on one engine object
    (``object_id`` and ``object_kind`` set); otherwise the grant is by name."""

    scope: str
    privilege: str
    grantee_role: str
    grant_option: bool
    object_id: UUID | None = None
    object_kind: str | None = None
    database: str | None = None
    schema: str | None = None


@dataclass(frozen=True)
class Snapshot:
    """What the store held at one store revision."""

    revision: int
    roles: tuple[StoreRole, ...] = ()
    grants: tuple[StoreGrant, ...] = ()
    impersonations: tuple[tuple[str, str], ...] = ()


class LakeSpacePolicyRepository:
    """The policy store inside the caller's actor-bound metadata transaction.

    Changes need an administrator role (``ACCOUNTADMIN``, ``SECURITYADMIN``,
    ``user_admin`` or ``security_admin``) on the web login; on one object, its
    owner or a holder with grant option may also grant. ``accountadmin`` is
    built in: it is never dropped, and nothing is revoked from it.
    """

    def __init__(self, connection: Connection, actor: SecurityContext) -> None:
        self.connection = connection
        self.actor = actor

    async def _bound(self) -> None:
        if self.connection.info.transaction_status != TransactionStatus.INTRANS:
            raise ValueError("The policy store requires an active metadata transaction")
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

    async def _outcome(self, sql: str, params: tuple[Any, ...]) -> str:
        await self._bound()
        cursor = await self.connection.execute(sql, params)
        row = await cursor.fetchone()
        assert row is not None
        return str(row["outcome"])

    async def _rows(self, sql: str) -> list[dict[str, Any]]:
        await self._bound()
        cursor = await self.connection.execute(sql)
        return list(await cursor.fetchall())

    # ── reading ──────────────────────────────────────────────────────

    async def roles(self) -> Snapshot:
        """Every role and what it inherits directly (administrators and the
        engine's policy reader)."""
        return self._roles(await self._rows("SELECT * FROM lakespace_meta.policy_store_roles()"))

    async def session_roles(self) -> Snapshot:
        """The roles the signed-in person holds and their active role, with
        everything those inherit (0122); any person may read their own."""
        return self._roles(
            await self._rows("SELECT * FROM lakespace_meta.policy_store_session_roles()"))

    @staticmethod
    def _roles(rows: list[dict[str, Any]]) -> Snapshot:
        return Snapshot(
            revision=int(rows[0]["store_revision"]) if rows else 0,
            roles=tuple(
                StoreRole(
                    name=row["role_name"], comment=row["comment"], built_in=row["built_in"],
                    revision=int(row["role_revision"]), inherits=tuple(row["inherits"] or ()),
                )
                for row in rows
            ),
        )

    async def grants(self) -> Snapshot:
        """Every privilege grant."""
        rows = await self._rows("SELECT * FROM lakespace_meta.policy_store_privileges()")
        return Snapshot(
            revision=int(rows[0]["store_revision"]) if rows else 0,
            grants=tuple(
                StoreGrant(
                    scope=row["scope"], privilege=row["privilege"],
                    grantee_role=row["grantee_role"], grant_option=row["grant_option"],
                    object_id=row["object_id"], object_kind=row["object_kind"],
                    database=row["database_name"], schema=row["schema_name"],
                )
                for row in rows
            ),
        )

    async def session_model_grants(self) -> Snapshot:
        """The ``USAGE`` (or ``ALL``) grants on models that reach the caller's
        active role, directly or through the hierarchy (0135): on one model
        (scope ``object``, ``object_id`` the model ID) or on ALL or FUTURE
        models in a database or schema. Any bound person or service actor of
        the workloads that read models may call it."""
        rows = await self._rows(
            "SELECT * FROM lakespace_meta.policy_store_session_model_grants()")
        return Snapshot(
            revision=int(rows[0]["store_revision"]) if rows else 0,
            grants=tuple(
                StoreGrant(
                    scope=row["scope"], privilege=row["privilege"],
                    grantee_role=row["grantee_role"], grant_option=False,
                    object_id=row["object_id"], object_kind="model",
                    database=row["database_name"], schema=row["schema_name"],
                )
                for row in rows
            ),
        )

    async def impersonations(self) -> Snapshot:
        """Every ``IMPERSONATE`` grant, as (role, user)."""
        rows = await self._rows("SELECT * FROM lakespace_meta.policy_store_impersonations()")
        return Snapshot(
            revision=int(rows[0]["store_revision"]) if rows else 0,
            impersonations=tuple((row["grantee_role"], row["user_name"]) for row in rows),
        )

    # ── roles and the hierarchy ──────────────────────────────────────

    async def create_role(self, name: str, comment: str | None = None) -> bool:
        """True when created; False when a role of that name already exists."""
        outcome = await self._outcome(
            "SELECT lakespace_meta.create_role(%s,%s) AS outcome", (name, comment)
        )
        return outcome == "created"

    async def set_role_comment(
        self, name: str, comment: str | None, *, expected_revision: int
    ) -> int:
        """The role's new revision; a changed role is ``MetadataConflict``."""
        return int(await self._outcome(
            "SELECT lakespace_meta.set_role_comment(%s,%s,%s) AS outcome",
            (name, comment, expected_revision),
        ))

    async def drop_role(self, name: str, *, expected_revision: int) -> None:
        """Refused while a user holds the role or it owns an object."""
        await self._bound()
        await self.connection.execute(
            "SELECT lakespace_meta.drop_role(%s,%s)", (name, expected_revision)
        )

    async def grant_role(self, granted: str, grantee: str) -> bool:
        """``grantee`` inherits ``granted``. False when it already did; a cycle is refused."""
        return await self._outcome(
            "SELECT lakespace_meta.grant_role_to_role(%s,%s) AS outcome", (granted, grantee)
        ) == "granted"

    async def revoke_role(self, granted: str, grantee: str) -> bool:
        """False when ``grantee`` did not inherit ``granted``."""
        return await self._outcome(
            "SELECT lakespace_meta.revoke_role_from_role(%s,%s) AS outcome", (granted, grantee)
        ) == "revoked"

    # ── privileges ───────────────────────────────────────────────────

    async def grant_on_object(
        self, object_id: UUID, kind: str, privilege: str, role: str, *,
        grant_option: bool = False,
    ) -> bool:
        """False when nothing changed."""
        return await self._outcome(
            "SELECT lakespace_meta.grant_object_privilege(%s,%s,%s,%s,%s) AS outcome",
            (object_id, kind, privilege, role, grant_option),
        ) == "granted"

    async def revoke_on_object(
        self, object_id: UUID, privilege: str, role: str, *, grant_option_only: bool = False,
    ) -> bool:
        return await self._outcome(
            "SELECT lakespace_meta.revoke_object_privilege(%s,%s,%s,%s) AS outcome",
            (object_id, privilege, role, grant_option_only),
        ) == "revoked"

    async def grant_by_name(
        self, scope: Scope, privilege: str, role: str, *, database: str | None = None,
        schema: str | None = None, kind: str | None = None, grant_option: bool = False,
    ) -> bool:
        """A grant on the account, a database, or ALL or FUTURE objects of ``kind``."""
        return await self._outcome(
            "SELECT lakespace_meta.grant_scope_privilege(%s,%s,%s,%s,%s,%s,%s) AS outcome",
            (scope, database, schema, kind, privilege, role, grant_option),
        ) == "granted"

    async def revoke_by_name(
        self, scope: Scope, privilege: str, role: str, *, database: str | None = None,
        schema: str | None = None, kind: str | None = None, grant_option_only: bool = False,
    ) -> bool:
        return await self._outcome(
            "SELECT lakespace_meta.revoke_scope_privilege(%s,%s,%s,%s,%s,%s,%s) AS outcome",
            (scope, database, schema, kind, privilege, role, grant_option_only),
        ) == "revoked"

    # ── impersonation ────────────────────────────────────────────────

    async def grant_impersonation(self, user: str, role: str) -> bool:
        return await self._outcome(
            "SELECT lakespace_meta.grant_impersonation(%s,%s) AS outcome", (user, role)
        ) == "granted"

    async def revoke_impersonation(self, user: str, role: str) -> bool:
        return await self._outcome(
            "SELECT lakespace_meta.revoke_impersonation(%s,%s) AS outcome", (user, role)
        ) == "revoked"
