"""Role administration on the LakeSpace engine, over the PG policy store.

On LakeSpace (``signs_in_by_identity``) roles, the role hierarchy, privileges
and users' roles live in ``lakespace_meta`` (ADR-003 D1.1, D3; POLICY_STORE.md),
and the gateway reads them from there. The users router sends its role
endpoints here instead of to StarRocks, and answers in the same
shapes, so the Access pages work on either engine.

Every call runs in the caller's actor-bound metadata transaction. The store
checks the administrator again, refuses a change to ``accountadmin``, takes
its lock, bumps its revision and writes the audit record in the same
transaction; its refusals reach the caller as the metadata errors (403, 409).
The ``ACCOUNTADMIN`` guards of the StarRocks path are kept here as well.

Privileges are keyed by the engine object ID in the store, which only the
engine names, so they are listed and changed through the caller's own engine
session: ``SHOW GRANTS TO ROLE`` lists them with live names, and ``GRANT`` and
``REVOKE`` change them; the store checks the caller again. The request and
response shapes are the Access Control ones, read with the LakeSpace meaning: the
catalog is the LakeSpace database, the database is the schema, and the object
name is the object.
"""

from __future__ import annotations

import re
from typing import Any

from app.core.exceptions import LakeSpaceException
from app.core.metadata_runtime import metadata_db
from app.modules.access_control.policy_store import LakeSpacePolicyRepository
from app.modules.access_control.security_context import SecurityContext
from app.modules.auth.session_roles import role_change, users_reaching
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


#: Kinds of one engine object a privilege is granted on, as the Access pages
#: name them (``OBJECT_TYPE`` and the request ``scope``).
_OBJECT_SCOPES = ("TABLE", "VIEW", "STREAM", "DYNAMIC TABLE", "STAGE", "TASK", "PIPE")
#: Kinds whose objects a grant by name covers (``ALL`` and ``FUTURE``).
_SCOPE_KINDS = ("TABLE", "VIEW", "STREAM", "TASK", "STAGE", "PIPE", "MODEL")
_PLAIN = re.compile(r"[A-Za-z_][A-Za-z0-9_$]*")
_PRIVILEGE = re.compile(r"[A-Za-z]+( [A-Za-z]+)*")


def _ident(name: str | None, what: str) -> str:
    """``name`` as a quoted LakeSpace identifier. A plain name is folded to
    lower case, as the engine folds it when written unquoted."""
    value = (name or "").strip()
    if not value:
        raise RoleAdminError(f"A {what} is required")
    if _PLAIN.fullmatch(value):
        value = value.lower()
    return '"' + value.replace('"', '""') + '"'


def _privilege(row: dict[str, Any]) -> dict[str, Any]:
    """A ``SHOW GRANTS TO ROLE`` row in the shape the Access pages read for a
    policy store grant: catalog = database, database = schema, name = object."""
    granted_on = str(row["granted_on"])
    scope, _, kind = granted_on.partition(" ")
    if granted_on == "account":
        object_type = "SYSTEM"
    elif granted_on == "database":
        object_type = "CATALOG"
    elif granted_on == "schema":
        object_type = "DATABASE"
    elif scope in ("all", "future") and kind:
        object_type = f"{scope.upper()} {kind.replace('_', ' ').upper()}"
    else:
        object_type = granted_on.replace("_", " ").upper()
    return {
        "GRANTEE": row["grantee"],
        "OBJECT_CATALOG": row.get("database") or "",
        "OBJECT_DATABASE": row.get("schema") or "",
        "OBJECT_NAME": row.get("name") or "",
        "OBJECT_TYPE": object_type,
        "PRIVILEGE_TYPE": row["privilege"],
        "IS_GRANTABLE": "YES" if row.get("grant_option") else "NO",
        "POLICY_NAME": None,
        "AUTHORIZATION_PROVIDER": "LakeSpace",
    }


def _grant_text(p: dict[str, Any]) -> str:
    """One listed privilege as a line of text, as StarRocks lists grants."""
    names = (p["OBJECT_CATALOG"], p["OBJECT_DATABASE"], p["OBJECT_NAME"])
    target = ".".join(x for x in names if x)
    return f"{p['PRIVILEGE_TYPE']} ON {p['OBJECT_TYPE']} {target}".rstrip()


def privilege_statement(grant: bool, role: str, change: Any) -> str:
    """The ``GRANT`` or ``REVOKE`` a ``RolePrivilegeChange`` names on the
    LakeSpace engine. Only what the request names is written; every name is a
    quoted identifier and the privilege is words only."""
    privilege = " ".join(change.privilege.split()).upper()
    if not _PRIVILEGE.fullmatch(privilege):
        raise RoleAdminError("A privilege is one or more words, such as SELECT or CREATE TABLE")
    scope = change.scope
    specific = change.selector_mode == "specific"
    if scope == "SYSTEM":
        target = "ACCOUNT"
    elif scope == "CATALOG":
        target = f"DATABASE {_ident(change.catalog, 'database')}"
    elif scope == "DATABASE" and specific:
        target = (f"SCHEMA {_ident(change.catalog, 'database')}."
                  f"{_ident(change.database, 'schema')}")
    elif scope in _OBJECT_SCOPES and specific:
        target = (f"{scope} {_ident(change.catalog, 'database')}."
                  f"{_ident(change.database, 'schema')}."
                  f"{_ident(change.object_name, 'object name')}")
    elif scope.partition(" ")[0] in ("ALL", "FUTURE") and specific:
        which, _, kind = scope.partition(" ")
        within = (f"SCHEMA {_ident(change.catalog, 'database')}."
                  f"{_ident(change.database, 'schema')}" if change.database
                  else f"DATABASE {_ident(change.catalog, 'database')}")
        target = f"{which} {kind}S IN {within}"
    else:
        raise RoleAdminError(
            "On LakeSpace a privilege names one object, the account, a database, a "
            "schema, or ALL or FUTURE objects of a kind in a database or schema")
    name = _ident(_name(role), "role")
    if grant:
        option = " WITH GRANT OPTION" if change.with_grant_option else ""
        return f"GRANT {privilege} ON {target} TO ROLE {name}{option}"
    return f"REVOKE {privilege} ON {target} FROM ROLE {name}"


def _engine_refusal(error: LakeSpaceException) -> Exception:
    """The engine's answer as the router reads it: a permission refusal is a
    ``PermissionError`` (403); anything else keeps its own status."""
    if "LAKESPACE_PERMISSION_DENIED" in str(error):
        return PermissionError("The active role cannot change or see these privileges")
    if "LAKESPACE_OBJECT_NOT_FOUND" in str(error):
        return RoleAdminError("The object or role does not exist")
    return error


def _caller_session(actor: SecurityContext) -> Any:
    """The caller's own engine session, signed in by identity under its one
    active role (never a service or another identity)."""
    from app.sql_frontend.engine import current_engine

    return current_engine().connect_as_caller(actor.principal, "", identity=actor)


class LakeSpaceRoleAdmin:
    """The users router's role endpoints on the LakeSpace engine."""

    async def list_roles(self, actor: SecurityContext) -> list[dict[str, Any]]:
        async with metadata_db().transaction(actor, read_only=True) as connection:
            snapshot = await LakeSpacePolicyRepository(connection, actor).roles()
        return [{"name": role.name, **_flags(role.name, role.built_in)}
                for role in snapshot.roles]

    async def create_role(
        self, actor: SecurityContext, role: str, *, comment: str | None = None
    ) -> str:
        name = _name(role)
        async with metadata_db().transaction(actor) as connection:
            created = await LakeSpacePolicyRepository(connection, actor).create_role(
                name, comment)
        if not created:
            raise RoleAdminError(f"Role '{name}' already exists")
        return name

    async def drop_role(self, actor: SecurityContext, role: str) -> None:
        name = _name(role)
        if name == _PROTECTED:
            raise PermissionError("ACCOUNTADMIN is immutable")
        # The store refuses to drop a role a user holds. Roles that inherit it
        # lose it, so their holders' open sessions re-read their roles.
        async with (
            role_change(actor) as roles_changed,
            metadata_db().transaction(actor) as connection,
        ):
            policy = LakeSpacePolicyRepository(connection, actor)
            current = {r.name: r for r in (await policy.roles()).roles}.get(name)
            if current is None:
                raise RoleAdminError(f"Role '{name}' does not exist")
            await roles_changed.affect(await users_reaching(connection, actor, name))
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
        """The privileges granted to ``role`` directly, through the caller's
        engine session (``SHOW GRANTS TO ROLE``), with live object names."""
        statement = f"SHOW GRANTS TO ROLE {_ident(_name(role), 'role')}"
        try:
            async with (
                _caller_session(actor) as session,
                session.cursor(dicts=True) as cursor,
            ):
                await cursor.execute(statement)
                rows = await cursor.fetchall()
        except LakeSpaceException as e:
            raise _engine_refusal(e) from e
        return [_privilege(row) for row in rows]

    async def databases(self, actor: SecurityContext) -> list[str]:
        """The databases the caller's engine session shows (``SHOW DATABASES``),
        for the grant pickers."""
        return await self._names(actor, "SHOW DATABASES")

    async def tables(self, actor: SecurityContext, database: str) -> list[str]:
        """The names of the tables in ``database``, in any of its schemas, that
        the caller's engine session shows (``SHOW TABLES IN DATABASE``)."""
        return await self._names(
            actor, f"SHOW TABLES IN DATABASE {_ident(database, 'database')}"
        )

    @staticmethod
    async def _names(actor: SecurityContext, statement: str) -> list[str]:
        try:
            async with _caller_session(actor) as session, session.cursor() as cursor:
                await cursor.execute(statement)
                rows = await cursor.fetchall()
        except LakeSpaceException as e:
            raise _engine_refusal(e) from e
        return sorted({str(row[0]) for row in rows if row and row[0]})

    async def change_privilege(
        self, actor: SecurityContext, role: str, change: Any, *, grant: bool
    ) -> str:
        """Runs the ``GRANT`` or ``REVOKE`` ``change`` names in the caller's
        engine session; returns the statement. Nothing is granted to or
        revoked from ``accountadmin`` here."""
        if _name(role) == _PROTECTED:
            raise PermissionError("ACCOUNTADMIN privileges are immutable")
        statement = privilege_statement(grant, role, change)
        try:
            async with _caller_session(actor) as session, session.cursor() as cursor:
                await cursor.execute(statement)
        except LakeSpaceException as e:
            raise _engine_refusal(e) from e
        return statement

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
            "grants": [_grant_text(p) for p in privileges],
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
        # The users who lose the role, directly or through the hierarchy, have
        # their open sessions re-read their roles once the change commits.
        async with (
            role_change(actor) as roles_changed,
            metadata_db().transaction(actor) as connection,
        ):
            if member_type == "user":
                if name == _PROTECTED:
                    raise PermissionError("ACCOUNTADMIN membership cannot be revoked here")
                await roles_changed.affect([member.strip()])
                if not await LakeSpaceUserRepository(connection, actor).revoke_role(
                    member.strip(), name
                ):
                    raise RoleAdminError(f"User '{member}' does not hold role '{name}'")
                return
            child = _name(member)
            if _PROTECTED in {name, child}:
                raise PermissionError("ACCOUNTADMIN hierarchy is immutable")
            await roles_changed.affect(await users_reaching(connection, actor, name))
            if not await LakeSpacePolicyRepository(connection, actor).revoke_role(child, name):
                raise RoleAdminError(f"Role '{name}' does not inherit role '{child}'")


lakespace_role_admin = LakeSpaceRoleAdmin()
