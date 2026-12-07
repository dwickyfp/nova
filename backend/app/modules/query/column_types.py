"""Readable SQL type names for a result's columns, as the worksheet shows them.

The engine path describes a column as ``"(type_code, length, scale)"`` from the
MySQL protocol; LakeSpace's own engine already names the SQL type. Both become a
name such as ``BIGINT`` or ``DECIMAL(18,2)``.
"""

from __future__ import annotations

from ast import literal_eval

_NAMES = {
    1: "TINYINT", 2: "SMALLINT", 3: "INT", 4: "FLOAT", 5: "DOUBLE", 6: "NULL",
    7: "DATETIME", 8: "BIGINT", 9: "INT", 10: "DATE", 11: "TIME", 12: "DATETIME",
    13: "SMALLINT", 15: "VARCHAR", 16: "BOOLEAN", 245: "JSON", 247: "VARCHAR",
    248: "VARCHAR", 249: "VARBINARY", 250: "VARBINARY", 251: "VARBINARY",
    252: "VARBINARY", 253: "VARCHAR", 254: "CHAR",
}
_DECIMAL = {0, 246}


def display_type(raw: str | None) -> str:
    """The SQL type name of one described column; empty when it is unknown."""
    if not raw:
        return ""
    if not raw.startswith("("):
        return raw
    try:
        type_code, length, scale = literal_eval(raw)
    except (ValueError, TypeError, SyntaxError):
        return ""
    if not isinstance(type_code, int):
        return ""
    if type_code in _DECIMAL:
        if isinstance(length, int) and isinstance(scale, int) and length > 0:
            return f"DECIMAL({length},{scale})"
        return "DECIMAL"
    return _NAMES.get(type_code, "")


def display_types(raw: tuple[str, ...] | list[str]) -> list[str]:
    return [display_type(item) for item in raw]
