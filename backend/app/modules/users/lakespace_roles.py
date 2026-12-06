"""Role administration on the LakeSpace engine, over the PG policy store.

On LakeSpace (``signs_in_by_identity``) roles, the role hierarchy, privileges
and users' roles live in ``nova_meta`` (ADR-003 D1.1, D3; POLICY_STORE.md),
and the gateway reads them from there. The users router sends its role
endpoints here instead of to StarRocks and Ranger, and answers in the same
shapes, so the Access pages work on either engine.

Every call runs in the caller's actor-bound metadata transaction. The store
checks the administrator again, refuses a change to ``accountadmin``, takes
its lock, bumps its revision and writes the audit record in the same
transaction; its refusals reach the caller as the metadata errors (403, 409).
The ``ACCOUNTADMIN`` guards of the StarRocks path are kept here as well.

Privilege changes from these pages name Ranger table resources; on LakeSpace a
grant on one object is keyed by the engine object ID, which this page does not
resolve, so they are refused explicitly until that lands (W5 R2).
"""

from __future__ import annotations

from typing import Any

from app.core.metadata_runtime import metadata_db
from app.modules.access_control.policy_store import LakeSpacePolicyRepository, StoreGrant
from app.modules.access_control.security_context import SecurityContext
from app.modules.auth.user_store import LakeSpaceUserRepository
from app.sql_frontend.engine.assertion import fold_role

#: Roles the store protects: built in, never dropped, nothing revoked from them.
_PROTECTED = "accountadmin"


class RoleAdminError(ValueError):
    """A request the role administration refuses before the store is asked."""


def _name(role: str) -> str:
    name = fold_role(role.strip())
    if not name:
        raise RoleAdminError("A role name is required")
    return name


def _flags(name: str, built_in: bool) -> dict[str, bool]:
    protected = name == _PROTECTED
    return {
        "is_builtin": built_in,
        "is_protected": protected,
        "is_mutable": not built_in and not protected,
    }


def _privilege(grant: StoreGrant) -> dict[str, Any]:
    """A store grant in the shape the Access pages read for a Ranger grant."""
    if grant.scope == "object":
        object_type, name = (grant.object_kind or "").upper(), str(grant.object_id)
    elif grant.scope in ("all", "future"):
        object_type = f"{grant.scope.upper()} {(grant.object_kind or '').upper()}"
        name = grant.schema or ""
    else:
        object_type, name = grant.scope.upper(), grant.schema or ""
    return {
        "GRANTEE": grant.grantee_role,
        "OBJECT_CATALOG": "",
        "OBJECT_DATABASE": grant.database or "",
        "OBJECT_NAME": name,
        "OBJECT_TYPE": object_type,
        "PRIVILEGE_TYPE": grant.privilege,
        "IS_GRANTABLE": "YES" if grant.grant_option else "NO",
        "POLICY_NAME": None,
        "AUTHORIZATION_PROVIDER": "LakeSpace",
    }


class LakeSpaceRoleAdmin:
    """The users router's role endpoints on the LakeSpace engine."""

    async def list_roles(self, actor: SecurityContext) -> list[dict[str, Any]]:
        async with metadata_db().transaction(actor, read_only=True) as connection:
            snapshot = await LakeSpacePolicyRepository(connection, actor).roles()
        return [{"name": role.name, **_flags(role.name, role.built_in)}
                for role in snapshot.roles]

    async def create_role(self, actor: SecurityContext, role: str) -> str:
        name = _name(role)
        async with metadata_db().transaction(actor) as connection:
            created = await LakeSpacePolicyRepository(connection, actor).create_role(name)
        if not created:
            raise RoleAdminError(f"Role '{name}' already exists")
        return name

    async def drop_role(self, actor: SecurityContext, role: str) -> None:
        name = _name(role)
        if name == _PROTECTED:
            raise PermissionError("ACCOUNTADMIN is immutable")
        async with metadata_db().transaction(actor) as connection:
            policy = LakeSpacePolicyRepository(connection, actor)
            current = {r.name: r for r in (await policy.roles()).roles}.get(name)
            if current is None:
                raise RoleAdminError(f"Role '{name}' does not exist")
            await policy.drop_role(name, expected_revision=current.revision)

    async def members(self, actor: SecurityContext, role: str) -> dict[str, Any]:
        name = _name(role)
        async with metadata_db().transaction(actor, read_only=True) as connection:
            roles = (await LakeSpacePolicyRepository(connection, actor).roles()).roles
            holders = await LakeSpaceUserRepository(connection, actor).role_holders(name)
        inherits = next((r.inherits for r in roles if r.name == name), ())
        return {
            "users": [
                {"username": user, "host": "%", "identity": f"'{user}'@'%'"}
                for user in holders
            ],
            # What the role inherits (StarRocks: roles granted to it), and the
            # roles that inherit it (roles it is granted to).
            "nested_roles": sorted(inherits),
            "parent_roles": sorted(r.name for r in roles if name in r.inherits),
        }

    async def privileges(self, actor: SecurityContext, role: str) -> list[dict[str, Any]]:
        name = _name(role)
        async with metadata_db().transaction(actor, read_only=True) as connection:
            grants = (await LakeSpacePolicyRepository(connection, actor).grants()).grants
        return [_privilege(g) for g in grants if g.grantee_role == name]

    async def detail(self, actor: SecurityContext, role: str) -> dict[str, Any]:
        name = _name(role)
        async with metadata_db().transaction(actor, read_only=True) as connection:
            roles = (await LakeSpacePolicyRepository(connection, actor).roles()).roles
        current = next((r for r in roles if r.name == name), None)
        if current is None:
            raise RoleAdminError(f"Role '{name}' does not exist")
        privileges = await self.privileges(actor, name)
        return {
            "name": name,
            **_flags(name, current.built_in),
            "comment": current.comment,
            "members": await self.members(actor, name),
            "privileges": privileges,
            "grants": [
                f"{p['PRIVILEGE_TYPE']} ON {p['OBJECT_TYPE']} "
                f"{'.'.join(x for x in (p['OBJECT_DATABASE'], p['OBJECT_NAME']) if x)}".rstrip()
                for p in privileges
            ],
        }

    async def add_member(
        self, actor: SecurityContext, role: str, *, member_type: str, member: str
    ) -> None:
        """A user is granted ``role``; for a role member, ``role`` comes to
        inherit it (StarRocks ``GRANT member TO ROLE role``)."""
        name = _name(role)
        async with metadata_db().transaction(actor) as connection:
            if member_type == "user":
                await LakeSpaceUserRepository(connection, actor).grant_role(member.strip(), name)
                return
            child = _name(member)
            if _PROTECTED in {name, child}:
                raise PermissionError("ACCOUNTADMIN hierarchy is immutable")
            await LakeSpacePolicyRepository(connection, actor).grant_role(child, name)

    async def remove_member(
        self, actor: SecurityContext, role: str, *, member_type: str, member: str
    ) -> None:
        name = _name(role)
        async with metadata_db().transaction(actor) as connection:
            if member_type == "user":
                if name == _PROTECTED:
                    raise PermissionError("ACCOUNTADMIN membership cannot be revoked here")
                if not await LakeSpaceUserRepository(connection, actor).revoke_role(
                    member.strip(), name
                ):
                    raise RoleAdminError(f"User '{member}' does not hold role '{name}'")
                return
            child = _name(member)
            if _PROTECTED in {name, child}:
                raise PermissionError("ACCOUNTADMIN hierarchy is immutable")
            if not await LakeSpacePolicyRepository(connection, actor).revoke_role(child, name):
                raise RoleAdminError(f"Role '{name}' does not inherit role '{child}'")


lakespace_role_admin = LakeSpaceRoleAdmin()
