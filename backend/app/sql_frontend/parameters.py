"""Typed query inputs stay private until the authenticated driver's execute call."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal
from typing import Literal, TypeAlias

from app.core.timezones import resolve_timezone
from app.sql_frontend.errors import SemanticError

ParameterType: TypeAlias = Literal["string", "boolean", "integer", "decimal", "date", "timestamp"]
ScalarValue: TypeAlias = str | bool | int | Decimal | date | datetime | None
ParameterValue: TypeAlias = ScalarValue | tuple[ScalarValue, ...]
_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,63}\Z")
_TYPES = {"string", "boolean", "integer", "decimal", "date", "timestamp"}


@dataclass(frozen=True, slots=True)
class ParameterSpec:
    name: str
    type: ParameterType
    nullable: bool = False
    multiple: bool = False
    precision: int | None = None
    scale: int | None = None

    def __post_init__(self) -> None:
        if type(self.name) is not str or not _NAME.fullmatch(self.name) or self.type not in _TYPES:
            raise SemanticError("Invalid parameter declaration")
        if type(self.nullable) is not bool or type(self.multiple) is not bool:
            raise SemanticError("Invalid parameter declaration")
        if self.type == "decimal":
            if (
                type(self.precision) is not int or type(self.scale) is not int
                or not 1 <= self.precision <= 38 or not 0 <= self.scale <= self.precision
            ):
                raise SemanticError("Decimal parameters require explicit precision and scale")
        elif self.precision is not None or self.scale is not None:
            raise SemanticError("Only decimal parameters declare precision and scale")


def parameter_sql_type(spec: ParameterSpec) -> str:
    if spec.type == "decimal":
        return f"DECIMAL({spec.precision},{spec.scale})"
    return {
        "string": "VARCHAR(65536)", "boolean": "BOOLEAN", "integer": "BIGINT",
        "date": "DATE", "timestamp": "DATETIME",
    }[spec.type]


def _validate_scalar(spec: ParameterSpec, value: ScalarValue) -> int:
    if value is None:
        if spec.nullable:
            return 0
        raise SemanticError("A non-null parameter value is required")
    valid = False
    if spec.type == "string":
        valid = type(value) is str and len(value) <= 65536
    elif spec.type == "boolean":
        valid = type(value) is bool
    elif spec.type == "integer":
        valid = type(value) is int and -(2**63) <= value < 2**63
    elif spec.type == "decimal" and type(value) is Decimal and value.is_finite():
        _, digits, exponent = value.as_tuple()
        if isinstance(exponent, int):
            while digits and digits[-1] == 0 and exponent < 0:
                digits, exponent = digits[:-1], exponent + 1
            integer_digits = max(len(digits) + exponent, 0) if value else 0
            valid = (
                spec.precision is not None and spec.scale is not None
                and integer_digits <= spec.precision - spec.scale
                and (not value or max(-exponent, 0) <= spec.scale)
            )
    elif spec.type == "date":
        valid = type(value) is date
    elif spec.type == "timestamp":
        valid = (
            type(value) is datetime and value.tzinfo is not None and value.utcoffset() is not None
        )
    if not valid:
        raise SemanticError("Parameter value does not match its declared type or bounds")
    try:
        size = len(str(value).encode("utf-8"))
    except UnicodeEncodeError:
        raise SemanticError("Parameter text must be valid UTF-8") from None
    if spec.type == "string" and size > 65536:
        raise SemanticError("Parameter text exceeds its UTF-8 byte limit")
    return size


@dataclass(frozen=True, slots=True)
class BoundParameters:
    specs: tuple[ParameterSpec, ...]
    values: tuple[tuple[str, ParameterValue], ...] = field(repr=False)

    def __post_init__(self) -> None:
        if type(self.specs) is not tuple or type(self.values) is not tuple:
            raise SemanticError("Parameter bindings must be immutable")
        if not 1 <= len(self.specs) <= 32 or len(self.values) != len(self.specs):
            raise SemanticError("Query requires between one and 32 declared parameters")
        if any(type(spec) is not ParameterSpec for spec in self.specs):
            raise SemanticError("Invalid parameter declaration")
        if any(type(pair) is not tuple or len(pair) != 2 for pair in self.values):
            raise SemanticError("Invalid parameter bindings")
        names = [spec.name for spec in self.specs]
        if len(set(names)) != len(names) or {name for name, _ in self.values} != set(names):
            raise SemanticError("Parameter declarations and values must match exactly")
        if len({name for name, _ in self.values}) != len(self.values):
            raise SemanticError("Duplicate parameter value")
        values = dict(self.values)
        size = 0
        for spec in self.specs:
            value = values[spec.name]
            if spec.multiple:
                if type(value) is not tuple or not 1 <= len(value) <= 500:
                    raise SemanticError("List parameters require between one and 500 values")
                size += sum(_validate_scalar(spec, item) for item in value)
            else:
                if isinstance(value, tuple):
                    raise SemanticError("Scalar parameters cannot accept lists")
                size += _validate_scalar(spec, value)
            if size > 1_048_576:
                raise SemanticError("Parameter payload exceeds the byte limit")


def _session_datetime(value: datetime, zone: str) -> datetime:
    try:
        return value.astimezone(resolve_timezone(zone)).replace(tzinfo=None)
    except (ValueError, OverflowError):
        raise SemanticError("Timestamp cannot be represented in the query timezone") from None
