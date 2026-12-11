"""Open sessions follow changes to a user's roles (USER_STORE.md, "Sessions and role changes").

A session carries the user's roles and one active role from sign-in. When an
administrator revokes a role from a user, or changes the role hierarchy above
a role the user holds, the change is fenced in the session store before it
commits (``begin_role_change``) and published after (``publish``): every open
session of the user re-reads the user store, its security context version
advances, and an active role that is no longer granted is cleared, so the
session must choose a role again. Sessions on other roles continue under the
new version. Until a session has taken the change, it reports no active role
and its next request re-reads the store (``refresh_session``), so a failed
publication fails closed rather than leaving a revoked role in use.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator, Iterable
from contextlib import asynccontextmanager
from typing import Any

from app.core.metadata_runtime import metadata_db
from app.core.redis import session_store
from app.modules.access_control.security_context import SecurityContext, SecurityContextError
from app.modules.auth.user_store import LakeSpaceUserRepository, session_role

logger = logging.getLogger(__name__)


def _session_roles(row: dict[str, Any]) -> tuple[list[str], str]:
    """The roles and default role as a session names them (``session_role``)."""
    return (sorted(session_role(role) for role in row["roles"]),
            session_role(row["default_role"]))


async def _apply_everywhere(username: str, row: dict[str, Any] | None, epoch: str) -> None:
    for session_id in await session_store.sessions_of(username):
        if row is None:
            await session_store.delete(session_id)  # the user is gone
            continue
        roles, default = _session_roles(row)
        await session_store.apply_roles(
            session_id, username, roles=roles, default_role=default, epoch=epoch,
        )


class RoleChange:
    """The users whose open sessions must take a role change made as ``actor``."""

    def __init__(self, actor: SecurityContext) -> None:
        self._actor = actor
        self._users: set[str] = set()
        self._token: str | None = None

    async def affect(self, usernames: Iterable[str]) -> None:
        """Fence these users' sessions; call before the change commits."""
        new = set(usernames) - self._users
        if new:
            self._token = await session_store.begin_role_change(new, self._token)
            self._users |= new

    async def publish(self) -> None:
        """After the transaction, whatever its outcome: each session takes the
        roles the store now holds, read as the administrator who made the change."""
        if not self._users or self._token is None:
            return
        for username in sorted(self._users):
            await session_store.finish_role_change(username, self._token)
        for username in sorted(self._users):
            epoch = await session_store.role_epoch(username)
            async with metadata_db().transaction(self._actor, read_only=True) as connection:
                row = await LakeSpaceUserRepository(connection, self._actor).user(username)
            await _apply_everywhere(username, row, epoch)


@asynccontextmanager
async def role_change(actor: SecurityContext) -> AsyncIterator[RoleChange]:
    """Fence a role change for the users it ``affect``s, and publish it after.

    A publication that fails leaves those sessions unconfirmed: each re-reads
    the store at its next request.
    """
    change = RoleChange(actor)
    try:
        yield change
    finally:
        try:
            await change.publish()
        except Exception:  # noqa: BLE001 - the fence keeps the sessions closed
            logger.warning("Open sessions will re-read their roles at their next request")


async def users_reaching(connection: Any, actor: SecurityContext, role: str) -> set[str]:
    """Users who hold ``role``, or a role that inherits it at any depth.

    Read in the administrator's transaction before a hierarchy change, so the
    change can fence their sessions.
    """
    from app.modules.access_control.policy_store import LakeSpacePolicyRepository

    snapshot = await LakeSpacePolicyRepository(connection, actor).roles()
    inherits = {item.name: set(item.inherits) for item in snapshot.roles}
    reaching = {role}
    grew = True
    while grew:
        grew = False
        for name, inherited in inherits.items():
            if name not in reaching and inherited & reaching:
                reaching.add(name)
                grew = True
    users = LakeSpaceUserRepository(connection, actor)
    holders: set[str] = set()
    for name in sorted(reaching):
        holders.update(await users.role_holders(name))
    return holders


async def refresh_session(session_id: str, session: dict[str, Any]) -> dict[str, Any] | None:
    """Bring one unconfirmed session up to the user store, as the user.

    Returns the session with its current roles, active role (``None`` when it
    is no longer granted) and security context version; ``None`` when the
    user no longer exists, after ending the session.
    """
    username = str(session.get("username") or "")
    # The explicit default role, never one picked from the list.
    binding = session.get("default_role") or ""
    epoch = await session_store.role_epoch(username)
    try:
        # The user reads only their own row; the role named here binds the
        # transaction and authorizes nothing else.
        actor = SecurityContext(
            principal=username, active_role=str(binding), session_id=session_id,
            security_context_version=int(session.get("security_context_version") or 1),
        )
    except SecurityContextError:
        await session_store.delete(session_id)
        return None
    async with metadata_db().transaction(actor, read_only=True) as connection:
        row = await LakeSpaceUserRepository(connection, actor).user(username)
    if row is None:
        await session_store.delete(session_id)
        return None
    stored, default = _session_roles(row)
    applied = await session_store.apply_roles(
        session_id, username, roles=stored, default_role=default, epoch=epoch,
    )
    if applied is None:
        return None
    version, active = applied
    return {**session, "roles": stored, "assigned_roles": list(stored),
            "default_role": default, "active_role": active,
            "security_context_version": version,
            "roles_confirmed": not epoch.startswith("pending:")}
