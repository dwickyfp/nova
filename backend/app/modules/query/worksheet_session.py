"""Worksheet session state left from StarRocks runs, and the run notices.

A StarRocks worksheet run could remember its session settings and user
variables for the next run of the same worksheet, keyed by the sign-in session
and the worksheet file and stored in Redis encrypted with the session key. A
LakeSpace script holds its own gateway session for one run and never applies
remembered state, so state left from a StarRocks run is cleared with a notice
(``discard_state``). The transaction notices are the ones a LakeSpace
worksheet run reports when it rolls back an open transaction.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field
from typing import Any

from app.core.security import decrypt_password, encrypt_password

logger = logging.getLogger(__name__)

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


@dataclass
class WorksheetState:
    """Session state a StarRocks run remembered for one worksheet."""

    principal: str
    active_role: str
    security_context_version: int
    #: Session system variables: name -> ``name = value`` as written.
    settings: dict[str, str] = field(default_factory=dict)
    #: User variables: name -> SQL literal of the value read back from the engine.
    variables: dict[str, str] = field(default_factory=dict)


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
