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


async def scopes_as_caller(
    tool_name: str,
    arguments: Mapping[str, Any] | None,
    *,
    database: str | None,
    role: str | None,
    user: Mapping[str, Any] | None,
) -> frozenset[str]:
    """The scope keys of one call, read by the engine that runs it (W5 R11).

    The databases come from the gateway's analysis on the caller's own session
    under ``role`` and ``database``; nothing is parsed in the app, and a
    statement the engine cannot analyse is never covered.
    """
    from app.sql_frontend.engine import current_engine

    engine = current_engine()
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


def source_names(scopes: frozenset[str]) -> list[str]:
    """The databases or tools a set of scope keys names, for the approval card."""
    return sorted({key.split(":", 1)[1].rsplit("@", 1)[0] for key in scopes})


__all__ = ["scopes_as_caller", "source_names"]
