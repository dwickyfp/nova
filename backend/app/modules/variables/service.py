"""Settings service: the engine's parameters, read and set as the caller.

The LakeSpace engine has six parameters (grammar/ddl.md §8): ``TIMEZONE``,
``QUERY_TAG``, ``STATEMENT_TIMEOUT``, ``DATE_OUTPUT_FORMAT``,
``TIMESTAMP_OUTPUT_FORMAT`` and ``BINARY_OUTPUT_FORMAT``. Each resolves
account, then user, then session.

- **The engine is the source of truth.** The Session tab reads each
  parameter's value with ``DESCRIBE SESSION`` in the caller's own session;
  LakeSpace never caches or invents a value.
- **No statement reads the account level on its own.** ``DESCRIBE SESSION``
  shows what a session resolves to, so the Global tab lists nothing and says
  why, rather than failing.
- **Writes run as the caller.** ``ALTER SESSION SET|UNSET`` and ``ALTER
  ACCOUNT SET`` go through the shared ``QueryService`` pipeline, so the
  engine decides who may change the account and the change is audited.

Each request opens its own session, so a session value applies to that
request only and does not carry into later ones; the service says so rather
than pretending it lasts.
"""

from __future__ import annotations

import logging
import re

from app.modules.query.service import query_service

from .schemas import VariableScope, VariableSetRequest

log = logging.getLogger(__name__)

#: The engine's parameters and the kind of value each takes.
PARAMETERS: dict[str, str] = {
    "TIMEZONE": "string",
    "QUERY_TAG": "string",
    "STATEMENT_TIMEOUT": "duration",
    "DATE_OUTPUT_FORMAT": "string",
    "TIMESTAMP_OUTPUT_FORMAT": "string",
    "BINARY_OUTPUT_FORMAT": "HEX|BASE64|UTF8",
}

#: Why the Global tab lists nothing.
NO_ACCOUNT_READ = (
    "The engine has no statement that reads the account's parameter values on "
    "their own; the Session tab shows what your queries use."
)

_DURATION = re.compile(
    r"^(\d+)\s*(SECONDS?|MINUTES?|HOURS?|DAYS?)$", re.IGNORECASE
)


class VariableError(ValueError):
    """A variable operation the service refused before or after the engine."""


def _parameter(name: str) -> str:
    key = (name or "").upper()
    if key not in PARAMETERS:
        raise VariableError(
            f"Unknown parameter {name!r}: use one of {', '.join(PARAMETERS)}"
        )
    return key


def _render_value(key: str, value: str) -> str:
    """The value as the engine's literal for ``key``'s kind."""
    kind = PARAMETERS[key]
    text = value.strip()
    if kind == "duration":
        match = _DURATION.match(text)
        if not match:
            raise VariableError(f"{key} takes a duration such as 30 SECONDS")
        return f"{match.group(1)} {match.group(2).upper()}"
    if kind != "string":
        word = text.upper()
        if word not in kind.split("|"):
            raise VariableError(f"{key} takes one of {kind.replace('|', ', ')}")
        return word
    return "'" + text.replace("'", "''") + "'"


def _shown(value: object) -> str:
    """A ``DESCRIBE SESSION`` value as written: a string loses its quotes."""
    text = "" if value is None else str(value)
    if len(text) >= 2 and text[0] == text[-1] == "'":
        return text[1:-1].replace("''", "'")
    return text


class VariableService:
    """Variable browse + SET through the caller's SQL pipeline."""

    async def _query(
        self,
        sql: str,
        *,
        username: str,
        encrypted_password: str,
        session_id: str | None,
        role: str | None = None,
    ):
        result = await query_service.execute(
            sql=sql,
            username=username,
            encrypted_password=encrypted_password,
            session_id=session_id,
            role=role,
        )
        if result.error:
            raise VariableError(result.error)
        return result

    async def _run(
        self,
        sql: str,
        *,
        username: str,
        encrypted_password: str,
        session_id: str | None,
        role: str | None = None,
    ) -> None:
        result = await query_service.execute(
            sql=sql,
            username=username,
            encrypted_password=encrypted_password,
            session_id=session_id,
            role=role,
            confirm_destructive=True,
        )
        if result.error:
            raise VariableError(result.error)

    async def list_variables(
        self,
        *,
        scope: VariableScope,
        search: str | None = None,
        limit: int = 100,
        offset: int = 0,
        username: str,
        encrypted_password: str,
        session_id: str | None,
        role: str | None = None,
    ) -> dict:
        """The engine's parameters for ``scope``, searched and paged here.

        Session: every parameter with the value ``DESCRIBE SESSION`` reports
        (empty when none is set). Global: nothing, with the reason.
        """
        if scope is VariableScope.GLOBAL:
            return {
                "variables": [], "count": 0, "total": 0, "limit": limit,
                "offset": offset, "note": NO_ACCOUNT_READ,
            }
        result = await self._query(
            "DESCRIBE SESSION",
            username=username,
            encrypted_password=encrypted_password,
            session_id=session_id,
            role=role,
        )
        items = self._rows_to_items(result, scope=scope)
        if search:
            needle = search.lower()
            items = [item for item in items if needle in item["name"].lower()]
        total = len(items)
        page = items[offset : offset + limit]
        return {
            "variables": page,
            "count": len(page),
            "total": total,
            "limit": limit,
            "offset": offset,
            "note": None,
        }

    async def set_variable(
        self,
        request: VariableSetRequest,
        *,
        username: str,
        encrypted_password: str,
        session_id: str | None,
        role: str | None = None,
    ) -> dict:
        """``ALTER SESSION SET|UNSET`` or ``ALTER ACCOUNT SET`` one parameter."""
        key = _parameter(request.name)
        target = "ACCOUNT" if request.scope is VariableScope.GLOBAL else "SESSION"
        if request.reset:
            if target == "ACCOUNT":
                raise VariableError(
                    "The engine has no statement that unsets an account parameter; "
                    "set the value you want instead"
                )
            statement, rendered = f"ALTER SESSION UNSET {key}", None
        else:
            if request.value is None:
                raise VariableError("A value is required unless reset is true")
            rendered = _render_value(key, request.value)
            statement = f"ALTER {target} SET {key} = {rendered}"
        await self._run(
            statement,
            username=username,
            encrypted_password=encrypted_password,
            session_id=session_id,
            role=role,
        )
        return {
            "success": True,
            "name": key,
            "scope": request.scope,
            "value": rendered,
            "message": f"{key} {'reset' if request.reset else 'updated'}",
        }

    @staticmethod
    def _rows_to_items(result, *, scope: VariableScope | None = None) -> list[dict]:
        """Every parameter, with its value from the ``DESCRIBE SESSION`` rows.

        The rows are ``(property, value)``; the session's identity rows (user,
        role, database, schema, policy revision) are not parameters.
        """
        columns = [str(c).lower() for c in result.columns]
        name_index = columns.index("property") if "property" in columns else 0
        value_index = columns.index("value") if "value" in columns else 1
        values: dict[str, str] = {}
        for row in result.rows or []:
            cells = list(row)
            if max(name_index, value_index) < len(cells):
                values[str(cells[name_index]).upper()] = _shown(cells[value_index])
        items: list[dict] = []
        for name in PARAMETERS:
            item = {"name": name, "value": values.get(name, ""), "default": None}
            if scope is not None:
                item["scope"] = scope
            items.append(item)
        return items


variable_service = VariableService()
