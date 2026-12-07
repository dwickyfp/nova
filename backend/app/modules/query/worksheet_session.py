"""Worksheet session: one held connection per run and settings kept per worksheet.

A worksheet normally runs each statement on a connection of its own. A run that
contains a session statement (``SET``, ``SET @var``, ``BEGIN``/``COMMIT``/
``ROLLBACK``), or a run of a worksheet that has remembered settings, runs the
whole script on one connection opened as the caller instead. Every statement
still goes through ``QueryService.execute``: the guard, frontend, Ranger role
activation, security-context check and audit are the ones of the normal path.

Settings and user variables a run leaves behind are remembered for the next run
of the same worksheet: keyed by the sign-in session and the worksheet file,
stored in Redis encrypted with the session key, and applied to the held
connection before the next run's first statement. They are cleared by
``SET <name> = DEFAULT`` (a setting) or ``SET @name = NULL`` (a variable), by a
role switch (the security-context version changes) and by signing out, and they
never reach another worksheet, user, role or the MySQL proxy.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import json
import logging
import re
from dataclasses import dataclass, field
from typing import Any

from app.core.security import decrypt_password, encrypt_password
from app.sql_frontend.session import SessionStatement

logger = logging.getLogger(__name__)
MAX_STATE_BYTES = 262_144

OPEN_TRANSACTION_ROLLED_BACK = (
    "The run ended with a transaction still open, so LakeSpace rolled it back and kept none "
    "of its changes. End the transaction with COMMIT in the same run to keep them."
)
FAILED_TRANSACTION_ROLLED_BACK = (
    "A statement failed inside a transaction, so LakeSpace rolled the transaction back and "
    "kept none of its changes."
)
ROLLBACK_UNKNOWN = (
    "The run ended with a transaction still open and LakeSpace could not confirm the rollback. "
    "The connection was closed, which ends the transaction on the engine."
)
STATE_CLEARED_FOR_ROLE = (
    "Session settings and variables from before your role change were cleared."
)

_HELD: contextvars.ContextVar[Any] = contextvars.ContextVar(
    "nova_worksheet_connection", default=None
)


def is_worksheet_connection(connection: Any) -> bool:
    """True for the connection a worksheet run holds (results are JSON, not wire)."""
    return connection is not None and _HELD.get() is connection


@dataclass
class WorksheetState:
    """Session state one worksheet keeps between runs."""

    principal: str
    active_role: str
    security_context_version: int
    #: Session system variables: name -> ``name = value`` as written.
    settings: dict[str, str] = field(default_factory=dict)
    #: User variables: name -> SQL literal of the value read back from the engine.
    variables: dict[str, str] = field(default_factory=dict)

    def empty(self) -> bool:
        return not self.settings and not self.variables

    def matches(self, principal: str, role: str | None, version: int) -> bool:
        return (
            self.principal == principal
            and self.active_role == role
            and self.security_context_version == version
        )


def _encode(state: WorksheetState) -> str:
    return encrypt_password(
        json.dumps(
            {
                "principal": state.principal,
                "active_role": state.active_role,
                "security_context_version": state.security_context_version,
                "settings": list(state.settings.items()),
                "variables": list(state.variables.items()),
            },
            separators=(",", ":"),
        )
    )


def _decode(value: str) -> WorksheetState:
    data = json.loads(decrypt_password(value))
    return WorksheetState(
        principal=str(data["principal"]),
        active_role=str(data["active_role"]),
        security_context_version=int(data["security_context_version"]),
        settings={str(name): str(text) for name, text in data.get("settings", [])},
        variables={str(name): str(text) for name, text in data.get("variables", [])},
    )


def _store() -> Any:
    from app.core.redis import session_store

    return session_store


async def load_state(
    *,
    session_id: str | None,
    file_id: str | None,
    principal: str,
    role: str | None,
    security_context_version: int,
) -> tuple[WorksheetState | None, list[str]]:
    """The state this worksheet remembers for this caller, and notices for the run.

    State from another role or security-context version is deleted, never applied.
    A store outage means the run starts without remembered state.
    """
    if not session_id or not file_id:
        return None, []
    try:
        raw = await _store().get_worksheet_state(session_id, file_id)
    except Exception:
        logger.warning("Worksheet session state is unavailable", exc_info=True)
        return None, []
    if not raw:
        return None, []
    try:
        state = _decode(raw)
    except Exception:
        state = None
    if state is None or not state.matches(principal, role, security_context_version):
        with contextlib.suppress(Exception):
            await _store().clear_worksheet_state(session_id, file_id)
        notices = [STATE_CLEARED_FOR_ROLE] if state is not None and not state.empty() else []
        return None, notices
    return state, []


async def discard_state(*, session_id: str | None, file_id: str | None) -> list[str]:
    """Clear what this worksheet remembers, with a notice for each setting and variable.

    A LakeSpace script holds its own session for one run and never applies
    remembered state, so state left from a StarRocks run is cleared instead
    of lingering. A store outage leaves it in place, without a notice.
    """
    if not session_id or not file_id:
        return []
    try:
        raw = await _store().get_worksheet_state(session_id, file_id)
        if not raw:
            return []
        await _store().clear_worksheet_state(session_id, file_id)
    except Exception:
        logger.warning("Worksheet session state is unavailable", exc_info=True)
        return []
    try:
        state = _decode(raw)
    except Exception:
        state = None
    if state is None:
        return []
    return [
        *(f"The remembered setting {name} is not kept on LakeSpace and was cleared."
          for name in state.settings),
        *(f"The remembered variable @{name} is not kept on LakeSpace and was cleared."
          for name in state.variables),
    ]


async def save_state(
    state: WorksheetState, *, session_id: str | None, file_id: str | None
) -> list[str]:
    """Remember ``state`` for the next run of this worksheet; notices on failure."""
    if not session_id or not file_id:
        return []
    try:
        if state.empty():
            await _store().clear_worksheet_state(session_id, file_id)
            return []
        encoded = _encode(state)
        if len(encoded) > MAX_STATE_BYTES:
            await _store().clear_worksheet_state(session_id, file_id)
            return [
                "This worksheet's session settings and variables are too large to keep for "
                "the next run, so they were not kept."
            ]
        stored = await _store().set_worksheet_state(session_id, file_id, encoded)
    except Exception:
        logger.warning("Worksheet session state could not be stored", exc_info=True)
        stored = False
    if stored:
        return []
    return ["Session settings and variables could not be kept for the next run."]


def _quoted(text: str) -> str:
    return "'" + text.replace("\\", "\\\\").replace("'", "''") + "'"


#: Literal forms LakeSpace writes for a remembered user variable; anything else is
#: refused when the state is applied again.
_SAFE_LITERAL = re.compile(
    r"(?:NULL|TRUE|FALSE|[+-]?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?"
    r"|'(?:[^'\\]|\\.|'')*'"
    r"|CAST\('(?:[^'\\]|\\.|'')*' AS (?:DATETIME|DATE)\)"
    r"|parse_json\('(?:[^'\\]|\\.|'')*'\)"
    r"|unhex\('[0-9a-f]*'\))",
    re.DOTALL,
)


def _record(state: WorksheetState, session: SessionStatement) -> None:
    for change in session.settings:
        state.settings.pop(change.name, None)
        if change.assignment is not None:
            state.settings[change.name] = change.assignment


async def _rollback(connection: Any) -> str:
    async def rollback() -> None:
        async with connection.cursor() as cursor:
            await cursor.execute("ROLLBACK")

    try:
        await asyncio.wait_for(rollback(), timeout=5)
        return "rolled_back"
    except Exception:
        connection.discard()
        return "unknown"
