"""Role statements in the worksheet take effect in open sessions.

``GRANT ROLE``, ``REVOKE ROLE``, ``CREATE ROLE`` and ``DROP ROLE`` run on the
gateway, which writes the policy store. A session carries its user's roles
from sign-in, so without this the grantee could not ``USE ROLE`` a role just
granted to them, and would keep listing a revoked one (the gateway still
refuses it). The worksheet fences the affected users before such a
statement and publishes the change after it, exactly as Access Control does
(``app.modules.auth.session_roles``): their sessions re-read the user store.
"""

from __future__ import annotations

import logging
from contextlib import AbstractAsyncContextManager, nullcontext
from typing import Any

from app.modules.access_control.security_context import SecurityContext
from app.sql_frontend.engine.analysis import AnalyzedStatement

logger = logging.getLogger(__name__)


def changes_role_membership(stmt: AnalyzedStatement) -> bool:
    """A statement that changes which roles a user holds, directly or by the hierarchy.

    The gateway names it in the analysis (``AnalyzedStatement.role``); privilege
    grants (``GRANT SELECT ON TABLE ... TO ROLE``) carry none.
    """
    return getattr(stmt, "role", None) is not None


async def affected_users(identity: SecurityContext, stmt: AnalyzedStatement) -> set[str]:
    """Whose roles the statement changes, read before it runs.

    ``GRANT``/``REVOKE ROLE ... TO USER u``: ``u``. ``... TO ROLE r``: every user
    who reaches ``r``. ``DROP ROLE r``: every user who reaches ``r`` (its edges
    are gone afterwards). ``CREATE ROLE``: nobody holds the new role yet.
    """
    from app.core.metadata_runtime import metadata_db
    from app.modules.auth.session_roles import users_reaching

    role = stmt.role
    if role is None or role.action == "create":
        return set()
    if role.grantee_kind == "user" and role.grantee:
        return {role.grantee}
    reached = role.grantee if role.grantee_kind == "role" else role.role
    if not reached:
        return set()
    try:
        async with metadata_db().transaction(identity, read_only=True) as connection:
            return set(await users_reaching(connection, identity, reached))
    except Exception:  # noqa: BLE001 - the gateway still decides every role use
        # A caller who may change a role need not read who holds it. Those
        # sessions take the change at their next sign-in; a revoked role stays
        # refused by the gateway meanwhile.
        logger.warning("Could not read who holds %s; their sessions refresh at sign-in", reached)
        return set()


async def role_fence(
    identity: SecurityContext, stmt: AnalyzedStatement
) -> AbstractAsyncContextManager[Any]:
    """A context to run ``stmt`` in: fenced and published when it changes role membership."""
    if not changes_role_membership(stmt):
        return nullcontext()
    from app.modules.auth.session_roles import role_change

    users = await affected_users(identity, stmt)
    if not users:
        return nullcontext()  # a new role nobody holds yet
    return _Fenced(identity, users, role_change)


class _Fenced:
    def __init__(self, identity: SecurityContext, users: set[str], role_change: Any) -> None:
        self._context = role_change(identity)
        self._users = users

    async def __aenter__(self) -> None:
        change = await self._context.__aenter__()
        await change.affect(self._users)

    async def __aexit__(self, *exc: Any) -> bool | None:
        return await self._context.__aexit__(*exc)
