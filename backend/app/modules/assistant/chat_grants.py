"""What "Allow for this chat" covers (phone frame P9, decided 6 December 2026).

An approval can be given once or for the rest of the conversation. A chat
grant is narrow on purpose:

* It covers read-only calls only. A call of any other class asks every time.
* It covers the sources the approved call read, as the role it ran as: the
  databases its SQL names, or the tool itself when the call carries no SQL.
  A later call that reads another database, or runs as another role, asks.
* It never goes above the admin's tool policy (0091): a tool set to ask every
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


async def scopes_as_caller(
    tool_name: str,
    arguments: Mapping[str, Any] | None,
    *,
    database: str | None,
    role: str | None,
    user: Mapping[str, Any] | None,
) -> frozenset[str]:
    """The scope keys of one call, read by the engine that runs it (W5 R11).

    Where the engine analyses statements, the databases come from the
    gateway's analysis on the caller's own session under ``role`` and
    ``database``; nothing is parsed in the app, and a statement the engine
    cannot analyse is never covered. Elsewhere the app's grammar reads them
    (:func:`call_scopes`).
    """
    from app.sql_frontend.engine import current_engine

    engine = current_engine()
    if not engine.analyzes_statements:
        return call_scopes(tool_name, arguments, database=database, role=role)
    who = (role or "").strip().upper()
    if not who:
        return frozenset()
    sql = (arguments or {}).get("sql")
    if not isinstance(sql, str) or not sql.strip():
        return frozenset({f"tool:{tool_name}@{who}"})
    from app.modules.assistant.tools.policy import analyze_as_caller

    analysis = await analyze_as_caller(
        sql, user={**(user or {}), "active_role": role}, database=database, engine=engine
    )
    if analysis is None or analysis.error is not None or not analysis.statements:
        return frozenset()
    found: set[str] = set()
    for statement in analysis.statements:
        if statement.error is not None:
            return frozenset()
        for read in statement.objects_with("read"):
            if len(read.name) < 2:
                # An account-level object has no database to scope by.
                return frozenset()
            found.add(read.name[0].casefold())
    if not found:
        return frozenset()
    return frozenset(f"source:{name}@{who}" for name in found)


def call_scopes(
    tool_name: str,
    arguments: Mapping[str, Any] | None,
    *,
    database: str | None,
    role: str | None,
) -> frozenset[str]:
    """The scope keys one call needs, or an empty set when it can't be scoped.

    The app's grammar reads the SQL, so this is the StarRocks path only; on
    an engine that analyses statements use :func:`scopes_as_caller`.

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


__all__ = ["call_scopes", "scopes_as_caller", "source_names"]
