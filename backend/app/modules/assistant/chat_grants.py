"""What "Allow for this chat" covers (phone frame P9, decided 6 December 2026).

An approval can be given once or for the rest of the conversation. A chat
grant is narrow on purpose:

* It covers read-only calls only. A call of any other class asks every time.
* It covers the sources the approved call read, as the role it ran as: the
  databases its SQL names, or the tool itself when the call carries no SQL.
  A later call that reads another database, or runs as another role, asks.
* It never goes above the admin's tool policy (0078): a tool set to ask every
  time keeps asking, whatever was granted in the chat.

The grant lives with the conversation's runtime consent policy, like the
"Always allow read-only" mode beside it. When the process restarts the grant
is gone and the next call asks again.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from app.sql_frontend.antlr_utils import walk_nodes
from app.sql_frontend.parser import parse_statement


def call_scopes(
    tool_name: str,
    arguments: Mapping[str, Any] | None,
    *,
    database: str | None,
    role: str | None,
) -> frozenset[str]:
    """The scope keys one call needs, or an empty set when it can't be scoped.

    An empty set is never covered and grants nothing, so a statement that does
    not parse, or names a table with no database while the chat has none, asks
    every time.
    """
    who = (role or "").strip().upper()
    if not who:
        return frozenset()
    sql = (arguments or {}).get("sql")
    if not isinstance(sql, str) or not sql.strip():
        return frozenset({f"tool:{tool_name}@{who}"})
    try:
        databases = _databases_read(sql, default=database)
    except Exception:  # noqa: BLE001 - an unreadable statement is simply not covered
        return frozenset()
    if not databases:
        return frozenset()
    return frozenset(f"source:{name}@{who}" for name in databases)


def _databases_read(sql: str, *, default: str | None) -> set[str]:
    from app.sql_frontend.streams import name_parts

    parsed = parse_statement(sql)
    found: set[str] = set()
    for node in walk_nodes(parsed.statement_context):
        if type(node).__name__ != "QualifiedNameContext":
            continue
        if type(getattr(node, "parentCtx", None)).__name__ != "TableAtomContext":
            continue
        parts = name_parts(node)
        if len(parts) >= 2:
            found.add(".".join(parts[:-1]).casefold())
        elif default:
            found.add(default.casefold())
        else:
            # A bare table name with no chat database: its source is unknown.
            raise ValueError("unscoped relation")
    return found


def source_names(scopes: frozenset[str]) -> list[str]:
    """The databases or tools a set of scope keys names, for the approval card."""
    return sorted({key.split(":", 1)[1].rsplit("@", 1)[0] for key in scopes})


__all__ = ["call_scopes", "source_names"]
