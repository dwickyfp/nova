"""Access Control on the LakeSpace policy store (ADR-003, POLICY_STORE.md).

Roles, the role hierarchy and users' roles are changed in the policy store
(``lakespace_meta``) through :mod:`app.modules.users.lakespace_roles`. Privileges,
row conditions and column masks become ``GRANT`` and ``REVOKE`` statements and
row access and masking policies, run in the caller's own engine session; the
policy store checks the caller again and records each change. Nothing here
decides access: the engine reads the store and decides every statement and
scan, and :meth:`AccessControlService.effective_access` reports its answer
(``SHOW EFFECTIVE ACCESS``, ``SHOW GRANTS``).

The Access Control page's row conditions and named masks are kept as
definitions in ``lakespace_meta.config_security_policies`` and compiled into one
generated policy per table (rows) or column (masks): intent ``PENDING`` is
committed first, then the engine statements run, then the outcome is recorded
as ``ACTIVE`` or ``ERROR``. An outcome the engine did not confirm stays
``PENDING`` and is reported for verification rather than replayed.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterable
from contextlib import asynccontextmanager
from typing import Any, Literal

from app.common import roles
from app.common.audit import write_audit_log
from app.common.identifiers import InvalidIdentifierError, check_identifier
from app.common.sql_guard import CredentialsRedactionError, redact_sql_credentials
from app.core.exceptions import LakeSpaceException
from app.core.metadata_db import MetadataConflict, MetadataPermissionDenied
from app.core.metadata_runtime import metadata_db

from .domain import AccessRequest, ProjectionState, RoleProjection
from .metadata_repository import AccessControlMetadataRepository
from .policy_store import LakeSpacePolicyRepository
from .row_conditions import integer_condition
from .schemas import NamedMaskRequest
from .security_context import SecurityContext

#: ``catalog`` as the Access pages send it when they name no LakeSpace
#: database: the session's current database.
DEFAULT_CATALOG = "default_catalog"
#: Keys of the definitions this service compiles into engine policies.
ROWS_PREFIX = "lakespace/rows/"
MASK_PREFIX = "lakespace/mask/"
#: Whole-number column types a row condition can test.
_INTEGER_TYPES = frozenset({"TINYINT", "SMALLINT", "INT", "INTEGER", "BIGINT"})
#: A named mask's ``mask_type``, as the engine writes it over the argument.
_MASK_EXPRESSIONS = {
    "MASK": "MASK_SHAPE({arg})",
    "MASK_HASH": "MASK_HASH({arg})",
    "MASK_NULL": "NULL",
    "MASK_DATE_SHOW_YEAR": "MASK_YEAR({arg})",
    "MASK_NONE": "{arg}",
}
#: Privileges listed for one table, in ``SHOW EFFECTIVE ACCESS`` order.
_TABLE_PRIVILEGES = ("SELECT", "INSERT", "UPDATE", "DELETE", "ALTER", "DROP", "OPERATE",
                     "OWNERSHIP")
_MESSAGE_LIMIT = 2048
ResourceType = Literal["catalog", "database", "table", "materialized_view", "function"]


class AccessControlError(RuntimeError):
    pass


def _stored_message(exc: BaseException | str | None) -> str | None:
    """Engine error text safe to persist: credentials redacted, bounded."""
    if exc is None:
        return None
    try:
        return redact_sql_credentials(str(exc))[:_MESSAGE_LIMIT] or None
    except CredentialsRedactionError:
        return "The engine error was withheld because it held credentials."


def _ident(name: str) -> str:
    """A LakeSpace identifier; a plain name is folded to lower case, as the
    engine folds it when written unquoted."""
    from app.modules.users.lakespace_roles import _ident as ident

    return ident(name, "name")


def _plain(value: str, field: str) -> str:
    try:
        return check_identifier(value, field=field)
    except InvalidIdentifierError as exc:
        raise AccessControlError(f"The {field} must be a plain name") from exc


def _relation(catalog: str | None, database: str, table: str) -> str:
    """``database.table`` as the engine names it; ``catalog`` is the
    LakeSpace database, left out for the session's current one."""
    parts = [database, table]
    if catalog and catalog != DEFAULT_CATALOG:
        parts.insert(0, catalog)
    return ".".join(_ident(part) for part in parts)


def _scope(catalog: str | None, database: str) -> str:
    parts = [database] if not catalog or catalog == DEFAULT_CATALOG else [catalog, database]
    return ".".join(_ident(part) for part in parts)


@asynccontextmanager
async def _session(actor: SecurityContext):
    """The actor's own engine session, signed in by identity under its one
    active role. Its refusals are :class:`AccessControlError`."""
    from app.modules.users.lakespace_roles import _caller_session

    try:
        async with _caller_session(actor) as session:
            yield session
    except LakeSpaceException as exc:
        raise AccessControlError(_refusal(exc)) from exc


def _refusal(error: LakeSpaceException) -> str:
    text = str(error)
    if "LAKESPACE_PERMISSION_DENIED" in text:
        return "The active role cannot make or see this change"
    if "LAKESPACE_OBJECT_NOT_FOUND" in text:
        return "The object or role does not exist"
    return _stored_message(error) or "The engine refused the change"


async def _rows(session: Any, statement: str) -> list[dict[str, Any]]:
    async with session.cursor(dicts=True) as cursor:
        await cursor.execute(statement)
        return list(await cursor.fetchall() or [])


async def _execute(session: Any, statement: str) -> None:
    async with session.cursor() as cursor:
        await cursor.execute(statement)


class AccessControlService:
    """Access administration and access answers on the LakeSpace policy store."""

    @staticmethod
    def require_security_admin(security: SecurityContext) -> None:
        if not roles.is_security_admin(security.active_role):
            raise AccessControlError(
                "The active role is not authorized to administer access control"
            )

    @staticmethod
    async def _audit_admin(
        security: SecurityContext,
        *,
        action: str,
        object_type: str,
        object_name: str,
        membership_host: str | None = None,
        change_summary: str | None = None,
    ) -> None:
        # Every managed access change retires cached News access proofs and
        # cached catalog visibility at once.
        from app.modules.catalog import visibility as catalog_visibility
        from app.modules.intelligence.newsroom_cache import proof_cache

        await proof_cache.bump()
        await catalog_visibility.bump()
        await write_audit_log(
            event_type="security_admin",
            user_name=security.principal,
            action=action,
            object_type=object_type,
            object_name=object_name,
            status="SUCCESS",
            session_id=security.session_id,
            active_role=security.active_role,
            security_context_version=security.security_context_version,
            decision="ALLOW",
            membership_host=membership_host,
            change_summary=change_summary,
        )

    @staticmethod
    async def _role_admin(call: Any) -> Any:
        """Runs a :mod:`lakespace_roles` call; its refusals are
        :class:`AccessControlError`."""
        from app.modules.users.lakespace_roles import RoleAdminError

        try:
            return await call
        except (RoleAdminError, PermissionError) as exc:
            raise AccessControlError(str(exc)) from exc
        except MetadataPermissionDenied as exc:
            raise AccessControlError("The active role cannot make this change") from exc
        except MetadataConflict as exc:
            raise AccessControlError("The role changed meanwhile; reload and retry") from exc

    # ── roles ────────────────────────────────────────────────────────────

    async def create_role(
        self, security: SecurityContext, name: str, description: str = ""
    ) -> RoleProjection:
        from app.modules.users.lakespace_roles import lakespace_role_admin

        self.require_security_admin(security)
        safe_name = _plain(name, "role")
        if roles.is_account_admin(safe_name):
            raise AccessControlError("ACCOUNTADMIN is immutable")
        created = await self._role_admin(lakespace_role_admin.create_role(
            security, safe_name, comment=description.strip() or None))
        await self._audit_admin(
            security, action="CREATE_ROLE", object_type="ROLE", object_name=created)
        return RoleProjection(created, ProjectionState.ACTIVE)

    async def copy_role(
        self, security: SecurityContext, *, source: str, target: str, description: str,
    ) -> RoleProjection:
        self.require_security_admin(security)
        raise AccessControlError(
            "Copying a role is not available. Create the role and grant its privileges.")

    async def drop_role(self, security: SecurityContext, name: str) -> None:
        from app.modules.users.lakespace_roles import lakespace_role_admin

        self.require_security_admin(security)
        if roles.is_account_admin(name):
            raise AccessControlError("ACCOUNTADMIN is immutable")
        await self._role_admin(lakespace_role_admin.drop_role(security, _plain(name, "role")))
        await self._audit_admin(security, action="DROP_ROLE", object_type="ROLE", object_name=name)

    async def assign_role(
        self, security: SecurityContext, *, role: str, username: str, host: str = "%"
    ) -> None:
        from app.modules.users.lakespace_roles import lakespace_role_admin

        self.require_security_admin(security)
        await self._role_admin(lakespace_role_admin.add_member(
            security, _plain(role, "role"), member_type="user", member=username))
        await self._audit_admin(
            security, action="GRANT_ROLE", object_type="ROLE_MEMBERSHIP",
            object_name=f"{role}:{username}", membership_host=host)

    async def revoke_role(
        self, security: SecurityContext, *, role: str, username: str, host: str = "%"
    ) -> None:
        from app.modules.users.lakespace_roles import lakespace_role_admin

        self.require_security_admin(security)
        if roles.is_account_admin(role):
            raise AccessControlError("ACCOUNTADMIN membership cannot be revoked here")
        await self._role_admin(lakespace_role_admin.remove_member(
            security, _plain(role, "role"), member_type="user", member=username))
        await self._audit_admin(
            security, action="REVOKE_ROLE", object_type="ROLE_MEMBERSHIP",
            object_name=f"{role}:{username}", membership_host=host)

    async def grant_role_to_role(
        self, security: SecurityContext, *, parent_role: str, member_role: str
    ) -> None:
        from app.modules.users.lakespace_roles import lakespace_role_admin

        self.require_security_admin(security)
        if roles.is_account_admin(parent_role) or roles.is_account_admin(member_role):
            raise AccessControlError("ACCOUNTADMIN hierarchy is immutable")
        await self._role_admin(lakespace_role_admin.add_member(
            security, _plain(parent_role, "parent role"), member_type="role",
            member=_plain(member_role, "member role")))
        await self._audit_admin(
            security, action="GRANT_ROLE_TO_ROLE", object_type="ROLE_HIERARCHY",
            object_name=f"{member_role}:{parent_role}")

    async def revoke_role_from_role(
        self, security: SecurityContext, *, parent_role: str, member_role: str
    ) -> None:
        from app.modules.users.lakespace_roles import lakespace_role_admin

        self.require_security_admin(security)
        if roles.is_account_admin(parent_role) or roles.is_account_admin(member_role):
            raise AccessControlError("ACCOUNTADMIN hierarchy is immutable")
        await self._role_admin(lakespace_role_admin.remove_member(
            security, _plain(parent_role, "parent role"), member_type="role",
            member=_plain(member_role, "member role")))
        await self._audit_admin(
            security, action="REVOKE_ROLE_FROM_ROLE", object_type="ROLE_HIERARCHY",
            object_name=f"{member_role}:{parent_role}")

    async def _store_roles(self, security: SecurityContext, connection: Any) -> Any:
        """The whole role graph for a role administrator; for anyone else, only
        the roles their own session reaches."""
        repository = LakeSpacePolicyRepository(connection, security)
        if roles.is_user_admin(security.active_role):
            return await repository.roles()
        return await repository.session_roles()

    async def list_roles(self, security: SecurityContext) -> list[dict]:
        """The roles the caller may see, with their descriptions and holders.

        A role administrator sees every role and who holds each. Anyone else
        sees the roles their session reaches, listing only themselves as a
        holder, because the user store shows them no one else.
        """
        from app.modules.auth.user_store import LakeSpaceUserRepository

        async with metadata_db().transaction(security, read_only=True) as connection:
            snapshot = await self._store_roles(security, connection)
            if not roles.is_user_admin(security.active_role):
                return [{"name": role.name, "description": role.comment, "users": []}
                        for role in snapshot.roles]
            users = LakeSpaceUserRepository(connection, security)
            return [
                {"name": role.name, "description": role.comment,
                 "users": [{"name": user} for user in await users.role_holders(role.name)]}
                for role in snapshot.roles
            ]

    async def available_roles(
        self, security: SecurityContext, *, connection: object | None = None
    ) -> list[str]:
        """Roles this session can switch to, as ``USE ROLE`` decides.

        A held connection (the MySQL proxy) is asked for its grants, as role
        activation does; a web session uses the roles recorded for it at sign-in,
        which the role switch checks first. Either way a role must also exist in
        the policy store, because activation refuses one that does not.
        """
        assigned: set[str] = set()
        if connection is not None:
            from .role_activation import role_activation_service

            assignments = await role_activation_service.assignments(connection)  # type: ignore[arg-type]
            assigned.update(assignments.assigned_roles)
        elif security.session_id:
            from app.core.redis import session_store

            session = await session_store.get(security.session_id) or {}
            assigned.update(session.get("assigned_roles") or [])
        assigned.add(security.active_role)
        async with metadata_db().transaction(security, read_only=True) as conn:
            snapshot = await self._store_roles(security, conn)
        known = {roles.folded(role.name) for role in snapshot.roles}
        return sorted(role for role in assigned if roles.folded(role) in known)

    async def role_privileges(self, security: SecurityContext, role: str) -> list[dict]:
        """The privileges granted to ``role`` directly (``SHOW GRANTS TO ROLE``)."""
        from app.modules.users.lakespace_roles import lakespace_role_admin

        return list(await self._role_admin(lakespace_role_admin.privileges(security, role)))

    # ── privileges ───────────────────────────────────────────────────────

    @staticmethod
    def access_statements(
        grant: bool, *, role: str, catalog: str, database: str, table: str,
        accesses: Iterable[str], resource_type: ResourceType | None = None,
    ) -> list[str]:
        """One ``GRANT`` or ``REVOKE`` per access, on the object the Access
        pages name: ``catalog`` is the LakeSpace database (the session's for
        ``default_catalog``), ``database`` the schema, ``table`` the object."""
        privileges = sorted({" ".join(str(a).split()).upper() for a in accesses if str(a).strip()})
        if not privileges or any(not p.replace(" ", "").isalpha() for p in privileges):
            raise AccessControlError("Choose one or more privileges, such as SELECT")
        kind = resource_type or (
            "table" if table and table != "*" else "database" if database and database != "*"
            else "catalog")
        if kind == "catalog":
            if not catalog or catalog in {DEFAULT_CATALOG, "*"}:
                raise AccessControlError("Name the LakeSpace database to grant on")
            target = f"DATABASE {_ident(_plain(catalog, 'database'))}"
        elif kind == "database":
            target = f"SCHEMA {_scope(catalog, _plain(database, 'schema'))}"
        elif kind in {"table", "materialized_view"} and table == "*":
            target = f"ALL TABLES IN SCHEMA {_scope(catalog, _plain(database, 'schema'))}"
        elif kind in {"table", "materialized_view"}:
            target = "TABLE " + _relation(
                catalog, _plain(database, "schema"), _plain(table, "table"))
        elif kind == "function":
            target = "FUNCTION " + _relation(
                catalog, _plain(database, "schema"), _plain(table, "function"))
        else:
            raise AccessControlError(f"Privileges on {kind} are not available")
        grantee = _ident(_plain(role, "role"))
        if grant:
            return [f"GRANT {p} ON {target} TO ROLE {grantee}" for p in privileges]
        return [f"REVOKE {p} ON {target} FROM ROLE {grantee}" for p in privileges]

    async def _change_access(
        self, security: SecurityContext, grant: bool, *, role: str, catalog: str,
        database: str, table: str, accesses: list[str],
        resource_type: ResourceType | None,
    ) -> dict:
        self.require_security_admin(security)
        if roles.is_account_admin(role):
            raise AccessControlError("ACCOUNTADMIN privileges are protected")
        statements = self.access_statements(
            grant, role=role, catalog=catalog, database=database, table=table,
            accesses=accesses, resource_type=resource_type)
        async with _session(security) as session:
            for statement in statements:
                try:
                    await _execute(session, statement)
                except LakeSpaceException as exc:
                    raise AccessControlError(_refusal(exc)) from exc
        target = ".".join(part for part in (catalog, database, table) if part)
        await self._audit_admin(
            security, action="GRANT_ACCESS" if grant else "REVOKE_ACCESS",
            object_type="PRIVILEGE", object_name=f"{role}:{target}",
            change_summary="; ".join(statements))
        return {"role": role, "statements": statements, "status": ProjectionState.ACTIVE.value}

    async def grant_access(
        self, security: SecurityContext, *, role: str, catalog: str, database: str,
        table: str, accesses: list[str], resource_type: ResourceType | None = None,
    ) -> dict:
        return await self._change_access(
            security, True, role=role, catalog=catalog, database=database, table=table,
            accesses=accesses, resource_type=resource_type)

    async def revoke_access(
        self, security: SecurityContext, *, role: str, catalog: str, database: str,
        table: str, accesses: list[str], resource_type: ResourceType | None = None,
    ) -> None:
        await self._change_access(
            security, False, role=role, catalog=catalog, database=database, table=table,
            accesses=accesses, resource_type=resource_type)

    async def put_data_scope(self, security: SecurityContext, **_: Any) -> dict:
        self.require_security_admin(security)
        raise AccessControlError(
            "Per-person row scopes are not available. Add a row condition for the role.")

    # ── generated row and mask policies ──────────────────────────────────

    async def _columns(
        self, session: Any, catalog: str, database: str, table: str
    ) -> dict[str, str]:
        """The table's columns and their exact LakeSpace types."""
        try:
            rows = await _rows(session, f"DESCRIBE TABLE {_relation(catalog, database, table)}")
        except LakeSpaceException as exc:
            raise AccessControlError(_refusal(exc)) from exc
        return {str(row["name"]): str(row["data_type"]).upper() for row in rows}

    async def role_inheritance(self, security: SecurityContext) -> dict[str, tuple[str, ...]]:
        """Each role the caller may see and what it inherits, directly or over
        several levels (every role for a role administrator; otherwise the
        roles their session reaches)."""
        async with metadata_db().transaction(security, read_only=True) as connection:
            snapshot = await self._store_roles(security, connection)
        direct = {role.name: role.inherits for role in snapshot.roles}

        def closure(name: str) -> tuple[str, ...]:
            seen: list[str] = []
            todo = list(direct.get(name, ()))
            while todo:
                inherited = todo.pop()
                if inherited not in seen:
                    seen.append(inherited)
                    todo.extend(direct.get(inherited, ()))
            return tuple(seen)

        return {name: closure(name) for name in direct}

    async def _prepare(
        self, security: SecurityContext, key: str, change: Any,
    ) -> tuple[dict[str, Any], dict[str, Any] | None]:
        """Records the definition ``change(current)`` returns as ``PENDING``
        under ``key``, from the revision read; returns it and the row read."""
        async with metadata_db().transaction(security) as conn:
            await conn.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (key,))
            repo = AccessControlMetadataRepository(conn, security)
            current = await repo.get_policy_state(key)
            if current and current["state"] not in {"ACTIVE", "ERROR"}:
                raise AccessControlError(
                    "The previous change to this rule is unconfirmed. Verify it before editing.")
            definition, statement, column = await change(current)
            definition = {**definition, "statement": statement}
            stored = await repo.put_policy_state(
                key, {"statement": statement}, ProjectionState.PENDING,
                expected_revision=current["metadata_revision"] if current else None,
                **{column: definition},
            )
        return stored, current

    async def _record(
        self, security: SecurityContext, key: str, state: ProjectionState, revision: int,
        **definition: Any,
    ) -> dict[str, Any]:
        async with metadata_db().transaction(security) as conn:
            return await AccessControlMetadataRepository(conn, security).put_policy_state(
                key, {"state": state.value}, state, expected_revision=revision, **definition)

    async def _apply(
        self, security: SecurityContext, key: str, stored: dict[str, Any],
        statements: list[str], column: str,
    ) -> dict[str, Any]:
        """Runs ``statements`` in the caller's session after the intent; the
        outcome is ``ACTIVE``, or ``ERROR`` when the engine refused. Any other
        failure leaves the intent ``PENDING`` for verification."""
        definition = {column: stored[column]}
        try:
            async with _session(security) as session:
                for statement in statements:
                    await _execute(session, statement)
        except LakeSpaceException as exc:
            await self._record(security, key, ProjectionState.ERROR,
                               stored["metadata_revision"], **definition)
            raise AccessControlError(_refusal(exc)) from exc
        except AccessControlError:
            await self._record(security, key, ProjectionState.ERROR,
                               stored["metadata_revision"], **definition)
            raise
        return await self._record(security, key, ProjectionState.ACTIVE,
                                   stored["metadata_revision"],
                                   **{column: {**stored[column], "attached": True}})

    @staticmethod
    def row_policy(catalog: str, database: str, table: str) -> str:
        return _relation(catalog, database, f"lakespace_rows_{table}")

    @staticmethod
    def row_policy_body(columns: dict[str, str], named: dict[str, dict]) -> str:
        """``CASE`` per role over the bound columns; a role's conditions
        combine with ``AND``; roles without conditions read every row."""
        by_role: dict[str, list[str]] = {}
        for entry in sorted(named.values(), key=lambda e: (e["role"], e["name"])):
            values = ", ".join(str(int(v)) for v in entry["values"])
            by_role.setdefault(entry["role"], []).append(
                f"({_ident(entry['column'])} IN ({values}))")
        arguments = ", ".join(f"{_ident(name)} {kind}" for name, kind in columns.items())
        branches = " ".join(
            f"WHEN CURRENT_ROLE() = {_ident(role)} THEN {' AND '.join(parts)}"
            for role, parts in sorted(by_role.items()))
        return f"ON ({arguments}) AS CASE {branches} ELSE TRUE END"

    async def add_row_condition(
        self, security: SecurityContext, *, name: str, role: str, catalog: str = DEFAULT_CATALOG,
        database: str, table: str, condition: str,
    ) -> dict:
        """Adds a named condition on the rows ``role`` reads in the table.

        The table has one generated row access policy. It binds every
        whole-number column of the table when it is first attached, because
        an attached policy's columns cannot change; a column added later
        cannot take a condition until the table's conditions are removed."""
        self.require_security_admin(security)
        for field, value in (("rule name", name), ("role", role), ("schema", database),
                             ("table", table)):
            _plain(value, field)
        if catalog != DEFAULT_CATALOG:
            _plain(catalog, "database")
        try:
            column, values = integer_condition(condition)
        except ValueError as exc:
            raise AccessControlError(str(exc)) from exc
        role_name = roles.folded(role)
        if role_name not in await self.role_inheritance(security):
            raise AccessControlError("The role does not exist")
        async with _session(security) as session:
            columns = await self._columns(session, catalog, database, table)
        key = f"{ROWS_PREFIX}{catalog}.{database}.{table}"
        policy = self.row_policy(catalog, database, table)
        relation = _relation(catalog, database, table)
        attached: list[bool] = []

        async def change(current: dict | None) -> tuple[dict, str, str]:
            previous = (current or {}).get("row_filter_definitions") or {}
            was_attached = bool(previous.get("attached"))
            attached.append(was_attached)
            bound = previous.get("columns") if was_attached else None
            if bound is None:
                bound = {c: kind for c, kind in columns.items() if kind in _INTEGER_TYPES}
            if column not in columns:
                raise AccessControlError("The row filter column does not exist")
            if column not in bound:
                raise AccessControlError(
                    f"{column} is not a whole-number column bound by this table's row conditions")
            # Conditions of an unconfirmed or refused change are not kept.
            named = dict(previous.get("named") or {}) if current and (
                current["state"] == "ACTIVE" or was_attached) else {}
            entry = f"{role_name}/{name}"
            if entry in named:
                raise AccessControlError(
                    "A rule with this name already exists on the role and table")
            named[entry] = {"name": name, "role": role_name, "column": column,
                            "values": values}
            definition = {"named": named, "columns": bound, "policy": policy,
                          "table": relation, "attached": was_attached}
            statement = (f"CREATE OR REPLACE ROW ACCESS POLICY {policy} "
                         + self.row_policy_body(bound, named))
            return definition, statement, "row_filter_definitions"

        stored, _ = await self._prepare(security, key, change)
        statements = [stored_statement(stored)]
        if not attached[0]:
            arguments = ", ".join(_ident(c) for c in stored["row_filter_definitions"]["columns"])
            statements.append(
                f"ALTER TABLE {relation} ADD ROW ACCESS POLICY {policy} ON ({arguments})")
        result = await self._apply(security, key, stored, statements, "row_filter_definitions")
        await self._audit_admin(
            security, action="CREATE_ROW_CONDITION", object_type="ROW_ACCESS_POLICY",
            object_name=name, change_summary=f"Rows {condition.strip()} for {role_name}")
        return {"name": name, "policy": policy, "status": result["state"],
                "metadata_revision": result["metadata_revision"]}

    @staticmethod
    def mask_policy(catalog: str, database: str, table: str, column: str) -> str:
        return _relation(catalog, database, f"lakespace_mask_{table}_{column}")

    @staticmethod
    def mask_key(catalog: str, database: str, table: str) -> str:
        """The stored masks of one table share this key prefix. A table in
        another LakeSpace database than the session's is keyed under it with
        ``/``, which no name contains."""
        scope = "" if catalog == DEFAULT_CATALOG else f"{catalog}/"
        return f"{MASK_PREFIX}{scope}{database}.{table}."

    @staticmethod
    def mask_policy_body(kind: str, masks: Iterable[dict]) -> str:
        """``CASE`` per named mask over the column's value; roles no mask
        names read the value itself."""
        argument = _ident("val")
        branches = []
        for mask in sorted(masks, key=lambda m: m["name"]):
            applied = sorted(set(mask["roles"]) - set(mask["except_roles"]))
            expression = _MASK_EXPRESSIONS[mask["mask_type"]].format(arg=argument)
            branches.append(
                f"WHEN CURRENT_ROLE() IN ({', '.join(_ident(r) for r in applied)}) "
                f"THEN {expression}")
        return f"ON ({argument} {kind}) AS CASE {' '.join(branches)} ELSE {argument} END"

    async def save_named_mask(self, security: SecurityContext, body: NamedMaskRequest) -> dict:
        self.require_security_admin(security)
        if any(roles.is_account_admin(role) for role in body.roles):
            raise AccessControlError("ACCOUNTADMIN privileges are protected")
        definition = body.model_dump(exclude={"expected_revision"})
        definition["roles"] = sorted({roles.folded(r) for r in body.roles})
        definition["except_roles"] = sorted({roles.folded(r) for r in body.except_roles})
        applied = set(definition["roles"]) - set(definition["except_roles"])
        if not applied:
            raise AccessControlError("The mask applies to no role")
        inherited = await self.role_inheritance(security)
        if not set(definition["roles"]) | set(definition["except_roles"]) <= set(inherited):
            raise AccessControlError("One or more selected roles no longer exist")
        for exempt in definition["except_roles"]:
            if applied & set(inherited[exempt]):
                raise AccessControlError(
                    f"{exempt} inherits a masked role, so it cannot be exempted")
        if body.catalog != DEFAULT_CATALOG:
            _plain(body.catalog, "database")
        async with _session(security) as session:
            columns = await self._columns(session, body.catalog, body.database, body.table)
        if body.column not in columns:
            raise AccessControlError("The masked column does not exist")
        column_key = f"{self.mask_key(body.catalog, body.database, body.table)}{body.column}/"
        key = column_key + body.name
        policy = self.mask_policy(body.catalog, body.database, body.table, body.column)
        relation = _relation(body.catalog, body.database, body.table)
        attached: list[bool] = []
        previous_definition: list[dict | None] = []

        async def change(current: dict | None) -> tuple[dict, str, str]:
            if current:
                if (current["metadata_revision"] != body.expected_revision
                        or not current.get("mask_definition")):
                    raise AccessControlError("This mask changed or needs verification")
            elif body.expected_revision is not None:
                raise AccessControlError("This mask no longer exists")
            previous_definition.append((current or {}).get("mask_definition"))
            others = [m for m in await self._column_masks(security, column_key)
                      if m["name"] != body.name]
            was_attached = bool(others) or bool(
                ((current or {}).get("mask_definition") or {}).get("attached"))
            attached.append(was_attached)
            for other in others:
                overlap = applied & (set(other["roles"]) - set(other["except_roles"]))
                if overlap:
                    raise AccessControlError(
                        f"{', '.join(sorted(overlap))} already has the mask {other['name']} "
                        "on this column")
            statement = (f"CREATE OR REPLACE MASKING POLICY {policy} "
                         + self.mask_policy_body(columns[body.column], [*others, definition]))
            return {**definition, "attached": was_attached}, statement, "mask_definition"

        stored, current = await self._prepare(security, key, change)
        statements = [stored_statement(stored)]
        if not attached[0]:
            statements.append(f"ALTER TABLE {relation} ALTER COLUMN {_ident(body.column)} "
                              f"SET MASKING POLICY {policy}")
        result = await self._apply(security, key, stored, statements, "mask_definition")
        await self._audit_admin(
            security, action="CHANGE_MASK" if current else "CREATE_MASK",
            object_type="MASKING_POLICY", object_name=body.name,
            change_summary=self._mask_changes(previous_definition[0], definition))
        return {"name": body.name, "policy": policy, "status": result["state"],
                "metadata_revision": result["metadata_revision"]}

    async def _column_masks(self, security: SecurityContext, column_key: str) -> list[dict]:
        rows = await self._definitions(security, column_key)
        return [row["mask_definition"] for row in rows
                if row["state"] == "ACTIVE" and row.get("mask_definition")]

    @staticmethod
    async def _definitions(security: SecurityContext, prefix: str) -> list[dict]:
        async with metadata_db().transaction(security, read_only=True) as conn:
            cursor = await conn.execute(
                "SELECT policy_name,state,row_filter_definitions,mask_definition,"
                "metadata_revision FROM lakespace_meta.config_security_policies "
                "WHERE starts_with(policy_name,%s) ORDER BY policy_name", (prefix,))
            return list(await cursor.fetchall())

    @staticmethod
    def _mask_changes(previous: dict | None, definition: dict) -> str:
        old = previous or {}
        if not old:
            return f"Mask {definition['column']} on {definition['database']}.{definition['table']}"
        changes = []
        for field, label in (("roles", "For roles"), ("except_roles", "Except roles")):
            before, after = set(old[field]), set(definition[field])
            if after - before:
                changes.append(f"{label}: added {', '.join(sorted(after - before))}")
            if before - after:
                changes.append(f"{label}: removed {', '.join(sorted(before - after))}")
        for field, label in (("mask_type", "Show values as"), ("column", "Column")):
            if old[field] != definition[field]:
                changes.append(f"{label}: {old[field]} → {definition[field]}")
        return ". ".join(changes) or "Saved mask"

    async def list_rule_definitions(self, security: SecurityContext) -> list[dict]:
        """Privileges, row conditions and masks, in the shape the Access
        Control page reads (``policyType`` 0, 2 and 1)."""
        self.require_security_admin(security)
        result: list[dict] = []
        for role in await self.role_inheritance(security):
            if roles.is_account_admin(role):
                continue
            grouped: dict[tuple[str, str, str, str], list[str]] = {}
            for p in await self.role_privileges(security, role):
                object_key = (p["OBJECT_TYPE"], p["OBJECT_CATALOG"], p["OBJECT_DATABASE"],
                              p["OBJECT_NAME"])
                grouped.setdefault(object_key, []).append(str(p["PRIVILEGE_TYPE"]).lower())
            for (kind, catalog, database, name), accesses in sorted(grouped.items()):
                resources = {"catalog": {"values": [catalog or DEFAULT_CATALOG]}}
                if database:
                    resources["database"] = {"values": [database]}
                if name:
                    resources["table"] = {"values": [name]}
                label = ".".join(part for part in (catalog, database, name) if part)
                result.append({
                    "id": f"grant/{role}/{kind}/{label}", "name": f"{role} on {label or kind}",
                    "policyType": 0, "object_type": kind, "resources": resources,
                    "policyItems": [{"roles": [role], "accesses": [
                        {"type": access, "isAllowed": True} for access in sorted(accesses)]}],
                })
        for row in await self._definitions(security, ROWS_PREFIX):
            if row["state"] != "ACTIVE" or not row.get("row_filter_definitions"):
                continue
            catalog, database, table = row["policy_name"][len(ROWS_PREFIX):].split(".", 2)
            resources = {"catalog": {"values": [catalog]}, "database": {"values": [database]},
                         "table": {"values": [table]}}
            for entry in row["row_filter_definitions"]["named"].values():
                values = ", ".join(str(v) for v in entry["values"])
                result.append({
                    "id": f"{row['policy_name']}/{entry['role']}/{entry['name']}",
                    "name": entry["name"], "policyType": 2, "resources": resources,
                    "metadata_revision": row["metadata_revision"],
                    "rowFilterPolicyItems": [{"roles": [entry["role"]], "rowFilterInfo": {
                        "filterExpr": f"{entry['column']} IN ({values})"}}],
                })
        for row in await self._definitions(security, MASK_PREFIX):
            mask = row.get("mask_definition")
            if row["state"] != "ACTIVE" or not mask:
                continue
            result.append({
                "id": row["policy_name"], "name": mask["name"], "policyType": 1,
                "mask_definition": mask, "metadata_revision": row["metadata_revision"],
                "resources": {"catalog": {"values": [mask.get("catalog", DEFAULT_CATALOG)]},
                              "database": {"values": [mask["database"]]},
                              "table": {"values": [mask["table"]]},
                              "column": {"values": [mask["column"]]}},
                "dataMaskPolicyItems": [{
                    "roles": sorted(set(mask["roles"]) - set(mask["except_roles"])),
                    "dataMaskInfo": {"dataMaskType": mask["mask_type"]}}],
            })
        return result

    # ── what a role may do ───────────────────────────────────────────────

    @staticmethod
    def _parse_resource(resource: str) -> tuple[str, str, str | None]:
        parts = resource.split(".")
        if len(parts) == 2:
            catalog, database, table = DEFAULT_CATALOG, parts[0], parts[1]
        elif len(parts) == 3:
            catalog, database, table = parts
        else:
            raise AccessControlError("Resource must be database.table or catalog.database.table")
        return catalog, database, None if table == "*" else table

    async def _role_grants(self, session: Any, role: str, inherited: tuple[str, ...]) -> list[dict]:
        """``SHOW GRANTS TO ROLE`` for the role and every role it inherits."""
        rows: list[dict] = []
        for name in (role, *inherited):
            rows.extend(await _rows(session, f"SHOW GRANTS TO ROLE {_ident(name)}"))
        return rows

    async def effective_access(
        self, *, principal: str, active_role: str, resource: str,
        actor: SecurityContext | None = None,
    ) -> dict:
        """What ``active_role`` may do with ``resource``, as the engine
        decides it.

        A table is answered by ``SHOW EFFECTIVE ACCESS``; a schema or a
        database (``db.*``) by the grants on it of the role and the roles it
        inherits. The question is asked in ``actor``'s session when given (an
        administrator, who also reads the filter and mask expressions),
        otherwise in ``principal``'s own session under ``active_role``, which
        may always ask about itself."""
        catalog, database, table = self._parse_resource(resource)
        role = roles.folded(active_role)
        asker = actor or SecurityContext(principal, active_role)
        object_access: set[str] = set()
        row_restrictions: list[str] = []
        column_restrictions: dict[str, str] = {}
        column_fingerprints: dict[str, str] = {}
        findings: list[tuple[str, str, str]] = []
        expressions_visible = False
        async with _session(asker) as session:
            if table is not None:
                try:
                    rows = await _rows(session, f"SHOW EFFECTIVE ACCESS TO ROLE {_ident(role)} "
                                                f"ON TABLE {_relation(catalog, database, table)}")
                except LakeSpaceException as exc:
                    raise AccessControlError(_refusal(exc)) from exc
                for row in rows:
                    kind, name, expression = row["kind"], row.get("name"), row.get("expression")
                    findings.append((kind, str(name or ""), str(expression or "")))
                    if kind == "privilege" and name:
                        object_access.add(str(name).upper())
                    elif kind == "row_filter":
                        row_restrictions.append(expression or "filtered")
                        expressions_visible = expressions_visible or expression is not None
                    elif kind == "mask" and name:
                        column_restrictions[str(name)] = "CUSTOM" if expression else "MASK"
                        column_fingerprints[str(name)] = hashlib.sha256(
                            str(expression or "").encode()).hexdigest()
                        expressions_visible = expressions_visible or expression is not None
            else:
                inherited = (await self.role_inheritance(asker)).get(role, ())
                for grant in await self._role_grants(session, role, inherited):
                    if self._grant_covers(grant, catalog, database):
                        object_access.add(str(grant["privilege"]).upper())
        restricted = bool(row_restrictions or column_restrictions)
        fingerprint = hashlib.sha256(json.dumps(sorted(findings)).encode()).hexdigest()
        return {
            "principal": principal,
            "active_role": active_role,
            "resource": resource,
            "authorization_provider": "LakeSpace",
            "policy_health": "ACTIVE" if object_access or restricted else "NO_MATCH",
            "object_access": sorted(object_access),
            "object_access_comparison_supported": True,
            "row_restrictions": row_restrictions,
            "column_restrictions": column_restrictions,
            "column_restriction_fingerprints": column_fingerprints,
            "security_effects_fingerprint": fingerprint,
            # Without the expressions a changed filter or mask looks the same.
            "security_effects_comparison_supported": expressions_visible or not restricted,
        }

    @staticmethod
    def _grant_covers(grant: dict, catalog: str, database: str | None) -> bool:
        """Whether a ``SHOW GRANTS`` row is on the schema named, or on all or
        future objects in it (without a schema: on the LakeSpace database)."""
        granted_on = str(grant.get("granted_on") or "")
        same_database = catalog == DEFAULT_CATALOG or roles.folded(
            grant.get("database")) == roles.folded(catalog)
        by_name = granted_on.partition(" ")[0] in {"all", "future"}
        if database is None:
            return same_database and (granted_on == "database"
                                      or (by_name and not grant.get("schema")))
        return (same_database and (granted_on == "schema" or by_name)
                and roles.folded(grant.get("schema")) == roles.folded(database))

    async def visible_grants(self, security: SecurityContext) -> list[dict]:
        """The privileges the caller may see, in the role pages' shape
        (``GRANTEE``, ``OBJECT_TYPE``, ...): every role's for an
        administrator; otherwise the active role's and those of the roles it
        inherits, granted to the active role ``VIA`` the inherited one."""
        from app.modules.users.lakespace_roles import _privilege

        inherited = await self.role_inheritance(security)
        if roles.is_security_admin(security.active_role):
            names: list[tuple[str, str | None]] = [(name, None) for name in inherited]
        else:
            active = roles.folded(security.active_role)
            names = [(active, None), *((name, name) for name in inherited.get(active, ()))]
        rows: list[dict] = []
        async with _session(security) as session:
            for name, via in names:
                try:
                    found = await _rows(session, f"SHOW GRANTS TO ROLE {_ident(name)}")
                except LakeSpaceException as exc:
                    raise AccessControlError(_refusal(exc)) from exc
                for row in found:
                    privilege = _privilege(row)
                    if via is not None:
                        privilege["GRANTEE"] = roles.folded(security.active_role)
                    rows.append({**privilege, "VIA": via, "GRANTED_ON": row["granted_on"]})
        return rows

    async def table_rules(self, security: SecurityContext, catalog: str, database: str,
                          table: str) -> list[dict]:
        """The row conditions and masks this service keeps on one table
        (administrators only: the definitions are theirs to read)."""
        self.require_security_admin(security)
        found: list[dict] = []
        rows_key = f"{ROWS_PREFIX}{catalog}.{database}.{table}"
        for row in await self._definitions(security, rows_key):
            definition = row.get("row_filter_definitions")
            if row["policy_name"] == rows_key and row["state"] == "ACTIVE" and definition:
                found.extend({"kind": "row_filter", **entry}
                             for entry in definition["named"].values())
        for row in await self._definitions(security, self.mask_key(catalog, database, table)):
            mask = row.get("mask_definition")
            if row["state"] == "ACTIVE" and mask:
                found.append({"kind": "mask", **mask})
        return found

    async def role_allows(
        self, *, principal: str, active_role: str, requests: list[AccessRequest]
    ) -> list[bool]:
        """Whether the caller's active role holds each access, as the engine
        decides it. Anything that cannot be answered is a refusal."""
        if not principal or not active_role:
            return [False for _ in requests]
        answers: list[bool] = []
        cache: dict[str, set[str]] = {}
        for request in requests:
            resource = ".".join(
                part for part in (request.catalog, request.database or "*", request.table or "*")
            ) if request.database else None
            if resource is None:
                answers.append(False)
                continue
            if resource not in cache:
                try:
                    access = await self.effective_access(
                        principal=principal, active_role=active_role, resource=resource)
                except AccessControlError:
                    cache[resource] = set()
                else:
                    cache[resource] = set(access["object_access"])
            held = cache[resource]
            answers.append(request.access.upper() in held or "ALL" in held
                           or "OWNERSHIP" in held)
        return answers

    async def health(self, security: SecurityContext) -> dict:
        """The policy store's state: its revision, and the Access Control
        changes not yet confirmed or refused by the engine."""
        try:
            async with metadata_db().transaction(security, read_only=True) as conn:
                snapshot = await LakeSpacePolicyRepository(conn, security).roles()
                counts = await AccessControlMetadataRepository(conn, security).health_counts()
                cursor = await conn.execute(
                    "SELECT count(*) AS failed FROM lakespace_meta.config_security_policies "
                    "WHERE state='ERROR'")
                failed = (await cursor.fetchone() or {}).get("failed", 0)
        except Exception as exc:  # noqa: BLE001 - reported as an unhealthy store
            return {"healthy": False, "service_name": "LakeSpace policy store",
                    "reason": _stored_message(exc) or "The policy store is unavailable"}
        return {
            "healthy": True,
            "service_name": "LakeSpace policy store",
            "store_revision": snapshot.revision,
            "pending_propagation": counts["pending_propagation"],
            "drift_count": int(failed),
        }


def stored_statement(stored: dict[str, Any]) -> str:
    """The engine statement a ``PENDING`` intent recorded with its definition."""
    definition = stored.get("row_filter_definitions") or stored.get("mask_definition") or {}
    statement = definition.get("statement")
    if not isinstance(statement, str) or not statement:
        raise AccessControlError("The recorded change has no statement")
    return statement


access_control_service = AccessControlService()
