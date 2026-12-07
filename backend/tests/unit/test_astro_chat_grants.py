"""'Allow for this chat' (phone frame P9).

A grant covers read-only calls that read the same sources as the same role.
Writes always ask, another database or role asks, and an admin's "ask every
time" policy is never loosened by it.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.modules.assistant.chat_grants import call_scopes, source_names
from app.modules.assistant.consent import ConsentBroker
from app.modules.assistant.state import ConsentPolicy
from app.modules.assistant.tool_gate import needs_tool_consent

FINANCE = "SELECT cost_center, SUM(amount) FROM finance_db.gl_entries GROUP BY 1"


def _scopes(sql: str | None, *, role: str = "ANALYST", database: str | None = "sales_db"):
    arguments = {"sql": sql} if sql is not None else {}
    return call_scopes("query_execute", arguments, database=database, role=role)


def _thread(**consent) -> SimpleNamespace:
    return SimpleNamespace(consent=ConsentPolicy(read_only_mode="ask", **consent))


TOOL = SimpleNamespace(name="query_execute", requires_consent=True)


def test_a_query_is_scoped_by_the_databases_it_reads_and_the_role() -> None:
    assert _scopes(FINANCE) == {"source:finance_db@ANALYST"}
    joined = "SELECT * FROM orders o JOIN default_catalog.finance_db.gl g ON g.id = o.id"
    assert _scopes(joined) == {
        "source:sales_db@ANALYST", "source:default_catalog.finance_db@ANALYST",
    }
    assert source_names(_scopes(FINANCE)) == ["finance_db"]
    # A call with no SQL is scoped by its tool.
    assert _scopes(None) == {"tool:query_execute@ANALYST"}


@pytest.mark.parametrize("sql, database, role", [
    ("SELEC broken", "sales_db", "ANALYST"),
    ("SELECT * FROM orders", None, "ANALYST"),
    (FINANCE, "sales_db", ""),
])
def test_a_call_that_cannot_be_scoped_is_never_covered(sql, database, role) -> None:
    scopes = _scopes(sql, database=database, role=role)
    assert scopes == frozenset()
    thread = _thread(chat_grants={"source:finance_db@ANALYST"})
    assert needs_tool_consent(TOOL, "read_only", thread, scopes=scopes)


def test_a_grant_covers_the_same_sources_as_the_same_role_only(monkeypatch) -> None:
    monkeypatch.setattr("app.modules.assistant.tool_gate.requires_consent", lambda tool: True)
    thread = _thread(chat_grants=set(_scopes(FINANCE)))
    assert not needs_tool_consent(TOOL, "read_only", thread, scopes=_scopes(FINANCE))
    # Another database, or another role, asks.
    other = "SELECT * FROM finance_db.gl_entries g JOIN hr_db.staff s ON s.id = g.owner"
    assert needs_tool_consent(TOOL, "read_only", thread, scopes=_scopes(other))
    assert needs_tool_consent(TOOL, "read_only", thread, scopes=_scopes(FINANCE, role="FINANCE"))
    # Writes always ask.
    assert needs_tool_consent(TOOL, "write", thread, scopes=_scopes(FINANCE))


def test_a_grant_stays_under_the_admin_ceiling(monkeypatch) -> None:
    monkeypatch.setattr("app.modules.assistant.tool_gate.requires_consent", lambda tool: True)
    thread = _thread(chat_grants=set(_scopes(FINANCE)))
    every_time = SimpleNamespace(ask_mode="every_time")
    once = SimpleNamespace(ask_mode="once_per_chat")
    assert needs_tool_consent(TOOL, "read_only", thread, policy=every_time, scopes=_scopes(FINANCE))
    assert not needs_tool_consent(TOOL, "read_only", thread, policy=once, scopes=_scopes(FINANCE))
    assert needs_tool_consent(TOOL, "write", thread, policy=once, scopes=_scopes(FINANCE))


@pytest.mark.asyncio
async def test_the_broker_keeps_what_a_chat_grant_would_cover() -> None:
    broker = ConsentBroker()
    user = {
        "username": "alice", "session_id": "session-alice",
        "active_role": "analyst", "roles": ["analyst"],
        "assigned_roles": ["analyst"], "security_context_version": 1,
    }
    scopes = _scopes(FINANCE)
    broker.open("c1", thread_id="t1", user=user, chat_scopes=scopes)
    assert broker.chat_scopes_of("c1") == scopes
    assert broker.chat_scopes_of("missing") == frozenset()
