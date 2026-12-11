"""User management API schemas for StarRocks-backed administration."""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, SecretStr, model_validator

DefaultRoleMode = Literal["explicit", "all", "none"]
PrivilegeScope = Literal[
    "SYSTEM",
    "CATALOG",
    "DATABASE",
    "TABLE",
    "VIEW",
    "MATERIALIZED VIEW",
    # LakeSpace only: kinds of one engine object, and ALL or FUTURE objects
    # of a kind in a database (catalog) or schema (database).
    "STREAM",
    "DYNAMIC TABLE",
    "STAGE",
    "TASK",
    "PIPE",
    # A model of the ML registry, by its database, schema and name or its ID
    # (decision B: the ML API checks USAGE from the policy store).
    "MODEL",
    "ALL TABLE",
    "ALL VIEW",
    "ALL STREAM",
    "ALL TASK",
    "ALL STAGE",
    "ALL PIPE",
    "ALL MODEL",
    "FUTURE TABLE",
    "FUTURE VIEW",
    "FUTURE STREAM",
    "FUTURE TASK",
    "FUTURE STAGE",
    "FUTURE PIPE",
    "FUTURE MODEL",
]
PrivilegeSelectorMode = Literal["specific", "all_databases", "all_in_database"]
RoleMemberType = Literal["user", "role"]


class UserCreate(BaseModel):
    """Request body for creating a StarRocks user."""

    username: str
    display_name: str = Field(default="", max_length=200)
    require_password_change: bool = False
    news_enabled: bool = False
    password: str
    host: str = "%"
    granted_roles: list[str] = Field(default_factory=list)
    default_role_mode: DefaultRoleMode = "none"
    default_roles: list[str] = Field(default_factory=list)
    max_user_connections: int | None = None
    catalog: str | None = None
    database: str | None = None
    session_properties: dict[str, str] = Field(default_factory=dict)

    @model_validator(mode="after")
    def validate_default_roles(self) -> "UserCreate":
        validate_explicit_default(self.default_role_mode, self.default_roles)
        if self.default_role_mode == "explicit" and not self.default_roles:
            raise ValueError("default_roles is required when default_role_mode is explicit")
        if self.default_role_mode != "explicit" and self.default_roles:
            raise ValueError(
                "default_roles can only be provided when default_role_mode is explicit"
            )
        return self


class UserUpdate(BaseModel):
    """Request body for updating an existing StarRocks user."""

    password: str | None = None
    granted_roles_add: list[str] = Field(default_factory=list)
    granted_roles_remove: list[str] = Field(default_factory=list)
    default_role_mode: DefaultRoleMode | None = None
    default_roles: list[str] = Field(default_factory=list)
    max_user_connections: int | None = None
    catalog: str | None = None
    database: str | None = None
    session_properties: dict[str, str] = Field(default_factory=dict)
    clear_properties: list[str] = Field(default_factory=list)
    #: Administrator switch for the Studio News surface; ``None`` leaves it as is.
    news_enabled: bool | None = None

    @model_validator(mode="after")
    def validate_payload(self) -> "UserUpdate":
        if self.default_role_mode is not None or self.default_roles:
            validate_explicit_default(self.default_role_mode, self.default_roles)
        if self.default_role_mode == "explicit" and not self.default_roles:
            raise ValueError("default_roles is required when default_role_mode is explicit")
        if self.default_role_mode not in (None, "explicit") and self.default_roles:
            raise ValueError(
                "default_roles can only be provided when default_role_mode is explicit"
            )
        return self


def validate_explicit_default(mode: str | None, roles: list[str]) -> None:
    if (
        mode != "explicit" or len(roles) != 1
        or any(not role.strip() or role.upper() in {"ALL", "NONE", "DEFAULT"} for role in roles)
    ):
        raise ValueError("Exactly one explicit default role is required")


class UserResponse(BaseModel):
    """Normalized StarRocks user identity response."""

    username: str
    host: str
    identity: str
    is_protected: bool
    display_name: str | None = None
    is_service: bool = False
    locked: bool | None = None
    lock_revision: int | None = None
    roles: list[str] = Field(default_factory=list)
    default_roles: list[str] = Field(default_factory=list)
    default_role_mode: DefaultRoleMode = "none"
    auth_plugin: str | None = None
    auth_mode: str = "native_password"
    plugin_user: str | None = None
    password_enabled: bool = False
    last_login: str | None = None
    properties: dict[str, str] = Field(default_factory=dict)


class UserListResponse(BaseModel):
    """Response model for listing users."""

    users: list[UserResponse]
    count: int


class UserRoleAssign(BaseModel):
    """Request body for assigning a role to a user."""

    role: str
    host: str = "%"


class UserPasswordReset(BaseModel):
    password: SecretStr
    require_password_change: bool = True


class UserResetPasswordResponse(BaseModel):
    """Response payload for an admin-triggered password reset."""

    username: str
    host: str
    password: str | None = None
    message: str


class UserAuthenticationResponse(BaseModel):
    """Normalized authentication details for a user identity."""

    username: str
    host: str
    identity: str
    password_enabled: bool
    auth_plugin: str | None = None
    auth_mode: str = "native_password"


class UserDefaultRolesResponse(BaseModel):
    """Default-role state for a user identity."""

    username: str
    host: str
    identity: str
    mode: DefaultRoleMode
    roles: list[str] = Field(default_factory=list)


class UserGrantRow(BaseModel):
    """Normalized grant row for user detail screens."""

    name: str
    granted_at: str | None = None
    granted_to: str
    granted_on: str
    granted_by: str = "SYSTEM"
    grant_type: str


class MembershipGrant(BaseModel):
    granted_at: datetime
    granted_by: str


class AccountActivity(BaseModel):
    label: str
    event_time: datetime


class UserDetailResponse(BaseModel):
    """Aggregate user detail payload for the admin detail page."""

    username: str
    host: str
    identity: str
    is_protected: bool
    display_name: str | None = None
    is_service: bool = False
    locked: bool | None = None
    lock_revision: int | None = None
    created_at: datetime | None = None
    recent_activity: list[AccountActivity] = Field(default_factory=list)
    membership_grants: dict[str, MembershipGrant] = Field(default_factory=dict)
    roles: list[str] = Field(default_factory=list)
    default_roles: list[str] = Field(default_factory=list)
    default_role_mode: DefaultRoleMode = "none"
    auth_plugin: str | None = None
    auth_mode: str = "native_password"
    password_enabled: bool = False
    last_login: str | None = None
    properties: dict[str, str] = Field(default_factory=dict)
    grants: list[UserGrantRow] = Field(default_factory=list)
    news_enabled: bool = False


class RoleCreate(BaseModel):
    """Request body for creating a role."""

    role_name: str
    description: str = Field(default="", max_length=1024)
    copy_from: str | None = Field(default=None, min_length=1, max_length=128)


class RoleMemberChange(BaseModel):
    """Request body for granting/revoking role membership."""

    member_type: RoleMemberType
    member_name: str
    host: str = "%"


class RolePrivilegeChange(BaseModel):
    """Structured privilege grant/revoke payload."""

    privilege: str
    scope: PrivilegeScope
    selector_mode: PrivilegeSelectorMode = "specific"
    catalog: str | None = None
    database: str | None = None
    object_name: str | None = None
    with_grant_option: bool = False

    @model_validator(mode="after")
    def validate_selector(self) -> "RolePrivilegeChange":
        scope = self.scope
        mode = self.selector_mode

        if scope in {"SYSTEM", "CATALOG"} and mode != "specific":
            raise ValueError(f"{scope} privileges only support selector_mode='specific'")

        if scope == "SYSTEM":
            if self.catalog or self.database or self.object_name:
                raise ValueError("SYSTEM privileges cannot target catalog/database/object")
            return self

        if scope == "CATALOG":
            if not self.catalog:
                raise ValueError("catalog is required for CATALOG scope")
            if self.database or self.object_name:
                raise ValueError("CATALOG scope cannot target database/object")
            return self

        if scope == "MODEL":
            if mode != "specific":
                raise ValueError("MODEL privileges only support selector_mode='specific'")
            if not self.object_name:
                raise ValueError("object_name, the model's name or ID, is required for MODEL")
            return self

        if scope.startswith(("ALL ", "FUTURE ")):
            if mode != "specific":
                raise ValueError(f"{scope} privileges only support selector_mode='specific'")
            if not self.catalog:
                raise ValueError(f"catalog is required for {scope} scope")
            if self.object_name:
                raise ValueError(f"{scope} scope cannot include object_name")
            return self

        if scope == "DATABASE":
            if mode == "specific" and not self.database:
                raise ValueError("database is required for DATABASE scope")
            if mode == "all_databases" and (self.database or self.object_name):
                raise ValueError("DATABASE all_databases cannot include database/object_name")
            if self.object_name:
                raise ValueError("DATABASE scope cannot include object_name")
            return self

        if mode == "specific":
            if not self.database or not self.object_name:
                raise ValueError(f"{scope} specific privileges require database and object_name")
        elif mode == "all_in_database":
            if not self.database:
                raise ValueError(f"{scope} all_in_database privileges require database")
            if self.object_name:
                raise ValueError("all_in_database cannot include object_name")
        elif mode == "all_databases" and (self.database or self.object_name):
            raise ValueError("all_databases cannot include database/object_name")

        return self


class UserLockChange(BaseModel):
    locked: bool
    expected_revision: int = Field(ge=1)
