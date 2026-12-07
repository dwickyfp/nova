"""User and role administration API router.

Every endpoint here is a **security-administration** surface: the service layer
talks to StarRocks over ``_root_connect()`` (bypassing StarRocks RBAC entirely),
so the only thing standing between a logged-in user and ``DROP ROLE``,
``GRANT``, password resets and role membership changes is the check in this
module. Reads that expose the full user/role inventory are gated too — the
frontend hides the menu, but AGENTS.md is explicit that the frontend is not a
security boundary.

Access is granted to the StarRocks administrative roles only. Users holding
none of them get 403 from ``require_role`` before any SQL is built.
"""

from collections import Counter
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query

from app.common.metadata_audit import AuditReader
from app.common.news_entitlement import (
    is_news_enabled,
    is_scheduled_execution_account,
    set_news_enabled,
)
from app.common.preference_store import write_values
from app.common.user_flags import set_must_change_password
from app.core.config import settings
from app.core.exceptions import ForbiddenSQLError, LakeSpaceException
from app.core.metadata_db import MetadataOutcomeUnknown
from app.core.metadata_scope import actor_for, metadata_transaction
from app.core.role_gates import require_active_role
from app.modules.access_control.security_context import SecurityContext
from app.modules.access_control.service import AccessControlError, access_control_service
from app.modules.auth.user_store import LakeSpaceUserRepository
from app.modules.users.lakespace_roles import lakespace_role_admin
from app.modules.users.lakespace_users import lakespace_user_admin
from app.modules.users.schemas import (
    RoleCreate,
    RoleMemberChange,
    RolePrivilegeChange,
    UserAuthenticationResponse,
    UserCreate,
    UserDefaultRolesResponse,
    UserDetailResponse,
    UserListResponse,
    UserLockChange,
    UserPasswordReset,
    UserResetPasswordResponse,
    UserResponse,
    UserRoleAssign,
    UserUpdate,
)
from app.modules.users.service import PROTECTED_USERS, user_service
from app.sql_frontend.engine import current_engine

router = APIRouter()

# Roles permitted to administer users and roles. ACCOUNTADMIN is the LakeSpace super
# user; the rest are the StarRocks system roles that carry user/security
# administration privileges.
ADMIN_ROLES = ("ACCOUNTADMIN", "SECURITYADMIN", "user_admin", "security_admin")

# Built once so routes can use a module-level dependency instead of calling
# `Depends(...)` in argument defaults (ruff B008).
_admin = require_active_role(*ADMIN_ROLES)
require_admin = Depends(_admin)


def _security(user: dict) -> SecurityContext:
    return SecurityContext.from_session(user)


def _on_lakespace() -> bool:
    """Roles live in the PG policy store on the LakeSpace engine
    (``lakespace_roles``), in StarRocks and Ranger otherwise."""
    return current_engine().signs_in_by_identity


def _has_engine_update(body: UserUpdate) -> bool:
    return any(
        (
            body.password is not None,
            bool(body.granted_roles_add),
            bool(body.granted_roles_remove),
            body.default_role_mode is not None,
            body.max_user_connections is not None,
            body.catalog is not None,
            body.database is not None,
            bool(body.session_properties),
            bool(body.clear_properties),
        )
    )


def _refusal(error: Exception) -> Exception:
    """An ACCOUNTADMIN guard is 403. On LakeSpace a refusal of the policy
    store keeps its own status (403, 409, 503); on StarRocks it stays 400."""
    if isinstance(error, PermissionError):
        return ForbiddenSQLError(str(error))
    if _on_lakespace():
        return error
    return HTTPException(status_code=400, detail=str(error))


def _grant_scope(
    body: RolePrivilegeChange,
) -> tuple[str, str, Literal["database", "catalog"] | None]:
    if body.selector_mode != "specific" or body.with_grant_option:
        raise AccessControlError("Only exact objects and administrator grants are supported")
    names = [body.catalog, body.database, body.object_name]
    if any("*" in value or "?" in value for value in names if value):
        raise AccessControlError("Choose one named object")
    if body.scope == "CATALOG" and body.catalog:
        return "*", "*", "catalog"
    if body.scope == "DATABASE" and body.database:
        return body.database, "*", "database"
    if body.scope == "TABLE" and body.database and body.object_name:
        return body.database, body.object_name, None
    raise AccessControlError("This object type is unavailable for grants")


@router.get("/databases")
async def list_databases(user: dict = require_admin):
    try:
        databases = await user_service.list_databases()
        return {"databases": databases, "count": len(databases)}
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/databases/{db}/tables")
async def list_tables(db: str, user: dict = require_admin):
    try:
        tables = await user_service.list_tables(db)
        return {"database": db, "tables": tables, "count": len(tables)}
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


def _stored_identity(row: dict) -> dict:
    name = row["user_name"]
    return {
        "username": name,
        "identity": name,
        "host": "%",
        "is_protected": name in PROTECTED_USERS or "accountadmin" in row["roles"],
        "roles": row["roles"],
        "default_role_mode": "explicit",
        "default_roles": [row["default_role"]],
        "auth_mode": "password",
        "password_enabled": row["has_password"],
        "locked": row["locked"],
        "lock_revision": row["revision"],
    }


@router.put("/{username}/account-lock")
async def set_account_lock(username: str, body: UserLockChange, user: dict = require_admin):
    if current_engine().name != "nova":
        raise HTTPException(409, "Account locking becomes available at the W5 cutover")
    actor = actor_for(user)
    async with metadata_transaction(actor) as scope:
        repo = LakeSpaceUserRepository(scope.connection, actor)
        row = await repo.user(username)
        if row is None:
            raise HTTPException(404, "User not found")
        if _stored_identity(row)["is_protected"]:
            raise HTTPException(403, "Protected users cannot be locked or unlocked")
        revision = await repo.set_locked(
            username,
            body.locked,
            expected_revision=body.expected_revision,
        )
    return {"locked": body.locked, "lock_revision": revision}


async def _directory_fields(users: list[dict], actor: SecurityContext) -> None:
    if not users:
        return
    async with metadata_transaction(actor, read_only=True) as scope:
        cursor = await scope.connection.execute(
            "SELECT user_name,pref_value FROM nova_meta.config_user_preferences "
            "WHERE pref_key='studio.preferred_name' AND NOT is_deleted AND user_name=ANY(%s)",
            ([entry["username"] for entry in users],),
        )
        names = {row["user_name"]: row["pref_value"] for row in await cursor.fetchall()}
    services = {settings.WORKER_IMPERSONATION_USER, settings.STREAM_WRITER_USER} - {""}
    for entry in users:
        entry["display_name"] = names.get(entry["username"])
        entry["is_service"] = entry["username"] in services or is_scheduled_execution_account(
            entry["username"]
        )


async def _audit_fields(detail: dict, username: str, host: str, actor: SecurityContext) -> None:
    """When each role was granted, when the user was created and their recent activity."""
    async with metadata_transaction(actor, read_only=True) as scope:
        reader = AuditReader(scope.connection)
        edges = {f"{role}:{username}": role for role in detail["roles"]}
        grants = await reader.membership_grants(list(edges), host)
        detail["membership_grants"] = {edges[edge]: grant for edge, grant in grants.items()}
        creation = await reader.current_creation("user", detail["identity"])
        if creation:
            detail["created_at"] = creation["event_time"]
            if detail.get("unique_login"):
                detail["recent_activity"] = await reader.recent_activity(
                    username, creation["event_time"],
                )


@router.get("", response_model=UserListResponse)
async def list_users(user: dict = require_admin):
    if _on_lakespace():
        users = await lakespace_user_admin.list_users(_security(user))
    else:
        users = await user_service.list_users()
    await _directory_fields(users, actor_for(user))
    return UserListResponse(
        users=[UserResponse(**entry) for entry in users],
        count=len(users),
    )


@router.post("", response_model=UserResponse, status_code=201)
async def create_user(body: UserCreate, user: dict = require_admin):
    if _on_lakespace():
        try:
            return UserResponse(**await lakespace_user_admin.create(_security(user), body))
        except (LakeSpaceException, PermissionError) as e:
            raise _refusal(e) from e
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e)) from e
    try:
        await user_service.create_user(
            username=body.username,
            password=body.password,
            host=body.host,
            max_user_connections=body.max_user_connections,
            catalog=body.catalog,
            database=body.database,
            session_properties=body.session_properties,
        )
        assigned: list[str] = []
        try:
            for role in body.granted_roles:
                await access_control_service.assign_role(
                    _security(user), role=role, username=body.username, host=body.host
                )
                assigned.append(role)
            await user_service.set_default_roles(
                body.username, body.host, body.default_role_mode, body.default_roles
            )
            if body.display_name.strip() or body.require_password_change or body.news_enabled:
                actor = actor_for(user)
                async with metadata_transaction(actor):
                    if body.display_name.strip():
                        await write_values(
                            actor,
                            body.username,
                            {"studio.preferred_name": body.display_name.strip()},
                        )
                    if body.require_password_change:
                        await set_must_change_password(body.username, required=True, actor=actor)
                    if body.news_enabled:
                        await set_news_enabled(body.username, enabled=True, actor=user)
        except MetadataOutcomeUnknown:
            # The flag transaction may already have committed. Keep the account for reconciliation.
            raise
        except Exception:
            for role in reversed(assigned):
                await access_control_service.revoke_role(
                    _security(user), role=role, username=body.username, host=body.host
                )
            await user_service.drop_user(body.username, host=body.host)
            raise
        created = next(
            (
                entry
                for entry in await user_service.list_users()
                if entry["username"] == body.username and entry["host"] == body.host
            ),
            None,
        )
        if not created:
            created = {
                "username": body.username,
                "host": body.host,
                "identity": f"'{body.username}'@'{body.host}'",
                "is_protected": False,
                "roles": body.granted_roles,
                "default_roles": body.default_roles,
                "default_role_mode": body.default_role_mode,
                "auth_plugin": None,
                "auth_mode": "native_password",
                "password_enabled": True,
                "properties": {
                    "max_user_connections": (
                        "" if body.max_user_connections is None else str(body.max_user_connections)
                    ),
                    "catalog": body.catalog or "",
                    "database": body.database or "",
                },
            }
        return UserResponse(**created)
    except MetadataOutcomeUnknown:
        raise
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Unable to create user") from exc


@router.put("/{username}")
async def update_user(
    username: str,
    body: UserUpdate,
    host: str = Query("%"),
    user: dict = require_admin,
):
    try:
        executed: list[str] = []
        if _on_lakespace() and (body.news_enabled is None or _has_engine_update(body)):
            executed = await lakespace_user_admin.update(_security(user), username, body, host)
            if not executed:
                raise ValueError("No update fields provided")
        elif body.news_enabled is None or _has_engine_update(body):
            for role in body.granted_roles_add:
                await access_control_service.assign_role(
                    _security(user), role=role, username=username, host=host
                )
                executed.append(f"GRANT ROLE {role}")
            for role in body.granted_roles_remove:
                await access_control_service.revoke_role(
                    _security(user), role=role, username=username, host=host
                )
                executed.append(f"REVOKE ROLE {role}")
            has_marker_update = any(
                (
                    body.password is not None,
                    body.default_role_mode is not None,
                    body.max_user_connections is not None,
                    body.catalog is not None,
                    body.database is not None,
                    bool(body.session_properties),
                    bool(body.clear_properties),
                )
            )
            if has_marker_update:
                executed.extend(
                    await user_service.update_user(
                        username=username,
                        host=host,
                        password=body.password,
                        default_role_mode=body.default_role_mode,
                        default_roles=body.default_roles,
                        max_user_connections=body.max_user_connections,
                        catalog=body.catalog,
                        database=body.database,
                        session_properties=body.session_properties,
                        clear_properties=body.clear_properties,
                    )
                )
            if not executed:
                raise ValueError("No update fields provided")
        if body.news_enabled is not None:
            if _on_lakespace():
                await lakespace_user_admin.detail(_security(user), username, host)
            else:
                await user_service.get_user_detail(username, host=host)
            await set_news_enabled(username, enabled=body.news_enabled, actor=user)
            executed.append(f"SET NEWS {'ON' if body.news_enabled else 'OFF'}")
        return {"username": username, "host": host, "updated": executed}
    except LakeSpaceException as e:
        raise _refusal(e) from e
    except PermissionError as e:
        raise ForbiddenSQLError(str(e)) from e
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.delete("/{username}", status_code=204)
async def drop_user(
    username: str,
    host: str = Query("%"),
    user: dict = require_admin,
):
    if _on_lakespace():
        try:
            await lakespace_user_admin.drop(_security(user), username, host)
        except (LakeSpaceException, PermissionError) as e:
            raise _refusal(e) from e
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e)) from e
        return
    try:
        detail = await user_service.get_user_detail(username, host=host)
        roles = list(detail.get("roles", []))
        revoked: list[str] = []
        # The person's MCP sign-ins (0093) go first: a removed person keeps no
        # token, and a failure here stops the removal rather than leaving one.
        from app.modules.agents.repository import agent_repository

        await agent_repository.mcp_oauth_forget_user(username)
        try:
            for role in roles:
                await access_control_service.revoke_role(
                    _security(user), role=role, username=username, host=host
                )
                revoked.append(role)
            await user_service.drop_user(username, host=host)
        except Exception:
            for role in revoked:
                await access_control_service.assign_role(
                    _security(user), role=role, username=username, host=host
                )
            raise
    except PermissionError as e:
        raise ForbiddenSQLError(str(e)) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/{username}/grants")
async def get_user_grants(
    username: str,
    host: str = Query("%"),
    user: dict = require_admin,
):
    try:
        if _on_lakespace():
            grants = await lakespace_user_admin.grants(_security(user), username, host)
        else:
            grants = await user_service.get_user_grants(username, host=host)
        return {"username": username, "host": host, "grants": grants, "count": len(grants)}
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/{username}/detail", response_model=UserDetailResponse)
async def get_user_detail(
    username: str,
    host: str = Query("%"),
    user: dict = require_admin,
):
    try:
        if _on_lakespace():
            detail = await lakespace_user_admin.detail(_security(user), username, host)
        else:
            detail = await user_service.get_user_detail(username, host=host)
        await _directory_fields([detail], actor_for(user))
        await _audit_fields(detail, username, host, actor_for(user))
        news_enabled = await is_news_enabled(username, actor_for(user))
        return UserDetailResponse(**detail, news_enabled=news_enabled)
    except LakeSpaceException as e:
        raise _refusal(e) from e
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/{username}/properties")
async def get_user_properties(
    username: str,
    user: dict = require_admin,
):
    try:
        # LakeSpace users have no StarRocks session properties.
        properties = {} if _on_lakespace() else await user_service.get_user_properties(username)
        return {"username": username, "properties": properties}
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/{username}/authentication", response_model=UserAuthenticationResponse)
async def get_user_authentication(
    username: str,
    host: str = Query("%"),
    user: dict = require_admin,
):
    try:
        if _on_lakespace():
            return UserAuthenticationResponse(
                **await lakespace_user_admin.authentication(_security(user), username, host)
            )
        return UserAuthenticationResponse(
            **await user_service.get_user_authentication(username, host=host)
        )
    except LakeSpaceException as e:
        raise _refusal(e) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/{username}/default-roles", response_model=UserDefaultRolesResponse)
async def get_user_default_roles(
    username: str,
    host: str = Query("%"),
    user: dict = require_admin,
):
    try:
        if _on_lakespace():
            return UserDefaultRolesResponse(
                **await lakespace_user_admin.default_roles(_security(user), username, host)
            )
        return UserDefaultRolesResponse(
            **await user_service.get_user_default_roles(username, host=host)
        )
    except LakeSpaceException as e:
        raise _refusal(e) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.post("/{username}/roles", status_code=201)
async def assign_role(
    username: str,
    body: UserRoleAssign,
    user: dict = require_admin,
):
    try:
        if _on_lakespace():
            await lakespace_role_admin.add_member(
                _security(user), body.role, member_type="user", member=username
            )
        else:
            await access_control_service.assign_role(
                _security(user), role=body.role, username=username, host=body.host
            )
        return {"message": f"Role '{body.role}' assigned to '{username}@{body.host}'"}
    except LakeSpaceException as e:
        raise _refusal(e) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.post(
    "/{username}/reset-password",
    response_model=UserResetPasswordResponse,
    response_model_exclude_none=True,
)
async def reset_user_password(
    username: str,
    body: UserPasswordReset | None = None,
    host: str = Query("%"),
    user: dict = require_admin,
):
    try:
        password: str | None
        if _on_lakespace():
            # LakeSpace generates the new password; choosing one is refused.
            if body is not None:
                raise ValueError("A chosen password is unavailable on LakeSpace")
            password = await lakespace_user_admin.reset_password(
                _security(user), username, host
            )
        else:
            password = await user_service.reset_password(
                username, host=host, actor=actor_for(user),
                password=body.password.get_secret_value() if body else None,
                require_change=body.require_password_change if body else None,
            )
        return UserResetPasswordResponse(
            username=username,
            host=host,
            password=password,
            message="Password reset successfully",
        )
    except LakeSpaceException as e:
        raise _refusal(e) from e
    except PermissionError as e:
        raise ForbiddenSQLError(str(e)) from e
    except ValueError as e:
        raise HTTPException(
            status_code=400, detail="Check the account and password requirements"
        ) from e
    except Exception:
        raise HTTPException(
            status_code=503,
            detail="Password reset was not confirmed. Check the account before retrying.",
        ) from None


@router.delete("/{username}/roles/{role}", status_code=204)
async def revoke_role(
    username: str,
    role: str,
    host: str = Query("%"),
    user: dict = require_admin,
):
    try:
        if _on_lakespace():
            await lakespace_role_admin.remove_member(
                _security(user), role, member_type="user", member=username
            )
        else:
            await access_control_service.revoke_role(
                _security(user), role=role, username=username, host=host
            )
    except LakeSpaceException as e:
        raise _refusal(e) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/roles")
async def list_roles(user: dict = require_admin):
    if _on_lakespace():
        roles = await lakespace_role_admin.list_roles(_security(user))
        return {"roles": roles, "count": len(roles)}
    roles = await user_service.list_roles()
    managed = {r["name"]: r for r in await access_control_service.list_roles()}
    for role in roles:
        authority = managed.get(role["name"], {})
        role["description"] = authority.get("description")
        members = authority.get("users")
        role["member_count"] = len(members) if isinstance(members, list) else None
    return {"roles": roles, "count": len(roles)}


@router.post("/roles", status_code=201)
async def create_role(body: RoleCreate, user: dict = require_admin):
    try:
        if _on_lakespace():
            if body.copy_from is not None:
                raise ValueError("Copying a role is not available on LakeSpace")
            name = await lakespace_role_admin.create_role(_security(user), body.role_name)
            return {"message": f"Role '{name}' created", "role": name}
        if body.copy_from is not None:
            await access_control_service.copy_role(
                _security(user),
                source=body.copy_from,
                target=body.role_name,
                description=body.description,
            )
        else:
            await access_control_service.create_role(
                _security(user),
                body.role_name,
                body.description,
            )
        return {"message": f"Role '{body.role_name}' created", "role": body.role_name}
    except LakeSpaceException as e:
        raise _refusal(e) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/roles/{name}")
async def get_role_detail(name: str, user: dict = require_admin):
    try:
        if _on_lakespace():
            # The Access pages offer LakeSpace's object kinds and ALL/FUTURE
            # scopes only where the engine itself grants them.
            return {**await lakespace_role_admin.detail(_security(user), name),
                    "authorization_provider": "LakeSpace"}
        detail = await user_service.get_role_detail(name)
        members = detail["members"]
        login_counts = Counter(account["username"] for account in await user_service.list_users())
        edges = [f"{role}:{name}" for role in members["nested_roles"]]
        edges.extend(f"{name}:{role}" for role in members["parent_roles"])
        async with metadata_transaction(_security(user), read_only=True) as scope:
            reader = AuditReader(scope.connection)
            members["nesting_grants"] = await reader.role_nesting_grants(edges)
            creation = await reader.current_creation("role", name)
            detail["created_by"] = creation["user_name"] if creation else None
            hosts = {member["host"] for member in members["users"]}
            for host in hosts:
                cohort = [member for member in members["users"] if member["host"] == host]
                membership = await reader.membership_grants(
                    [f"{name}:{member['username']}" for member in cohort], host,
                )
                for member in cohort:
                    member.update(membership.get(f"{name}:{member['username']}", {}))
            principals = [member["username"] for member in members["users"]]
            uses = await reader.role_use(name, principals)
            for member in members["users"]:
                last = uses.get(member["username"])
                if (login_counts[member["username"]] == 1 and last and member.get("granted_at")
                        and last >= member["granted_at"]):
                    member["last_used"] = last
        detail["privileges"] = await access_control_service.role_privileges(name)
        detail["grants"] = [
            f"RANGER POLICY {item['POLICY_NAME']}"
            for item in detail["privileges"]
        ]
        detail["authorization_provider"] = "Ranger"
        return detail
    except LakeSpaceException as e:
        raise _refusal(e) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.delete("/roles/{name}", status_code=204)
async def drop_role(name: str, user: dict = require_admin):
    try:
        if _on_lakespace():
            await lakespace_role_admin.drop_role(_security(user), name)
        else:
            await access_control_service.drop_role(_security(user), name)
    except (LakeSpaceException, PermissionError) as e:
        raise _refusal(e) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/roles/{name}/privileges")
async def get_role_privileges(name: str, user: dict = require_admin):
    try:
        if _on_lakespace():
            privileges = await lakespace_role_admin.privileges(_security(user), name)
        else:
            privileges = await access_control_service.role_privileges(name)
        return {"role": name, "privileges": privileges, "count": len(privileges)}
    except LakeSpaceException as e:
        raise _refusal(e) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.post("/roles/{name}/privileges", status_code=201)
async def grant_privilege(
    name: str,
    body: RolePrivilegeChange,
    user: dict = require_admin,
):
    if _on_lakespace():
        try:
            sql = await lakespace_role_admin.change_privilege(
                _security(user), name, body, grant=True
            )
        except PermissionError as e:
            raise ForbiddenSQLError(str(e)) from e
        except LakeSpaceException as e:
            raise _refusal(e) from e
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e)) from e
        return {"message": f"Privilege granted to role '{name}'", "sql": sql}
    try:
        database, table, resource_type = _grant_scope(body)
        await access_control_service.grant_access(
            _security(user),
            role=name,
            catalog=body.catalog or "default_catalog",
            database=database,
            table=table,
            accesses=[body.privilege],
            resource_type=resource_type,
        )
        sql = "RANGER POLICY UPDATE"
        return {"message": f"Privilege granted to role '{name}'", "sql": sql}
    except PermissionError as e:
        raise ForbiddenSQLError(str(e)) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.delete("/roles/{name}/privileges")
async def revoke_privilege(
    name: str,
    body: RolePrivilegeChange,
    user: dict = require_admin,
):
    if _on_lakespace():
        try:
            sql = await lakespace_role_admin.change_privilege(
                _security(user), name, body, grant=False
            )
        except PermissionError as e:
            raise ForbiddenSQLError(str(e)) from e
        except LakeSpaceException as e:
            raise _refusal(e) from e
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e)) from e
        return {"message": f"Privilege revoked from role '{name}'", "sql": sql}
    try:
        database, table, resource_type = _grant_scope(body)
        await access_control_service.revoke_access(
            _security(user),
            role=name,
            catalog=body.catalog or "default_catalog",
            database=database,
            table=table,
            accesses=[body.privilege],
            resource_type=resource_type,
        )
        sql = "RANGER POLICY UPDATE"
        return {"message": f"Privilege revoked from role '{name}'", "sql": sql}
    except PermissionError as e:
        raise ForbiddenSQLError(str(e)) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/roles/{name}/members")
async def get_role_members(name: str, user: dict = require_admin):
    try:
        if _on_lakespace():
            members = await lakespace_role_admin.members(_security(user), name)
        else:
            members = await user_service.get_role_members(name)
        return {"role": name, "members": members}
    except LakeSpaceException as e:
        raise _refusal(e) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.post("/roles/{name}/members", status_code=201)
async def grant_role_member(
    name: str,
    body: RoleMemberChange,
    user: dict = require_admin,
):
    try:
        if _on_lakespace():
            await lakespace_role_admin.add_member(
                _security(user), name, member_type=body.member_type, member=body.member_name
            )
        elif body.member_type == "user":
            await access_control_service.assign_role(
                _security(user), role=name, username=body.member_name, host=body.host
            )
        else:
            await access_control_service.grant_role_to_role(
                _security(user), parent_role=name, member_role=body.member_name
            )
        return {"message": f"Member granted to role '{name}'"}
    except (LakeSpaceException, PermissionError) as e:
        raise _refusal(e) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.delete("/roles/{name}/members")
async def revoke_role_member(
    name: str,
    body: RoleMemberChange,
    user: dict = require_admin,
):
    try:
        if _on_lakespace():
            await lakespace_role_admin.remove_member(
                _security(user), name, member_type=body.member_type, member=body.member_name
            )
        elif body.member_type == "user":
            await access_control_service.revoke_role(
                _security(user), role=name, username=body.member_name, host=body.host
            )
        else:
            await access_control_service.revoke_role_from_role(
                _security(user), parent_role=name, member_role=body.member_name
            )
        return {"message": f"Member revoked from role '{name}'"}
    except (LakeSpaceException, PermissionError) as e:
        raise _refusal(e) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
