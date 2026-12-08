"""Settings schemas: the engine's parameters, browsed and set.

The engine is the source of truth for parameter names and values: LakeSpace
reads them with ``DESCRIBE SESSION`` and writes them with ``ALTER SESSION``
or ``ALTER ACCOUNT``. These schemas only shape the request and response and
bound the inputs LakeSpace renders into those statements.
"""

from __future__ import annotations

from enum import StrEnum

from pydantic import BaseModel, Field

#: Engine variable names are identifiers. ``SET`` takes the name, not a quoted
#: identifier, so the shape is enforced here and again in the service.
VARIABLE_NAME_PATTERN = r"^[A-Za-z_][A-Za-z0-9_.]*$"

#: A ``SET`` value is rendered bare (``SET SESSION x = 600``) or as a quoted
#: string. The service picks the quoting; this bounds the characters so a value
#: cannot start a second statement.
VALUE_PATTERN = r"^[A-Za-z0-9_.,+\-:/@% *]*$"


class VariableScope(StrEnum):
    """Where a variable is read from or written to."""

    SESSION = "session"
    GLOBAL = "global"


class VariableItem(BaseModel):
    name: str
    value: str
    default: str | None = None
    scope: VariableScope = VariableScope.SESSION


class VariableListResponse(BaseModel):
    variables: list[VariableItem]
    count: int
    total: int
    limit: int
    offset: int
    scope: VariableScope
    #: Why a scope lists nothing, when the engine cannot report it.
    note: str | None = None


class VariableSetRequest(BaseModel):
    """``ALTER SESSION|ACCOUNT SET <name> = <value>``.

    ``global`` is a Python keyword, so the field is named ``scope``. ``value``
    is a string; the service renders it as the literal the parameter takes.
    ``reset`` issues ``ALTER SESSION UNSET <name>`` and ignores ``value``.
    """

    scope: VariableScope = VariableScope.SESSION
    name: str = Field(..., min_length=1, max_length=256, pattern=VARIABLE_NAME_PATTERN)
    value: str | None = Field(None, max_length=4096, pattern=VALUE_PATTERN)
    reset: bool = False


class VariableSetResponse(BaseModel):
    success: bool
    name: str
    scope: VariableScope
    value: str | None = None
    message: str
