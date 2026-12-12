"""API contracts for LakeSpace Access Control."""

from __future__ import annotations

from typing import Literal, TypedDict

from pydantic import BaseModel, ConfigDict, Field, model_validator

#: How a named mask shows a column's values (governance.md section 4).
MaskType = Literal["MASK", "MASK_HASH", "MASK_NULL", "MASK_DATE_SHOW_YEAR"]
#: ``catalog`` when a request names no LakeSpace database (the session's own).
_SESSION_DATABASE = "default_catalog"


class TableTarget(TypedDict):
    """``catalog`` (the LakeSpace database), ``database`` (the schema), ``table``."""

    catalog: str
    database: str
    table: str


class _TableTarget(BaseModel):
    """A table the Access pages name.

    Three levels: ``database`` (the LakeSpace database), ``schema`` and
    ``table``. Earlier callers name the LakeSpace database as ``catalog`` and
    the schema as ``database``, or leave ``catalog`` out for the session's
    database; both keep working. After validation ``catalog`` is always the
    LakeSpace database and ``database`` the schema, which the service reads.
    """

    model_config = ConfigDict(populate_by_name=True)

    catalog: str = _SESSION_DATABASE
    database: str
    schema_name: str | None = Field(default=None, alias="schema", min_length=1, max_length=128)
    table: str

    @model_validator(mode="after")
    def _three_levels(self):
        if self.schema_name is not None:
            if self.catalog != _SESSION_DATABASE:
                raise ValueError("Name the database and schema, or the catalog, not both")
            self.catalog, self.database = self.database, self.schema_name
            self.schema_name = None
        return self

    def target(self) -> TableTarget:
        """``catalog`` (LakeSpace database), ``database`` (schema) and ``table``."""
        return TableTarget(catalog=self.catalog, database=self.database, table=self.table)


class RoleCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    description: str = Field("", max_length=1024)


class RoleMemberRequest(BaseModel):
    username: str = Field(min_length=1, max_length=128)
    host: str = Field("%", min_length=1, max_length=255)


class AccessPolicyRequest(_TableTarget):
    role: str
    accesses: list[str] = Field(min_length=1)


class ScopeBindingInput(BaseModel):
    dimension: str
    column: str
    values: list[str] = Field(min_length=1)


class DataScopeRequest(_TableTarget):
    principal: str
    role: str
    bindings: list[ScopeBindingInput] = Field(min_length=1)



class EffectiveAccessRequest(BaseModel):
    principal: str
    active_role: str
    resource: str


class PreviewRowsRequest(BaseModel):
    """``database.schema.table`` with ``schema``; without it, ``database.table``
    as earlier callers send it."""

    model_config = ConfigDict(populate_by_name=True)

    principal: str
    role: str
    database: str
    schema_name: str | None = Field(default=None, alias="schema", min_length=1, max_length=128)
    table: str
    include_count: bool = False
    condition: str | None = Field(default=None, max_length=2048)


class NamedRowConditionRequest(_TableTarget):
    name: str = Field(min_length=1, max_length=128)
    role: str = Field(min_length=1, max_length=128)
    condition: str = Field(min_length=1, max_length=2048)


class NamedMaskRequest(_TableTarget):
    name: str = Field(pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
    #: The LakeSpace database; ``default_catalog`` is the session's own.
    catalog: str = Field(default=_SESSION_DATABASE, pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
    database: str = Field(pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
    schema_name: str | None = Field(
        default=None, alias="schema", pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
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
