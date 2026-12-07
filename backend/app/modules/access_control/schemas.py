"""API contracts for LakeSpace Access Control."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, model_validator

#: How a named mask shows a column's values (governance.md section 4).
MaskType = Literal["MASK", "MASK_HASH", "MASK_NULL", "MASK_DATE_SHOW_YEAR"]


class RoleCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    description: str = Field("", max_length=1024)


class RoleMemberRequest(BaseModel):
    username: str = Field(min_length=1, max_length=128)
    host: str = Field("%", min_length=1, max_length=255)


class AccessPolicyRequest(BaseModel):
    role: str
    catalog: str = "default_catalog"
    database: str
    table: str
    accesses: list[str] = Field(min_length=1)


class ScopeBindingInput(BaseModel):
    dimension: str
    column: str
    values: list[str] = Field(min_length=1)


class DataScopeRequest(BaseModel):
    principal: str
    role: str
    catalog: str = "default_catalog"
    database: str
    table: str
    bindings: list[ScopeBindingInput] = Field(min_length=1)



class EffectiveAccessRequest(BaseModel):
    principal: str
    active_role: str
    resource: str


class PreviewRowsRequest(BaseModel):
    principal: str
    role: str
    database: str
    table: str
    include_count: bool = False
    condition: str | None = Field(default=None, max_length=2048)


class NamedRowConditionRequest(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    role: str = Field(min_length=1, max_length=128)
    catalog: str = "default_catalog"
    database: str
    table: str
    condition: str = Field(min_length=1, max_length=2048)


class NamedMaskRequest(BaseModel):
    name: str = Field(pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
    #: The LakeSpace database; ``default_catalog`` is the session's own.
    catalog: str = Field(default="default_catalog", pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
    database: str = Field(pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
    table: str = Field(pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
    column: str = Field(pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
    roles: list[str] = Field(min_length=1, max_length=128)
    except_roles: list[str] = Field(default_factory=list, max_length=128)
    mask_type: MaskType
    expected_revision: int | None = Field(default=None, ge=1)

    @model_validator(mode="after")
    def validate_rule(self) -> NamedMaskRequest:
        import re

        for role in [*self.roles, *self.except_roles]:
            if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", role):
                raise ValueError("Invalid role name")
        return self
