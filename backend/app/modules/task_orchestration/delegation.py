"""Delegated engine sessions for background work run as an owner.

A ``LANGUAGE PYTHON`` task run's sandbox connects to the MySQL proxy with a
data token bound to a delegated session: the owner under the run's role, with
no password. The proxy opens that session as the owner through the run's
signed grant (:mod:`app.modules.access_control.run_delegation`). Nothing falls
back to a service identity, and ``owner_session`` refuses rather than sign an
owner in without that grant.
"""

from __future__ import annotations

import re
from contextlib import AbstractAsyncContextManager
from typing import Any

from app.common import legacy_principals
from app.core.config import settings

_PRINCIPAL = re.compile(r"^[A-Za-z_][A-Za-z0-9_.-]{0,127}$")
_PRIVILEGED = legacy_principals.PRIVILEGED


class DelegationError(Exception):
    """The owner cannot be delegated to; the message is safe to audit and show."""


def check_principal(username: str) -> str:
    """Refuse identities delegation never serves, before touching the engine."""
    if not _PRINCIPAL.fullmatch(username or ""):
        raise DelegationError("Not a delegable principal")
    lowered = username.casefold()
    worker = (settings.WORKER_IMPERSONATION_USER or "").casefold()
    if lowered in _PRIVILEGED or (worker and lowered == worker):
        raise DelegationError("Privileged and service accounts are never delegated to")
    return username


def owner_session(username: str, role: str, run: str = "") -> AbstractAsyncContextManager[Any]:
    """Refuse an owner session that has no signed run grant.

    A background run signs in as its owner through the run's signed grant
    (:mod:`app.modules.access_control.run_delegation`); nothing signs an owner
    in without it. The checks run first so the refusal names the cause.
    """
    check_principal(username)
    if not role:
        raise DelegationError("A delegated session names the run's role")
    if role.strip().upper() in {"", "DEFAULT", "NONE", "ALL"} or "," in role:
        raise DelegationError("Delegated work requires one named role")
    raise DelegationError("A background run signs in with its signed run grant")
