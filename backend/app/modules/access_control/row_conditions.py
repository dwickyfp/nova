"""The row conditions the Access Control page writes: ``column IN (integers)``."""

import re

from app.common.identifiers import check_identifier

# Only the displayed column IN (integer, ...) form is accepted.
_INTEGERS = re.compile(
    r"\s*([A-Za-z_][A-Za-z0-9_$]*)\s+IN\s*\(\s*(-?\d+(?:\s*,\s*-?\d+)*)\s*\)"
    r"\s*(?:--[^\r\n]*)?\s*",
    re.IGNORECASE | re.ASCII,
)


def integer_condition(condition: str) -> tuple[str, list[int]]:
    """``column IN (integers)``: the column and its distinct values, in order."""
    match = _INTEGERS.fullmatch(condition)
    if not match or len(condition) > 2048:
        raise ValueError("Enter a column followed by IN and a list of integers")
    column = check_identifier(match[1], field="column")
    values = sorted({int(value) for value in match[2].split(",")})
    if any(abs(value) > 2**63 - 1 for value in values):
        raise ValueError("Filter values must fit in a signed integer")
    return column, values


def named_predicate(condition: str) -> tuple[str, str]:
    """The condition as a predicate over the quoted column."""
    column, values = integer_condition(condition)
    quoted = '"' + column.replace('"', '""') + '"'
    return column, f"{quoted} IN ({', '.join(str(value) for value in values)})"
