"""User DDL on the LakeSpace engine (W5 R11), applied through the user store.

On LakeSpace the gateway parses ``CREATE``, ``ALTER`` and ``DROP USER`` and
reports them in its statement analysis (``AnalyzedStatement.user``); the app
applies them here, in the caller's actor-bound metadata transaction, so they
get the same authorization as the user store's other administration: row
security and its triggers require an administrator role, and anything about an
``accountadmin`` holder requires ``ACCOUNTADMIN``. Nothing here parses SQL.

SQL carries no password. A user created here cannot sign in until an
administrator sets a password on the Users page.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from app.core.metadata_db import MetadataConflict, MetadataPermissionDenied
from app.modules.access_control.security_context import SecurityContext
from app.sql_frontend.engine.analysis import UserStatement

#: Properties the user store holds; anything else is refused.
_PROPERTIES = frozenset({"DEFAULT_ROLE", "MUST_CHANGE_PASSWORD", "DISABLED"})


class UserStatementRefused(ValueError):
    """The statement asks for something the user store does not hold."""

    code = "user_statement_refused"


def _bool(properties: Mapping[str, Any], key: str) -> bool | None:
    value = properties.get(key)
    if value is None:
        return None
    if not isinstance(value, bool):
        raise UserStatementRefused(f"{key} must be TRUE or FALSE")
    return value


def _name(value: str) -> str:
    """A user name as the engine prints it: a quoted name keeps its case."""
    if len(value) >= 2 and value[0] == value[-1] == '"':
        return value[1:-1].replace('""', '"')
    if "." in value:
        raise UserStatementRefused("A user name has one part")
    return value.lower()


def _check(properties: Mapping[str, Any]) -> None:
    unknown = sorted(set(properties) - _PROPERTIES)
    if unknown:
        raise UserStatementRefused(
            f"Users do not hold {', '.join(unknown)}; set DEFAULT_ROLE, "
            "MUST_CHANGE_PASSWORD or DISABLED"
        )


async def apply_user_statement(statement: UserStatement, actor: SecurityContext) -> str:
    """Apply one user statement as ``actor``; returns a one-line summary.

    Raises ``UserStatementRefused`` for what the store does not hold,
    ``MetadataPermissionDenied`` when the active role may not administer
    users, and ``MetadataConflict`` when the user changed meanwhile.
    """
    from app.core.metadata_runtime import metadata_db
    from app.modules.auth.user_store import LakeSpaceUserRepository

    name = _name(statement.name)
    async with metadata_db().transaction(actor) as connection:
        store = LakeSpaceUserRepository(connection, actor)
        current = await store.user(name)
        if statement.action == "create":
            if statement.or_replace:
                raise UserStatementRefused("CREATE OR REPLACE USER is not supported")
            if current is not None:
                if statement.if_not_exists:
                    return f"User {name} already exists"
                raise UserStatementRefused(f"User {name} already exists")
            _check(statement.properties)
            default = statement.properties.get("DEFAULT_ROLE")
            if not isinstance(default, str) or not default.strip():
                raise UserStatementRefused("CREATE USER needs DEFAULT_ROLE")
            created = await store.create_user(
                name, roles=[default], default_role=default,
                must_change_password=_bool(statement.properties, "MUST_CHANGE_PASSWORD")
                is not False,
            )
            if _bool(statement.properties, "DISABLED"):
                await store.set_locked(name, True, expected_revision=int(created["revision"]))
            return f"User {name} created; set a password on the Users page"
        if current is None:
            if statement.if_exists:
                return f"User {name} does not exist"
            # The same words whether the user is missing or hidden by row security.
            raise MetadataPermissionDenied()
        revision = int(current["revision"])
        if statement.action == "drop":
            await store.remove_user(name, expected_revision=revision)
            return f"User {name} dropped"
        if statement.action != "set":
            raise UserStatementRefused(
                "Only ALTER USER ... SET DEFAULT_ROLE, MUST_CHANGE_PASSWORD or DISABLED "
                "is supported; set passwords on the Users page"
            )
        _check(statement.properties)
        default = statement.properties.get("DEFAULT_ROLE")
        if default is not None:
            if not isinstance(default, str) or not default.strip():
                raise UserStatementRefused("DEFAULT_ROLE names a role")
            revision = await store.set_default_role(name, default, expected_revision=revision)
        must_change = _bool(statement.properties, "MUST_CHANGE_PASSWORD")
        if must_change is not None:
            revision = await store.set_must_change_password(
                name, must_change, expected_revision=revision,
            )
        disabled = _bool(statement.properties, "DISABLED")
        if disabled is not None:
            revision = await store.set_locked(name, disabled, expected_revision=revision)
        return f"User {name} altered"


__all__ = ["MetadataConflict", "UserStatementRefused", "apply_user_statement"]
