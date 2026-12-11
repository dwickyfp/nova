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

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query

from app.common import legacy_principals
from app.common.metadata_audit import AuditReader
from app.common.news_entitlement import (
    is_news_enabled,
    is_scheduled_execution_account,
    set_news_enabled,
)
from app.common.preference_store import write_values
from app.core.config import settings
from app.core.exceptions import ForbiddenSQLError, LakeSpaceException
from app.core.metadata_db import MetadataOutcomeUnknown
from app.core.metadata_scope import actor_for, metadata_transaction
from app.core.role_gates import require_active_role
from app.modules.access_control.security_context import SecurityContext
from app.modules.access_control.service import AccessControlError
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

router = APIRouter()

# Roles permitted to administer users and roles. ACCOUNTADMIN is the LakeSpace super
# user; the rest are the StarRocks system roles that carry user/security
# administration privileges.
ADMIN_ROLES = ("ACCOUNTADMIN", "SECURITYADMIN", "user_admin", "security_admin")

# Built once so routes can use a module-level dependency instead of calling
# `Depends(...)` in argument defaults (ruff B008).
_admin = require_active_role(*ADMIN_ROLES)
require_admin = Depends(_admin)


#: The name LakeStudio greets a person by (the workspaces' preference key).
PREFERRED_NAME = "studio.preferred_name"


#: Accounts the Access pages never change.
PROTECTED_USERS = legacy_principals.PRIVILEGED


def _security(user: dict) -> SecurityContext:
    return SecurityContext.from_session(user)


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
    return error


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
        databases = await lakespace_role_admin.databases(_security(user))
        return {"databases": databases, "count": len(databases)}
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/databases/{db}/tables")
async def list_tables(db: str, user: dict = require_admin):
    try:
        tables = await lakespace_role_admin.tables(_security(user), db)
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
            "SELECT user_name,pref_value FROM lakespace_meta.config_user_preferences "
            "WHERE pref_key=%s AND NOT is_deleted AND user_name=ANY(%s)",
            (PREFERRED_NAME, [entry["username"] for entry in users]),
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
    users = await lakespace_user_admin.list_users(_security(user))
    await _directory_fields(users, actor_for(user))
    return UserListResponse(
        users=[UserResponse(**entry) for entry in users],
        count=len(users),
    )


@router.post("", response_model=UserResponse, status_code=201)
async def create_user(body: UserCreate, user: dict = require_admin):
    security = _security(user)
    try:
        # The account and its first settings commit together or not at all.
        async with metadata_transaction(security):
            created = await lakespace_user_admin.create(security, body)
            if body.display_name.strip():
                await write_values(security, body.username,
                                   {PREFERRED_NAME: body.display_name.strip()})
            if body.news_enabled:
                await set_news_enabled(body.username, enabled=True, actor=user)
        return UserResponse(**created)
    except (LakeSpaceException, PermissionError) as e:
        raise _refusal(e) from e
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except MetadataOutcomeUnknown:
        raise
    except Exception as exc:
        # An unexpected failure may carry the statement and its password.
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
        if body.news_enabled is None or _has_engine_update(body):
            executed = await lakespace_user_admin.update(_security(user), username, body, host)
            if not executed:
                raise ValueError("No update fields provided")
        if body.news_enabled is not None:
            await lakespace_user_admin.detail(_security(user), username, host)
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
    try:
        await lakespace_user_admin.drop(_security(user), username, host)
    except (LakeSpaceException, PermissionError) as e:
        raise _refusal(e) from e
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    return


@router.get("/{username}/grants")
async def get_user_grants(
    username: str,
    host: str = Query("%"),
    user: dict = require_admin,
):
    try:
        grants = await lakespace_user_admin.grants(_security(user), username, host)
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
        detail = await lakespace_user_admin.detail(_security(user), username, host)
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
    # LakeSpace users carry no engine session properties.
    return {"username": username, "properties": {}}


@router.get("/{username}/authentication", response_model=UserAuthenticationResponse)
async def get_user_authentication(
    username: str,
    host: str = Query("%"),
    user: dict = require_admin,
):
    try:
        return UserAuthenticationResponse(
            **await lakespace_user_admin.authentication(_security(user), username, host)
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
        return UserDefaultRolesResponse(
            **await lakespace_user_admin.default_roles(_security(user), username, host)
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
        await lakespace_role_admin.add_member(
            _security(user), body.role, member_type="user", member=username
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
        # LakeSpace generates the new password; choosing one is refused.
        if body is not None:
            raise ValueError("A chosen password is unavailable on LakeSpace")
        password = await lakespace_user_admin.reset_password(
            _security(user), username, host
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
        await lakespace_role_admin.remove_member(
            _security(user), role, member_type="user", member=username
        )
    except LakeSpaceException as e:
        raise _refusal(e) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/roles")
async def list_roles(user: dict = require_admin):
    roles = await lakespace_role_admin.list_roles(_security(user))
    return {"roles": roles, "count": len(roles)}


@router.post("/roles", status_code=201)
async def create_role(body: RoleCreate, user: dict = require_admin):
    try:
        if body.copy_from is not None:
            raise ValueError("Copying a role is not available on LakeSpace")
        name = await lakespace_role_admin.create_role(_security(user), body.role_name)
        return {"message": f"Role '{name}' created", "role": name}
    except LakeSpaceException as e:
        raise _refusal(e) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/roles/{name}")
async def get_role_detail(name: str, user: dict = require_admin):
    try:
        # The Access pages offer LakeSpace's object kinds and ALL/FUTURE
        # scopes only where the engine itself grants them.
        return {**await lakespace_role_admin.detail(_security(user), name),
                "authorization_provider": "LakeSpace"}
    except LakeSpaceException as e:
        raise _refusal(e) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.delete("/roles/{name}", status_code=204)
async def drop_role(name: str, user: dict = require_admin):
    try:
        await lakespace_role_admin.drop_role(_security(user), name)
    except (LakeSpaceException, PermissionError) as e:
        raise _refusal(e) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/roles/{name}/privileges")
async def get_role_privileges(name: str, user: dict = require_admin):
    try:
        privileges = await lakespace_role_admin.privileges(_security(user), name)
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


@router.delete("/roles/{name}/privileges")
async def revoke_privilege(
    name: str,
    body: RolePrivilegeChange,
    user: dict = require_admin,
):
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


@router.get("/roles/{name}/members")
async def get_role_members(name: str, user: dict = require_admin):
    try:
        members = await lakespace_role_admin.members(_security(user), name)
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
        await lakespace_role_admin.add_member(
            _security(user), name, member_type=body.member_type, member=body.member_name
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
        await lakespace_role_admin.remove_member(
            _security(user), name, member_type=body.member_type, member=body.member_name
        )
        return {"message": f"Member revoked from role '{name}'"}
    except (LakeSpaceException, PermissionError) as e:
        raise _refusal(e) from e
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
