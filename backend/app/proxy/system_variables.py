"""MySQL system variables a client reads while it connects, on the gateway engine.

Drivers read server settings before the first statement: Connector/J sends
``SELECT @@session.auto_increment_increment AS auto_increment_increment,
@@character_set_client AS …`` and the mysql CLI reads ``@@version_comment``.
StarRocks answers these itself. The gateway engine has no MySQL system
variables, so on that engine the proxy answers a ``SELECT`` made only of
``@@`` variables from the values below, which describe how the proxy and the
engine behave. Setting one of them to the value it already has is accepted;
any other change reaches the engine, which refuses it.
"""

from __future__ import annotations

import re

from app.common.sql_guard import strip_sql_comments
from app.core.config import settings
from app.proxy.protocol import MAX_COMMAND_SIZE, SERVER_VERSION

_UTF8MB4 = "utf8mb4"
_COLLATION = "utf8mb4_general_ci"

#: ``None`` is SQL NULL: ``character_set_results`` NULL means results are not
#: converted, which is how the proxy sends them.
_FIXED: dict[str, str | int | None] = {
    "auto_increment_increment": 1,
    "auto_increment_offset": 1,
    "autocommit": 1,
    "character_set_client": _UTF8MB4,
    "character_set_connection": _UTF8MB4,
    "character_set_database": _UTF8MB4,
    "character_set_results": None,
    "character_set_server": _UTF8MB4,
    "collation_connection": _COLLATION,
    "collation_database": _COLLATION,
    "collation_server": _COLLATION,
    "init_connect": "",
    "license": "Apache-2.0",
    # Unquoted identifiers fold to lower case and quoted ones are exact
    # (ADR-002 Q1), so names compare as they are stored.
    "lower_case_table_names": 0,
    "max_allowed_packet": MAX_COMMAND_SIZE,
    "net_buffer_length": 16384,
    "net_write_timeout": 60,
    "performance_schema": 0,
    # Values that do not fit are refused, never truncated.
    "sql_mode": "STRICT_TRANS_TABLES",
    "system_time_zone": "UTC",
    "time_zone": "+00:00",
    # Each statement reads one snapshot of the tables it names.
    "transaction_isolation": "REPEATABLE-READ",
    "tx_isolation": "REPEATABLE-READ",
    "transaction_read_only": 0,
    "tx_read_only": 0,
    "version": SERVER_VERSION,
    "version_comment": "MySQL protocol proxy",
}


def _value(name: str) -> str | int | None:
    if name in ("interactive_timeout", "wait_timeout"):
        return int(settings.PROXY_READ_TIMEOUT)
    return _FIXED[name]


def known(name: str) -> bool:
    return name in _FIXED or name in ("interactive_timeout", "wait_timeout")


class UnknownVariable(ValueError):
    """A ``SELECT`` of only ``@@`` variables named one the proxy does not hold."""

    def __init__(self, name: str) -> None:
        super().__init__(f"Unknown system variable '{name}'")


_SELECT = re.compile(r"SELECT\s+(?P<items>.+?)(?:\s+LIMIT\s+\d+)?", re.IGNORECASE | re.DOTALL)
_ITEM = re.compile(
    r"(?P<ref>@@(?:(?:SESSION|LOCAL|GLOBAL)\.)?(?P<name>[A-Za-z_][A-Za-z0-9_]*))"
    r"(?:\s+(?:AS\s+)?(?P<alias>[A-Za-z_][A-Za-z0-9_]*|`[^`]+`))?",
    re.IGNORECASE,
)
_SET = re.compile(
    r"SET\s+(?:SESSION\s+|LOCAL\s+|@@SESSION\.|@@LOCAL\.|@@)?"
    r"(?P<name>[A-Za-z_][A-Za-z0-9_]*)\s*(?::=|=)\s*(?P<value>.+?)",
    re.IGNORECASE | re.DOTALL,
)


def select(statement: str) -> tuple[list[str], list[str | int | None]] | None:
    """Column names and the one row for a ``SELECT`` of ``@@`` variables only.

    ``None`` when the statement is anything else; ``UnknownVariable`` when it
    names a variable the proxy does not hold.
    """
    text = strip_sql_comments(statement).strip().rstrip(";").strip()
    match = _SELECT.fullmatch(text)
    if match is None:
        return None
    items = [item.strip() for item in match.group("items").split(",")]
    parsed = [_ITEM.fullmatch(item) for item in items]
    if not items or any(item is None for item in parsed):
        return None
    names: list[str] = []
    row: list[str | int | None] = []
    for item in parsed:
        assert item is not None
        name = item.group("name").lower()
        if not known(name):
            raise UnknownVariable(item.group("name"))
        alias = item.group("alias")
        names.append(alias.strip("`") if alias else item.group("ref"))
        row.append(_value(name))
    return names, row


def unchanged_setting(statement: str) -> bool:
    """Whether ``statement`` sets a variable above to the value it already has."""
    match = _SET.fullmatch(strip_sql_comments(statement).strip().rstrip(";").strip())
    if match is None:
        return False
    name = match.group("name").lower()
    if not known(name):
        return False
    wanted = match.group("value").strip().strip("'\"").lower()
    current = _value(name)
    if current is None:
        return wanted == "null"
    if isinstance(current, int) and current in (0, 1):
        return wanted in ({"1", "on", "true"} if current else {"0", "off", "false"})
    return wanted == str(current).lower()


__all__ = ["UnknownVariable", "select", "unchanged_setting"]
