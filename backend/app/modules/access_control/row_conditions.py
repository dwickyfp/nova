"""Compose named role conditions with the role's per-person scope predicate."""

import re

from app.common.identifiers import check_identifier

# Only the displayed column IN (integer, ...) form is accepted.
_INTEGERS = re.compile(
    r"\s*([A-Za-z_][A-Za-z0-9_$]*)\s+IN\s*\(\s*(-?\d+(?:\s*,\s*-?\d+)*)\s*\)"
    r"\s*(?:--[^\r\n]*)?\s*",
    re.IGNORECASE | re.ASCII,
)
_ATTRIBUTE = re.compile(
    r"\$\{\{GET_USER_ATTR_Q\('nova_scope\.[\w$]+\.[\w$]+', '__nova_no_scope__'\)\}\}"
)


def is_managed_scope(expression: str, role: str) -> bool:
    ident = r"[A-Za-z_][A-Za-z0-9_$]*"
    key = rf"nova_scope\.{re.escape(role)}\.{ident}"
    attribute = rf"\$\{{\{{GET_USER_ATTR_Q\('{key}', '__nova_no_scope__'\)\}}\}}"
    clause = rf"FIND_IN_SET\({ident}, {attribute}\) > 0"
    return bool(re.fullmatch(rf"{clause}(?: AND {clause})*", expression))


def named_predicate(condition: str) -> tuple[str, str]:
    match = _INTEGERS.fullmatch(condition)
    if not match or len(condition) > 2048:
        raise ValueError("Enter a column followed by IN and a list of integers")
    column = check_identifier(match[1], field="column")
    values = [int(value) for value in match[2].split(",")]
    if any(abs(value) > 2**63 - 1 for value in values):
        raise ValueError("Filter values must fit in a signed integer")
    return column, f"`{column}` IN ({', '.join(str(value) for value in values)})"


def intersect_filters(scope: str | None, named: dict[str, str]) -> str:
    parts = []
    if scope:
        # Also denies a physical row whose value happens to equal the missing-attribute marker.
        for attribute in sorted(set(_ATTRIBUTE.findall(scope))):
            parts.append(f"{attribute} <> '__nova_no_scope__'")
        parts.append(scope)
    parts.extend(named[name] for name in sorted(named))
    return " AND ".join(f"({part})" for part in parts) or "1 = 0"
