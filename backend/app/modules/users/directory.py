"""The names a signed-in person may look up: people and roles (migration 0126).

Sharing a workspace or a dashboard, the LakeStudio role picker and agent
transfer check that a person or a role exists, show how many people hold a
shared role and check which roles a transfer recipient holds. They read the
user store and the policy store through the 0126 directory functions in the
caller's own metadata transaction; no password material, lock state, default
role or grant is returned.

Role names come back as a session carries them (``session_role``): stored
names are folded to lower case, and the built-in system roles keep their
upper-case application names.
"""

from __future__ import annotations

from app.core.metadata_scope import metadata_transaction
from app.modules.access_control.security_context import SecurityContext
from app.modules.auth.user_store import session_role
from app.sql_frontend.engine.assertion import fold_role


async def user_names(actor: SecurityContext) -> set[str]:
    """Every user name."""
    async with metadata_transaction(actor, read_only=True) as scope:
        cursor = await scope.connection.execute(
            "SELECT user_name FROM lakespace_meta.directory_users()"
        )
        return {row["user_name"] for row in await cursor.fetchall()}


async def roles(actor: SecurityContext) -> dict[str, int]:
    """Every role, by its session name, with the people granted it directly."""
    async with metadata_transaction(actor, read_only=True) as scope:
        cursor = await scope.connection.execute(
            "SELECT role_name,member_count FROM lakespace_meta.directory_roles()"
        )
        return {
            session_role(row["role_name"]): int(row["member_count"])
            for row in await cursor.fetchall()
        }


async def user_roles(actor: SecurityContext, name: str) -> list[str] | None:
    """The roles granted to ``name``, by session name; ``None`` when no such user."""
    async with metadata_transaction(actor, read_only=True) as scope:
        cursor = await scope.connection.execute(
            "SELECT EXISTS (SELECT 1 FROM lakespace_meta.directory_users() WHERE user_name=%s) "
            "AS known", (name,),
        )
        row = await cursor.fetchone()
        if not row or not row["known"]:
            return None
        cursor = await scope.connection.execute(
            "SELECT role_name FROM lakespace_meta.directory_user_roles(%s)", (name,)
        )
        return [session_role(item["role_name"]) for item in await cursor.fetchall()]


def role_name(name: str) -> str:
    """``name`` as a session carries it, for comparison with :func:`roles`."""
    return session_role(fold_role(name.strip()))
