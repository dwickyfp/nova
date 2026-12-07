"""Central management service for Ranger-backed LakeSpace authorization."""

from __future__ import annotations

import fnmatch
import hashlib
import json
import re
from typing import Any, Literal

from app.common.audit import write_audit_log
from app.common.identifiers import check_identifier
from app.common.sql_guard import CredentialsRedactionError, redact_sql_credentials
from app.core.config import settings
from app.core.metadata_runtime import metadata_db
from app.integrations.ranger.client import (
    RangerClient,
    RangerConflictError,
    RangerError,
    ranger_client,
)
from app.integrations.ranger.compiler import (
    compile_access_policy,
    compile_mask_policy,
    compile_named_mask,
    compile_row_filter_policy,
    role_scope_attribute,
)
from app.integrations.ranger.schemas import MaskType, RangerPolicy, RangerRole, RangerRoleMember

from .domain import AccessRequest, ProjectionState, RoleProjection
from .metadata_repository import AccessControlMetadataRepository
from .role_copy import plan_role_copy
from .row_conditions import intersect_filters, is_managed_scope, named_predicate
from .schemas import NamedMaskRequest
from .security_context import SecurityContext


#: Longest projection message the store keeps.
def _admin(purpose: str = "access_administration"):
    """Engine administration for this module (default purpose: access_administration)."""
    from app.sql_frontend.engine import current_engine

    return current_engine().admin(purpose)


_MESSAGE_LIMIT = 2048


def _stored_message(exc: BaseException | str | None) -> str | None:
    """Ranger/StarRocks error text safe to persist: credentials redacted, bounded."""
    if exc is None:
        return None
    try:
        return redact_sql_credentials(str(exc))[:_MESSAGE_LIMIT] or None
    except CredentialsRedactionError:
        return "The provider error was withheld because it held credentials."


class AccessControlError(RuntimeError):
    pass



#: Flags Ranger leaves out of a stored policy when they are false.
_RANGER_FALSE_DEFAULTS = frozenset({"isExcludes", "isRecursive", "delegateAdmin"})


def _ranger_canonical(value: Any) -> Any:
    """A policy part as Ranger stores it: Ranger serializes its model without
    empty lists, empty maps and null fields, and without false default flags,
    so a stored mask item has no ``users: []`` that the compiled one carries."""
    if isinstance(value, dict):
        return {
            key: _ranger_canonical(item)
            for key, item in value.items()
            if item not in (None, [], {}) and not (key in _RANGER_FALSE_DEFAULTS and item is False)
        }
    if isinstance(value, list):
        return [_ranger_canonical(item) for item in value]
    return value

class AccessControlService:
    """The only write path for marker roles and Ranger authorization state."""

    SECURITY_ADMIN_ROLES = frozenset({"ACCOUNTADMIN", "SECURITYADMIN", "security_admin"})

    def __init__(self, ranger: RangerClient | None = None) -> None:
        self._ranger = ranger or ranger_client

    @staticmethod
    def require_security_admin(security: SecurityContext) -> None:
        if security.active_role not in AccessControlService.SECURITY_ADMIN_ROLES:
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
        ranger_ids: list[int | str] | None = None,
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
            ranger_policy_ids=json.dumps(ranger_ids or []),
            membership_host=membership_host,
            change_summary=change_summary,
        )

    @staticmethod
    async def _record_projection(
        security: SecurityContext,
        name: str,
        state: ProjectionState,
        message: BaseException | str | None = None,
    ) -> None:
        """Record how far a role projection got, from the revision read."""
        async with metadata_db().transaction(security) as conn:
            repo = AccessControlMetadataRepository(conn, security)
            current = await repo.get_role_projection(name)
            await repo.put_role_projection(
                name,
                state,
                message=_stored_message(message),
                expected_revision=current["metadata_revision"] if current else None,
            )

    @staticmethod
    async def _forget_projection(security: SecurityContext, name: str) -> None:
        async with metadata_db().transaction(security) as conn:
            repo = AccessControlMetadataRepository(conn, security)
            current = await repo.get_role_projection(name)
            if current is not None:
                await repo.delete_role_projection(
                    name, expected_revision=current["metadata_revision"]
                )

    async def create_role(
        self, security: SecurityContext, name: str, description: str = ""
    ) -> RoleProjection:
        self.require_security_admin(security)
        safe_name = check_identifier(name, field="role")
        if safe_name.upper() == "ACCOUNTADMIN":
            raise AccessControlError("ACCOUNTADMIN is immutable")
        await self._record_projection(security, name, ProjectionState.PROVISIONING)
        ranger_created = False
        try:
            await self._ranger.put_role(
                RangerRole(name=name, description=description or "Managed by LakeSpace")
            )
            ranger_created = True
            await _admin().execute(f"CREATE ROLE IF NOT EXISTS {safe_name}")
            await self._record_projection(security, name, ProjectionState.ACTIVE)
            await self._audit_admin(
                security, action="CREATE_ROLE", object_type="ROLE", object_name=name
            )
            return RoleProjection(name, ProjectionState.ACTIVE, True, True)
        except Exception as exc:
            if ranger_created:
                try:
                    await self._ranger.delete_role(name)
                except Exception:
                    await self._record_projection(security, name, ProjectionState.DRIFTED, exc)
                    raise AccessControlError(
                        "Role provisioning partially failed and requires reconciliation"
                    ) from exc
            await self._record_projection(security, name, ProjectionState.ERROR, exc)
            raise AccessControlError("Role provisioning failed") from exc

    async def copy_role(
        self,
        security: SecurityContext,
        *,
        source: str,
        target: str,
        description: str,
    ) -> RoleProjection:
        self.require_security_admin(security)
        check_identifier(source, field="source role")
        check_identifier(target, field="target role")
        if (
            "ACCOUNTADMIN" in {source.upper(), target.upper()}
            or source.casefold() == target.casefold()
        ):
            raise AccessControlError("Choose different, unprotected roles")
        source_role = await self._ranger.get_role(source)
        if source_role is None:
            raise AccessControlError("Source role does not exist")
        grants, blockers = plan_role_copy(await self._ranger.list_policies(), source, target)
        if source_role.get("roles"):
            blockers.append("nested role memberships")
        if blockers:
            raise AccessControlError("Cannot copy " + ", ".join(blockers))
        if grants:
            raise AccessControlError(
                "Ranger cannot verify the source revision while publishing copied grants."
            )
        raise AccessControlError("The source role has no exact unrestricted grants to copy.")

    async def drop_role(self, security: SecurityContext, name: str) -> None:
        self.require_security_admin(security)
        if name.upper() == "ACCOUNTADMIN":
            raise AccessControlError("ACCOUNTADMIN is immutable")
        safe_name = check_identifier(name, field="role")
        await self._record_projection(security, name, ProjectionState.DELETING)
        ranger_role = await self._ranger.get_role(name)
        await self._ranger.delete_role(name)
        try:
            await _admin().execute(f"DROP ROLE IF EXISTS {safe_name}")
        except Exception as exc:
            if ranger_role:
                try:
                    await self._ranger.put_role(RangerRole.model_validate(ranger_role))
                except Exception:
                    await self._record_projection(security, name, ProjectionState.DRIFTED, exc)
                    raise AccessControlError(
                        "Role deletion partially failed and requires reconciliation"
                    ) from exc
            await self._record_projection(security, name, ProjectionState.ERROR, exc)
            raise AccessControlError("Role deletion failed") from exc
        await self._forget_projection(security, name)
        await self._audit_admin(security, action="DROP_ROLE", object_type="ROLE", object_name=name)

    async def assign_role(
        self, security: SecurityContext, *, role: str, username: str, host: str = "%"
    ) -> None:
        self.require_security_admin(security)
        safe_role = check_identifier(role, field="role")
        safe_user = username.replace("'", "''")
        safe_host = host.replace("'", "''")
        await self._ranger.put_user_attributes(username, {})
        ranger_role = await self._ranger.get_role(role)
        if not ranger_role:
            raise AccessControlError("Role projection is not healthy")
        users = [dict(item) for item in ranger_role.get("users", [])]
        if not any(item.get("name") == username for item in users):
            users.append(RangerRoleMember(name=username).model_dump(by_alias=True))
        updated = RangerRole.model_validate({**ranger_role, "users": users})
        await self._ranger.put_role(updated)
        try:
            await _admin().execute(f"GRANT {safe_role} TO USER '{safe_user}'@'{safe_host}'")
        except Exception as exc:
            updated.users = [member for member in updated.users if member.name != username]
            await self._ranger.put_role(updated)
            raise AccessControlError("Role membership provisioning failed") from exc
        await self._audit_admin(
            security,
            action="GRANT_ROLE",
            object_type="ROLE_MEMBERSHIP",
            object_name=f"{role}:{username}",
            membership_host=host,
        )

    async def revoke_role(
        self, security: SecurityContext, *, role: str, username: str, host: str = "%"
    ) -> None:
        self.require_security_admin(security)
        if role.upper() == "ACCOUNTADMIN":
            raise AccessControlError("ACCOUNTADMIN membership cannot be revoked here")
        safe_role = check_identifier(role, field="role")
        safe_user = username.replace("'", "''")
        safe_host = host.replace("'", "''")
        ranger_role = await self._ranger.get_role(role)
        if not ranger_role:
            raise AccessControlError("Role projection is not healthy")
        updated = RangerRole.model_validate(ranger_role)
        updated.users = [member for member in updated.users if member.name != username]
        await self._ranger.put_role(updated)
        try:
            await _admin().execute(f"REVOKE {safe_role} FROM USER '{safe_user}'@'{safe_host}'")
        except Exception as exc:
            await self._ranger.put_role(RangerRole.model_validate(ranger_role))
            raise AccessControlError("Role membership revocation failed") from exc
        await self._audit_admin(
            security,
            action="REVOKE_ROLE",
            object_type="ROLE_MEMBERSHIP",
            object_name=f"{role}:{username}",
            membership_host=host,
        )

    async def grant_role_to_role(
        self, security: SecurityContext, *, parent_role: str, member_role: str
    ) -> None:
        self.require_security_admin(security)
        if "ACCOUNTADMIN" in {parent_role.upper(), member_role.upper()}:
            raise AccessControlError("ACCOUNTADMIN hierarchy is immutable")
        safe_parent = check_identifier(parent_role, field="parent role")
        safe_member = check_identifier(member_role, field="member role")
        parent = await self._ranger.get_role(parent_role)
        member = await self._ranger.get_role(member_role)
        if not parent or not member:
            raise AccessControlError("Both role projections must be healthy")
        previous = RangerRole.model_validate(parent)
        updated = previous.model_copy(deep=True)
        if not any(item.name == member_role for item in updated.roles):
            updated.roles.append(RangerRoleMember(name=member_role))
        await self._ranger.put_role(updated)
        try:
            await _admin().execute(f"GRANT {safe_member} TO ROLE {safe_parent}")
        except Exception as exc:
            await self._ranger.put_role(previous)
            raise AccessControlError("Role hierarchy provisioning failed") from exc
        await self._audit_admin(
            security,
            action="GRANT_ROLE_TO_ROLE",
            object_type="ROLE_HIERARCHY",
            object_name=f"{member_role}:{parent_role}",
        )

    async def revoke_role_from_role(
        self, security: SecurityContext, *, parent_role: str, member_role: str
    ) -> None:
        self.require_security_admin(security)
        if "ACCOUNTADMIN" in {parent_role.upper(), member_role.upper()}:
            raise AccessControlError("ACCOUNTADMIN hierarchy is immutable")
        safe_parent = check_identifier(parent_role, field="parent role")
        safe_member = check_identifier(member_role, field="member role")
        parent = await self._ranger.get_role(parent_role)
        if not parent:
            raise AccessControlError("Parent role projection is not healthy")
        previous = RangerRole.model_validate(parent)
        updated = previous.model_copy(deep=True)
        updated.roles = [item for item in updated.roles if item.name != member_role]
        await self._ranger.put_role(updated)
        try:
            await _admin().execute(f"REVOKE {safe_member} FROM ROLE {safe_parent}")
        except Exception as exc:
            await self._ranger.put_role(previous)
            raise AccessControlError("Role hierarchy revocation failed") from exc
        await self._audit_admin(
            security,
            action="REVOKE_ROLE_FROM_ROLE",
            object_type="ROLE_HIERARCHY",
            object_name=f"{member_role}:{parent_role}",
        )

    async def grant_access(
        self,
        security: SecurityContext,
        *,
        role: str,
        catalog: str,
        database: str,
        table: str,
        accesses: list[str],
        resource_type: (
            Literal["catalog", "database", "table", "materialized_view", "function"] | None
        ) = None,
    ) -> dict:
        self.require_security_admin(security)
        if role.upper() == "ACCOUNTADMIN":
            raise AccessControlError("ACCOUNTADMIN privileges are protected")
        policy = compile_access_policy(
            role=role,
            catalog=catalog,
            database=database,
            table=table,
            accesses=accesses,
            resource_type=resource_type,
        )
        existing = await self._ranger.get_policy(policy.name)
        if existing:
            previous = {
                str(access.get("type", "")).lower()
                for item in existing.get("policyItems", [])
                for access in item.get("accesses", [])
                if access.get("isAllowed", True)
            }
            policy = compile_access_policy(
                role=role,
                catalog=catalog,
                database=database,
                table=table,
                accesses=sorted(previous | {value.lower() for value in accesses}),
                resource_type=resource_type,
            )
        result = await self._apply_policy(security, policy)
        await self._audit_admin(
            security,
            action="GRANT_ACCESS",
            object_type="RANGER_POLICY",
            object_name=policy.name,
            ranger_ids=[result["id"]] if result.get("id") is not None else [],
        )
        return result

    async def revoke_access(
        self,
        security: SecurityContext,
        *,
        role: str,
        catalog: str,
        database: str,
        table: str,
        accesses: list[str],
        resource_type: (
            Literal["catalog", "database", "table", "materialized_view", "function"] | None
        ) = None,
    ) -> None:
        self.require_security_admin(security)
        if role.upper() == "ACCOUNTADMIN":
            raise AccessControlError("ACCOUNTADMIN privileges are protected")
        desired = compile_access_policy(
            role=role,
            catalog=catalog,
            database=database,
            table=table,
            accesses=accesses if resource_type is not None else [],
            resource_type=resource_type,
        )
        existing = await self._ranger.get_policy(desired.name)
        if not existing:
            return
        removed = {value.lower() for value in accesses}
        remaining = {
            str(access.get("type", "")).lower()
            for item in existing.get("policyItems", [])
            for access in item.get("accesses", [])
            if access.get("isAllowed", True)
        } - removed
        if not remaining:
            await self._ranger.delete_policy(int(existing["id"]))
            await self._audit_admin(
                security,
                action="REVOKE_ACCESS",
                object_type="RANGER_POLICY",
                object_name=desired.name,
                ranger_ids=[existing["id"]],
            )
            return
        policy = compile_access_policy(
            role=role,
            catalog=catalog,
            database=database,
            table=table,
            accesses=sorted(remaining),
            resource_type=resource_type,
        )
        result = await self._apply_policy(security, policy)
        await self._audit_admin(
            security,
            action="REVOKE_ACCESS",
            object_type="RANGER_POLICY",
            object_name=policy.name,
            ranger_ids=[result["id"]] if result.get("id") is not None else [],
        )

    async def put_data_scope(
        self,
        security: SecurityContext,
        *,
        principal: str,
        role: str,
        catalog: str,
        database: str,
        table: str,
        bindings: list[tuple[str, str, list[str]]],
    ) -> dict:
        self.require_security_admin(security)
        await self._validate_scope(principal, role, catalog, database, table, bindings)
        attributes: dict[str, str] = {}
        for dimension, _, values in bindings:
            if not values:
                raise AccessControlError("A data scope assignment cannot be empty")
            attributes[role_scope_attribute(role, dimension)] = ",".join(sorted(set(values)))
        policy = compile_row_filter_policy(
            role=role,
            catalog=catalog,
            database=database,
            table=table,
            bindings=bindings,
        )
        # LakeSpace's intent is committed before Ranger changes. An outcome that is
        # not confirmed stays PENDING and is reported for verification.
        await self._prepare_row_filter(
            security, policy, assignment=(principal, role, bindings),
        )
        await self._ranger.put_user_attributes(principal, attributes)
        try:
            result = await self._ranger.put_policy(policy)
        except RangerConflictError:
            await self._record_data_scope(
                security, principal, role, bindings, policy, None, ProjectionState.ERROR
            )
            raise
        await self._record_data_scope(
            security, principal, role, bindings, policy, result, ProjectionState.PROPAGATING
        )
        await self._audit_admin(
            security,
            action="PUT_DATA_SCOPE",
            object_type="RANGER_ROW_FILTER",
            object_name=policy.name,
            ranger_ids=[result["id"]] if result.get("id") is not None else [],
        )
        return result

    async def _prepare_row_filter(
        self,
        security: SecurityContext,
        policy: RangerPolicy,
        *,
        assignment: tuple[str, str, list[tuple[str, str, list[str]]]] | None = None,
        named: tuple[str, str] | None = None,
    ) -> None:
        async with metadata_db().transaction(security) as conn:
            repo = AccessControlMetadataRepository(conn, security)
            # Serialize first insert as well as edits. PENDING fences the Ranger call after commit.
            await conn.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (policy.name,)
            )
            current = await repo.get_policy_state(policy.name)
            if current and current["state"] not in {"ACTIVE", "PROPAGATING"}:
                raise AccessControlError("The current row filter needs verification before editing")
            live = await self._ranger.get_policy(policy.name)
            if current and not live:
                raise AccessControlError("The stored row filter is missing from Ranger")
            item = policy.row_filter_policy_items[0]
            scope = None
            conditions: dict[str, str] = {}
            if live:
                items = live.get("rowFilterPolicyItems") or []
                if (
                    not live.get("isEnabled", True)
                    or len(items) != 1
                    or items[0].get("roles") != item.roles
                    or items[0].get("conditions")
                    or items[0].get("users")
                    or items[0].get("groups")
                    or int(live.get("policyType", 0)) != 2
                    or any(live.get(key) for key in ("policyConditions", "validitySchedules"))
                    or live.get("resources") != policy.to_api()["resources"]
                    or items[0].get("accesses")
                    != policy.to_api()["rowFilterPolicyItems"][0]["accesses"]
                ):
                    raise AccessControlError("The existing row filter cannot be safely combined")
                expression = items[0].get("rowFilterInfo", {}).get("filterExpr")
                if not isinstance(expression, str) or not expression.strip():
                    raise AccessControlError("The existing row filter has no predicate")
                definitions = current.get("row_filter_definitions") if current else None
                if definitions is None:
                    if not is_managed_scope(expression, item.roles[0]):
                        raise AccessControlError(
                            "The existing scope is not a recognized managed predicate"
                        )
                    scope = expression
                else:
                    scope = definitions["scope"]
                    conditions = dict(definitions["named"])
                    if expression != intersect_filters(scope, conditions):
                        raise AccessControlError("The stored row filter differs from Ranger")
            if assignment:
                scope = item.row_filter_info.filter_expr
                principal, role, bindings = assignment
                for dimension, _, values in bindings:
                    existing = await repo.get_data_scope(principal, role, dimension)
                    await repo.put_data_scope(
                        principal,
                        role,
                        dimension,
                        values,
                        state=ProjectionState.PENDING,
                        expected_revision=existing["metadata_revision"] if existing else None,
                    )
            if named:
                name, predicate = named
                if name in conditions:
                    raise AccessControlError(
                        "A rule with this name already exists on the role and table"
                    )
                conditions[name] = predicate
            item.row_filter_info.filter_expr = intersect_filters(scope, conditions)
            await repo.put_policy_state(
                policy.name,
                {**policy.to_api(), "id": (live or {}).get("id"), "guid": (live or {}).get("guid")},
                ProjectionState.PENDING,
                expected_revision=current["metadata_revision"] if current else None,
                row_filter_definitions={"scope": scope, "named": conditions},
            )

    async def add_row_condition(
        self,
        security: SecurityContext,
        *,
        name: str,
        role: str,
        catalog: str,
        database: str,
        table: str,
        condition: str,
    ) -> dict:
        self.require_security_admin(security)
        for value in (name, role, catalog, database, table):
            check_identifier(value)
        try:
            column, predicate = named_predicate(condition)
        except ValueError as exc:
            raise AccessControlError(str(exc)) from exc
        if not await self._ranger.get_role(role):
            raise AccessControlError("The role does not exist in Ranger")
        metadata = await _admin("catalog_metadata").execute(
            f"SELECT COLUMN_NAME FROM `{catalog}`.information_schema.columns "
            "WHERE TABLE_SCHEMA=%s AND TABLE_NAME=%s AND COLUMN_NAME=%s",
            [database, table, column],
        )
        if not metadata["rows"]:
            raise AccessControlError("The row filter column does not exist")
        policy = compile_row_filter_policy(
            role=role, catalog=catalog, database=database, table=table, bindings=[]
        )
        await self._prepare_row_filter(security, policy, named=(name, predicate))
        try:
            result = await self._ranger.put_policy(policy)
        except RangerConflictError:
            await self._record_policy_state(security, policy, None, ProjectionState.ERROR)
            raise
        await self._record_policy_state(security, policy, result, ProjectionState.PROPAGATING)
        await self._audit_admin(
            security,
            action="CREATE_ROW_CONDITION",
            object_type="RANGER_ROW_FILTER",
            object_name=name,
            change_summary=f"Row filter {predicate} for {role}",
            ranger_ids=[result["id"]] if result.get("id") else [],
        )
        return result

    async def list_rule_definitions(self, security: SecurityContext) -> list[dict]:
        self.require_security_admin(security)
        policies = await self.list_managed_policies()
        async with metadata_db().transaction(security) as conn:
            cursor = await conn.execute(
                "SELECT policy_name,row_filter_definitions,mask_definition,metadata_revision "
                "FROM nova_meta.config_security_policies WHERE (row_filter_definitions IS NOT NULL "
                "OR mask_definition IS NOT NULL) AND state IN ('ACTIVE','PROPAGATING')"
            )
            definitions = {row["policy_name"]: row for row in await cursor.fetchall()}
        result = []
        for policy in policies:
            row = definitions.get(policy["name"]) or {}
            mask = row.get("mask_definition")
            if mask and self._same_mask(policy, compile_named_mask(**mask).to_api()):
                result.append({**policy, "name": mask["name"], "mask_definition": mask,
                               "metadata_revision": row["metadata_revision"]})
                continue
            definition = row.get("row_filter_definitions")
            if not definition or not definition["named"]:
                result.append(policy)
                continue
            items = policy.get("rowFilterPolicyItems", [])
            if len(items) != 1 or items[0].get("rowFilterInfo", {}).get(
                "filterExpr"
            ) != intersect_filters(
                definition["scope"],
                definition["named"],
            ):
                result.append(policy)
                continue
            parts = dict(definition["named"])
            if definition["scope"]:
                parts[policy["name"]] = definition["scope"]
            for name, predicate in parts.items():
                result.append(
                    {
                        **policy,
                        "id": f"{policy['id']}/{name}",
                        "name": name,
                        "rowFilterPolicyItems": [
                            {**items[0], "rowFilterInfo": {"filterExpr": predicate}}
                        ],
                    }
                )
        return result

    async def _validate_scope(
        self, principal: str, role: str, catalog: str, database: str, table: str,
        bindings: list[tuple[str, str, list[str]]],
    ) -> None:
        from app.common.identifiers import InvalidIdentifierError
        from app.modules.users.service import user_service

        try:
            for field, value in (
                ("principal", principal), ("role", role), ("catalog", catalog),
                ("database", database), ("table", table),
            ):
                check_identifier(value, field=field)
            dimensions: set[str] = set()
            if not bindings:
                raise AccessControlError("A data scope requires at least one binding")
            for dimension, column, values in bindings:
                check_identifier(dimension, field="dimension")
                check_identifier(column, field="column")
                if dimension in dimensions:
                    raise AccessControlError("Each scope dimension must have one binding")
                dimensions.add(dimension)
                if not values or any(
                    not isinstance(value, str) or not value or len(value) > 1024
                    or value == "__nova_no_scope__" or any(ord(c) < 32 for c in value)
                    for value in values
                ):
                    raise AccessControlError(
                        "Scope values must be nonempty text without control characters"
                    )
        except InvalidIdentifierError as exc:
            raise AccessControlError("Scope identifiers must be plain names") from exc
        users = await user_service.list_users()
        matches = [user for user in users if user.get("username") == principal]
        if not matches:
            raise AccessControlError("Scope principal does not exist")
        if not await self._ranger.get_role(role):
            raise AccessControlError("Scope role does not exist in Ranger")
        if not all(role in user.get("roles", []) for user in matches):
            raise AccessControlError("Scope role must be assigned to the principal")
        metadata = await _admin("catalog_metadata").execute(
            f"SELECT COLUMN_NAME FROM `{catalog}`.information_schema.columns "
            "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s",
            [database, table],
        )
        columns = {str(row[0]) for row in metadata["rows"]}
        if not columns or any(column not in columns for _, column, _ in bindings):
            raise AccessControlError("Scope table or column does not exist")

    async def save_named_mask(self, security: SecurityContext, body: NamedMaskRequest) -> dict:
        self.require_security_admin(security)
        if any(role.upper() == "ACCOUNTADMIN" for role in body.roles):
            raise AccessControlError("ACCOUNTADMIN privileges are protected")
        definition = body.model_dump(exclude={"expected_revision"})
        policy = compile_named_mask(**definition)
        available = {item["name"] for item in await self._ranger.list_roles()}
        if not set(body.roles + body.except_roles) <= available:
            raise AccessControlError("One or more selected roles no longer exist")
        async with metadata_db().transaction(security) as conn:
            await conn.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (policy.name,),
            )
            repo = AccessControlMetadataRepository(conn, security)
            current = await repo.get_policy_state(policy.name)
            live = await self._ranger.get_policy(policy.name)
            if current:
                if (current["metadata_revision"] != body.expected_revision
                        or current["state"] not in {"ACTIVE", "PROPAGATING"}
                        or not current.get("mask_definition") or not live):
                    raise AccessControlError("This mask changed or needs verification")
                previous = compile_named_mask(**current["mask_definition"]).to_api()
                if not self._same_mask(live, previous):
                    raise AccessControlError("The mask in Ranger differs from its saved definition")
            elif live or body.expected_revision is not None:
                raise AccessControlError("The current mask cannot be edited as a named rule")
            await repo.put_policy_state(
                policy.name, {**policy.to_api(), "id": (live or {}).get("id"),
                              "guid": (live or {}).get("guid")},
                ProjectionState.PENDING, expected_revision=body.expected_revision,
                mask_definition=definition,
            )
        try:
            result = await self._ranger.put_policy(policy)
        except RangerConflictError:
            await self._record_policy_state(security, policy, None, ProjectionState.ERROR)
            raise
        await self._record_policy_state(security, policy, result, ProjectionState.PROPAGATING)
        await self._audit_admin(
            security, action="CHANGE_MASK" if current else "CREATE_MASK",
            object_type="RANGER_MASK_POLICY", object_name=body.name,
            change_summary=self._mask_changes(current, definition),
            ranger_ids=[result["id"]] if result.get("id") is not None else [],
        )
        return result

    @staticmethod
    def _mask_changes(previous: dict | None, definition: dict) -> str:
        old = (previous or {}).get("mask_definition") or {}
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

    @staticmethod
    def _same_mask(live: dict, expected: dict) -> bool:
        if any(live.get(key) for key in ("conditions", "policyConditions", "validitySchedules",
                                         "additionalResources", "zoneName")):
            return False
        return all(
            _ranger_canonical(live.get(key, default)) == _ranger_canonical(expected[key])
            for key, default in (
                ("name", ""), ("service", ""), ("policyType", 0), ("policyPriority", 0),
                ("isEnabled", True), ("resources", {}), ("dataMaskPolicyItems", []),
                ("policyItems", []), ("denyPolicyItems", []), ("allowExceptions", []),
                ("denyExceptions", []), ("rowFilterPolicyItems", []),
            )
        )

    async def put_mask(
        self,
        security: SecurityContext,
        *,
        role: str,
        catalog: str,
        database: str,
        table: str,
        column: str,
        mask_type: MaskType,
        value_expression: str | None = None,
    ) -> dict:
        self.require_security_admin(security)
        policy = compile_mask_policy(
            role=role,
            catalog=catalog,
            database=database,
            table=table,
            column=column,
            mask_type=mask_type,
            value_expression=value_expression,
        )
        result = await self._apply_policy(security, policy)
        await self._audit_admin(
            security,
            action="PUT_MASK",
            object_type="RANGER_MASK_POLICY",
            object_name=policy.name,
            ranger_ids=[result["id"]] if result.get("id") is not None else [],
        )
        return result

    @staticmethod
    async def _put_policy_state(
        repo: AccessControlMetadataRepository,
        policy: RangerPolicy,
        result: dict | None,
        state: ProjectionState,
    ) -> None:
        current = await repo.get_policy_state(policy.name)
        if result is None:
            # The intent: the definition LakeSpace is about to send, keeping the
            # Ranger identity already known for this managed policy.
            result = {
                **policy.to_api(),
                "id": current["ranger_id"] if current else None,
                "guid": current["ranger_guid"] if current else None,
            }
        await repo.put_policy_state(
            policy.name,
            result,
            state,
            expected_revision=current["metadata_revision"] if current else None,
        )

    async def _record_policy_state(
        self,
        security: SecurityContext,
        policy: RangerPolicy,
        result: dict | None,
        state: ProjectionState,
    ) -> None:
        async with metadata_db().transaction(security) as conn:
            repo = AccessControlMetadataRepository(conn, security)
            await self._put_policy_state(repo, policy, result, state)

    async def _record_data_scope(
        self,
        security: SecurityContext,
        principal: str,
        role: str,
        bindings: list[tuple[str, str, list[str]]],
        policy: RangerPolicy,
        result: dict | None,
        state: ProjectionState,
    ) -> None:
        """Record the scope assignments and their row-filter policy together."""
        async with metadata_db().transaction(security) as conn:
            repo = AccessControlMetadataRepository(conn, security)
            for dimension, _, values in bindings:
                current = await repo.get_data_scope(principal, role, dimension)
                await repo.put_data_scope(
                    principal,
                    role,
                    dimension,
                    values,
                    state=state,
                    expected_revision=current["metadata_revision"] if current else None,
                )
            await self._put_policy_state(repo, policy, result, state)

    async def _apply_policy(self, security: SecurityContext, policy: RangerPolicy) -> dict:
        """Write one managed policy to Ranger: intent first, then the outcome.

        A refusal Ranger confirms is recorded as ``ERROR``; any other failure
        leaves the intent ``PENDING`` for verification rather than a replay.
        """
        await self._record_policy_state(security, policy, None, ProjectionState.PENDING)
        try:
            result = await self._ranger.put_policy(policy)
        except RangerConflictError:
            await self._record_policy_state(security, policy, None, ProjectionState.ERROR)
            raise
        await self._record_policy_state(security, policy, result, ProjectionState.PROPAGATING)
        return result

    async def list_managed_policies(self) -> list[dict]:
        prefix = f"{settings.RANGER_MANAGED_POLICY_PREFIX}/"
        return [
            policy
            for policy in await self._ranger.list_policies()
            if str(policy.get("name", "")).startswith(prefix)
        ]

    async def list_roles(self) -> list[dict]:
        return await self._ranger.list_roles()

    async def available_roles(
        self, security: SecurityContext, *, connection: object | None = None
    ) -> list[str]:
        """Roles this session can switch to, as ``USE ROLE`` decides.

        A held connection (the MySQL proxy) is asked for its grants, as role
        activation does; a web session uses the roles recorded for it at sign-in,
        which the role switch checks first. Either way a role must also exist in
        Ranger, because activation refuses one that does not.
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
        healthy = {str(role.get("name")) for role in await self.list_roles()}
        return sorted(assigned & healthy)

    async def role_privileges(self, role: str) -> list[dict]:
        privileges: list[dict] = []
        for policy in await self.list_managed_policies():
            if int(policy.get("policyType", 0)) != 0:
                continue
            resources = policy.get("resources", {})
            for item in policy.get("policyItems", []):
                if role not in item.get("roles", []):
                    continue
                for access in item.get("accesses", []):
                    if not access.get("isAllowed", True):
                        continue
                    privileges.append(
                        {
                            "GRANTEE": role,
                            "OBJECT_CATALOG": ",".join(
                                resources.get("catalog", {}).get("values", [])
                            ),
                            "OBJECT_DATABASE": ",".join(
                                resources.get("database", {}).get("values", [])
                            ),
                            "OBJECT_NAME": ",".join(
                                resources.get("table", {}).get("values", [])
                            ),
                            "OBJECT_TYPE": next(
                                (key.upper() for key in ("table", "materialized_view", "database",
                                                         "catalog") if key in resources),
                                "OTHER",
                            ),
                            "PRIVILEGE_TYPE": str(access.get("type", "")).upper(),
                            "IS_GRANTABLE": "NO",
                            "POLICY_NAME": policy.get("name"),
                            "AUTHORIZATION_PROVIDER": "Ranger",
                        }
                    )
        return privileges

    async def effective_access(self, *, principal: str, active_role: str, resource: str) -> dict:
        parts = resource.split(".")
        if len(parts) == 2:
            catalog, database, table = "default_catalog", parts[0], parts[1]
        elif len(parts) == 3:
            catalog, database, table = parts
        else:
            raise AccessControlError("Resource must be database.table or catalog.database.table")
        # Ranger's bootstrap policies also authorize roles such as ACCOUNTADMIN.
        # Restricting this preview to LakeSpace-managed policies makes real grants
        # look like gaps in Agent Verify Access.
        policies = await self._ranger.list_policies()
        matching = [
            policy
            for policy in policies
            if policy.get("service", settings.RANGER_SERVICE_NAME) == settings.RANGER_SERVICE_NAME
            and policy.get("isEnabled", True)
            and active_role
            in {
                role
                for key in ("policyItems", "rowFilterPolicyItems", "dataMaskPolicyItems")
                for item in policy.get(key, [])
                for role in item.get("roles", [])
            }
            and self._resource_matches(policy, catalog, database, table)
        ]
        attributes = await self._ranger.get_user_attributes(principal)
        object_access: set[str] = set()
        row_restrictions: list[str] = []
        column_restrictions: dict[str, str] = {}
        column_restriction_fingerprints: dict[str, str] = {}
        object_access_supported = self._object_access_comparison_supported(
            policies, catalog, database, table,
        )
        for policy in matching:
            for item in policy.get("policyItems", []):
                if active_role in item.get("roles", []):
                    object_access.update(
                        str(access.get("type", "")).upper()
                        for access in item.get("accesses", [])
                        if access.get("isAllowed", True)
                    )
            for item in policy.get("rowFilterPolicyItems", []):
                if active_role not in item.get("roles", []):
                    continue
                expression = str(item.get("rowFilterInfo", {}).get("filterExpr", ""))
                # Show the engine's FIND_IN_SET scope match as the IN list it means.
                expression = re.sub(
                    r"FIND_IN_SET\(\s*([^,()]+?)\s*,\s*"
                    r"(\$\{\{GET_USER_ATTR_Q\('[^']+',\s*'[^']*'\)\}\})\s*\)\s*>\s*0",
                    r"\1 IN (\2)",
                    expression,
                )
                expression = re.sub(
                    r"\$\{\{GET_USER_ATTR_Q\('([^']+)',\s*'[^']*'\)\}\}",
                    lambda match: self._quoted_scope_values(attributes.get(match.group(1))),
                    expression,
                )
                row_restrictions.append(expression)
            for item in policy.get("dataMaskPolicyItems", []):
                if active_role not in item.get("roles", []):
                    continue
                mask_type = str(item.get("dataMaskInfo", {}).get("dataMaskType", "MASK"))
                for column in policy.get("resources", {}).get("column", {}).get("values", []):
                    column_restrictions[str(column)] = mask_type
                    column_restriction_fingerprints[str(column)] = hashlib.sha256(
                        json.dumps(item.get("dataMaskInfo", {}), sort_keys=True).encode()
                    ).hexdigest()
        return {
            "principal": principal,
            "active_role": active_role,
            "resource": resource,
            "authorization_provider": "Ranger",
            "policies": matching,
            "policy_health": (
                "UNSUPPORTED" if not object_access_supported
                else "ACTIVE" if matching else "NO_MATCH"
            ),
            "object_access": sorted(object_access) if object_access_supported else [],
            "object_access_comparison_supported": object_access_supported,
            "row_restrictions": row_restrictions,
            "column_restrictions": column_restrictions,
            "column_restriction_fingerprints": column_restriction_fingerprints,
            "security_effects_fingerprint": self._security_effects_fingerprint(
                policies, catalog, database, table,
            ),
            "security_effects_comparison_supported": self._security_effects_comparison_supported(
                policies, catalog, database, table,
            ),
        }

    async def role_allows(
        self, *, principal: str, active_role: str, requests: list[AccessRequest]
    ) -> list[bool]:
        """Whether Ranger policies allow each request for the caller's active role.

        Every Ranger policy counts, including bootstrap policies, because they
        authorize roles such as ACCOUNTADMIN. Anything this preview cannot
        evaluate (conditions, schedules, column-scoped items) never becomes an
        allow, and any matching deny item refuses the request. A policy that
        could cover the request and uses Ranger semantics this preview does not
        evaluate (``allowExceptions``, ``isDenyAllElse``, a non-zero
        ``policyPriority``, wildcard patterns other than ``*``, exclusions)
        refuses it: callers such as Stream capture act on this answer with a
        service account, so it must never allow what Ranger would refuse.
        """
        if not principal or not active_role:
            return [False for _ in requests]
        policies = [
            policy
            for policy in await self._ranger.list_policies()
            if policy.get("service", settings.RANGER_SERVICE_NAME) == settings.RANGER_SERVICE_NAME
            and policy.get("isEnabled", True)
            and int(policy.get("policyType", 0)) == 0
        ]
        return [
            self._policies_allow(policies, principal, active_role, request)
            for request in requests
        ]

    @classmethod
    def _policies_allow(
        cls, policies: list[dict], principal: str, active_role: str, request: AccessRequest
    ) -> bool:
        wanted = request.access.lower()
        allowed = False
        for policy in policies:
            if cls._uses_unevaluated_semantics(policy) and cls._may_match(policy, request):
                return False
            if not cls._request_matches(policy, request):
                continue
            for item in policy.get("denyPolicyItems", []):
                if cls._item_grants(item, principal, active_role, wanted, deny=True):
                    return False
            if policy.get("conditions") or policy.get("validitySchedules"):
                continue
            allowed = allowed or any(
                cls._item_grants(item, principal, active_role, wanted, deny=False)
                for item in policy.get("policyItems", [])
            )
        return allowed

    @staticmethod
    def _item_grants(
        item: dict, principal: str, active_role: str, wanted: str, *, deny: bool
    ) -> bool:
        if item.get("conditions") and not deny:
            return False
        grantee = (
            active_role in item.get("roles", [])
            or principal in item.get("users", [])
            or "public" in item.get("groups", [])
        )
        return grantee and any(
            str(access.get("type", "")).lower() in {wanted, "all"}
            and access.get("isAllowed", True)
            for access in item.get("accesses", [])
        )

    @staticmethod
    def _uses_unevaluated_semantics(policy: dict) -> bool:
        """Ranger features ``_policies_allow`` does not evaluate exactly."""
        if (
            policy.get("allowExceptions")
            or policy.get("isDenyAllElse")
            or int(policy.get("policyPriority") or 0) != 0
        ):
            return True
        return any(
            resource.get("isExcludes")
            or any(
                str(value) != "*" and any(character in str(value) for character in "*?[]")
                for value in resource.get("values", [])
            )
            for resource in (policy.get("resources") or {}).values()
        )

    @classmethod
    def _may_match(cls, policy: dict, request: AccessRequest) -> bool:
        """Whether a policy of the request's level could cover it (conservatively)."""
        keys = set(policy.get("resources") or {})
        if request.table is not None:
            if "table" not in keys or keys - {"catalog", "database", "table", "column"}:
                return False
        elif request.database is not None:
            if keys - {"column"} != {"catalog", "database"}:
                return False
        elif keys != {"catalog"}:
            return False
        return cls.resource_may_cover(
            policy, request.catalog, request.database, request.table
        )

    @staticmethod
    def _request_matches(policy: dict, request: AccessRequest) -> bool:
        expected = {"catalog": request.catalog}
        if request.database is not None:
            expected["database"] = request.database
        if request.table is not None:
            expected["table"] = request.table
        resources = dict(policy.get("resources", {}))
        if request.table is not None and resources.get("column", {}).get("values") == ["*"]:
            resources.pop("column")
        if set(resources) != set(expected):
            return False
        for key, value in expected.items():
            resource = resources[key]
            matched = any(
                fnmatch.fnmatchcase(value.lower(), str(pattern).lower())
                for pattern in resource.get("values", [])
            )
            if matched == bool(resource.get("isExcludes")):
                return False
        return True

    @classmethod
    def _security_effects_fingerprint(
        cls, policies: list[dict], catalog: str, database: str, table: str,
    ) -> str:
        definitions = []
        for policy in policies:
            if (policy.get("service", settings.RANGER_SERVICE_NAME) != settings.RANGER_SERVICE_NAME
                    or not policy.get("isEnabled", True)
                    or int(policy.get("policyType", 0)) not in {1, 2}
                    or not cls._resource_matches(policy, catalog, database, table)):
                continue
            definition = {key: policy.get(key) for key in (
                "policyType", "policyPriority", "conditions", "validitySchedules",
                "rowFilterPolicyItems", "dataMaskPolicyItems", "denyPolicyItems",
                "denyExceptions", "allowExceptions",
            )}
            definition["column"] = policy.get("resources", {}).get("column")
            definitions.append(json.dumps(definition, sort_keys=True))
        return hashlib.sha256(json.dumps(sorted(definitions)).encode()).hexdigest()

    @classmethod
    def _security_effects_comparison_supported(
        cls, policies: list[dict], catalog: str, database: str, table: str,
    ) -> bool:
        for policy in policies:
            if (policy.get("service", settings.RANGER_SERVICE_NAME) != settings.RANGER_SERVICE_NAME
                    or not policy.get("isEnabled", True)
                    or int(policy.get("policyType", 0)) not in {1, 2}):
                continue
            resources = policy.get("resources", {})
            if any(
                resource.get("isExcludes") or resource.get("isRecursive")
                or any(value != "*" and any(character in str(value) for character in "*?[]")
                       for value in resource.get("values", []))
                for resource in resources.values()
            ):
                return False
            if not cls._resource_matches(policy, catalog, database, table):
                continue
            if (policy.get("conditions") or policy.get("validitySchedules")
                    or policy.get("policyPriority", 0) != 0):
                return False
            for key in ("rowFilterPolicyItems", "dataMaskPolicyItems"):
                for item in policy.get(key, []):
                    if item.get("users") or item.get("groups") or item.get("conditions"):
                        return False
        return True

    @staticmethod
    def _resource_matches(policy: dict, catalog: str, database: str, table: str) -> bool:
        resources = policy.get("resources", {})
        if not resources or set(resources) - {"catalog", "database", "table", "column"}:
            return False
        for key, expected in (("catalog", catalog), ("database", database), ("table", table)):
            values = {str(value) for value in resources.get(key, {}).get("values", [])}
            if values and "*" not in values and expected not in values:
                return False
        return True

    @staticmethod
    def resource_may_cover(
        policy: dict, catalog: str, database: str | None, table: str | None
    ) -> bool:
        """Whether a policy's resources could cover ``catalog.database.table``.

        ``None`` for the database or table checks a catalog- or database-level
        object; that level of the policy is then not compared.

        Conservative: anything this check cannot evaluate exactly counts as
        covering the table (unknown resource kinds, empty or recursive
        resources, character classes, glob exclusions). Names compare without
        regard to case and Ranger wildcards (``*``, ``?``) are expanded, so a
        caller refusing on "covered" fails closed. Conditions and validity
        schedules only narrow a policy, so they never make it miss.
        """
        resources = policy.get("resources") or {}
        if not resources or set(resources) - {"catalog", "database", "table", "column"}:
            return True
        for key, expected in (("catalog", catalog), ("database", database), ("table", table)):
            resource = resources.get(key)
            if resource is None or expected is None:
                continue
            values = [str(value) for value in resource.get("values") or []]
            if not values or resource.get("isRecursive"):
                continue
            name = expected.casefold()
            if resource.get("isExcludes"):
                if any(any(c in value for c in "*?[]") for value in values):
                    continue
                if name in {value.casefold() for value in values}:
                    return False
                continue
            if not any(
                value == "*"
                or "[" in value
                or "]" in value
                or fnmatch.fnmatchcase(name, value.casefold())
                for value in values
            ):
                return False
        return True

    @classmethod
    def _object_access_comparison_supported(
        cls,
        policies: list[dict],
        catalog: str,
        database: str,
        table: str,
    ) -> bool:
        for policy in policies:
            if (
                policy.get("service", settings.RANGER_SERVICE_NAME) != settings.RANGER_SERVICE_NAME
                or not policy.get("isEnabled", True)
                or int(policy.get("policyType", 0)) != 0
            ):
                continue
            resources = policy.get("resources", {})
            if not resources or set(resources) - {"catalog", "database", "table", "column"}:
                continue
            # A policy that cannot cover the table (compared conservatively:
            # case-insensitive, wildcards expanded, unknown shapes cover) has
            # no effect on it. Without this, one pattern elsewhere, such as the
            # Stream journal guard on ``__nova_stream_*``, would make every
            # table unsupported. ``_resource_matches`` ignores exclusions, so a
            # policy it matches is never skipped: the checks below refuse it.
            if not (cls.resource_may_cover(policy, catalog, database, table)
                    or cls._resource_matches(policy, catalog, database, table)):
                continue
            # The preview cannot evaluate Ranger exclusions, conditions, or
            # deny precedence. Consumers must not turn those into an allow.
            if any(
                resource.get("isExcludes")
                or resource.get("isRecursive")
                or any(
                    value != "*" and any(character in str(value) for character in "*?[]")
                    for value in resource.get("values", [])
                )
                for resource in resources.values()
            ):
                return False
            if not cls._resource_matches(policy, catalog, database, table):
                continue
            if resources.get("column", {}).get("values", ["*"]) != ["*"]:
                return False
            if any(
                policy.get(key)
                for key in (
                    "conditions",
                    "validitySchedules",
                    "policyPriority",
                    "isDenyAllElse",
                    "denyPolicyItems",
                    "denyExceptions",
                    "allowExceptions",
                )
            ) or any(item.get("conditions") for item in policy.get("policyItems", [])):
                return False
        return True

    @staticmethod
    def _quoted_scope_values(raw: str | None) -> str:
        if not raw:
            return "'<missing>'"
        escaped = [value.strip().replace("'", "''") for value in raw.split(",")]
        return ",".join(f"'{value}'" for value in escaped)

    async def health(self, security: SecurityContext) -> dict:
        try:
            health = await self._ranger.health()
        except RangerError as exc:
            return {"healthy": False, "reason": str(exc)}
        async with metadata_db().transaction(security, read_only=True) as conn:
            counts = await AccessControlMetadataRepository(conn, security).health_counts()
        return {
            "healthy": bool(health.get("reachable") and health.get("service_exists")),
            **health,
            "pending_propagation": counts["pending_propagation"],
            "drift_count": counts["drift_count"],
        }


access_control_service = AccessControlService()
