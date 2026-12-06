"""Pipes on the LakeSpace engine: the gateway's own pipes (W5 R8).

On LakeSpace a pipe is the gateway's object (``CREATE PIPE ... AS COPY INTO``,
grammar/pipelines.md §3): the gateway runs its loads on the task schedule as
the creating user under the creating role. The app is a control surface only.
Each request runs the gateway's pipe DDL and ``SHOW PIPES`` in the caller's
own gateway session, signed in by identity under the active role, so the
gateway decides what the caller may see or change. The app's own pipe runner
(``runner.py``) is StarRocks only: it never runs on LakeSpace.
"""

from __future__ import annotations

import json
import re
from typing import Any

from app.common.identifiers import check_identifier
from app.core.exceptions import LakeSpaceException
from app.modules.access_control.security_context import SecurityContext

#: The schema a pipe is in when the request names none.
DEFAULT_SCHEMA = "public"
#: The app's pipe properties the gateway has no equivalent for: a LakeSpace
#: pipe looks for new files every minute and loads each file once.
STARROCKS_PROPERTIES = ("poll_interval", "batch_size", "batch_files")
_COPY_LOAD = re.compile(r"COPY\s+INTO\s", re.IGNORECASE)


class GatewayPipeError(LakeSpaceException):
    """A refused request, or the gateway's refusal with its message."""

    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message, status_code=status_code)


def on_gateway() -> bool:
    """Whether pipes are the gateway's: the process runs on the LakeSpace engine."""
    from app.sql_frontend.engine import current_engine

    return current_engine().name == "nova"


def _quote(part: str, field: str) -> str:
    return '"' + check_identifier(part, field=field).replace('"', '""') + '"'


def _string(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _pipe_name(name: str, database: str | None, schema: str | None) -> str:
    if not database:
        raise GatewayPipeError("A pipe on LakeSpace is named with its database")
    return ".".join(
        (
            _quote(database, "database"),
            _quote(schema or DEFAULT_SCHEMA, "schema"),
            _quote(name, "pipe name"),
        )
    )


def _single_statement(body: str) -> str:
    """``body`` without a trailing ``;``; a second statement is refused."""
    text = body.strip().rstrip(";").rstrip()
    quoted = False
    for ch in text:
        if ch == "'":
            quoted = not quoted
        elif ch == ";" and not quoted:
            raise GatewayPipeError("A pipe's body is one COPY INTO statement")
    if not _COPY_LOAD.match(text):
        raise GatewayPipeError("A pipe's body on LakeSpace is COPY INTO table FROM @stage")
    return text


def _identity(caller: dict[str, Any]) -> SecurityContext:
    return SecurityContext(
        principal=caller["username"],
        active_role=caller["role"],
        session_id=caller.get("session_id"),
        security_context_version=int(caller.get("security_context_version") or 1),
    )


async def _run(sql: str, caller: dict[str, Any]) -> list[dict[str, Any]]:
    """One statement in the caller's gateway session; its rows by column."""
    from app.common.sql_guard import redact_sql_credentials
    from app.sql_frontend.engine import current_engine

    identity = _identity(caller)
    try:
        async with current_engine().connect_as_caller(
            identity.principal, "", identity=identity
        ) as session:
            result = await session.execute(sql, role=identity.active_role)
    except Exception as exc:  # noqa: BLE001 - the engine's refusal, redacted
        raise GatewayPipeError(redact_sql_credentials(str(exc))[:2000]) from None
    if getattr(result, "error", None):
        raise GatewayPipeError(redact_sql_credentials(str(result.error))[:2000])
    return [dict(zip(result.columns, row, strict=True)) for row in result.rows]


def _text(value: Any) -> str | None:
    return None if value is None else str(value)


def _pipe(row: dict[str, Any]) -> dict[str, Any]:
    """A ``SHOW PIPES`` row as the API's pipe."""
    properties = {
        key.upper(): str(row[key])
        for key in (
            "owner_role",
            "run_as_role",
            "comment",
            "last_run_state",
            "last_run_at",
            "next_run_at",
        )
        if row.get(key) is not None
    }
    return {
        "name": str(row.get("name") or ""),
        "database": str(row.get("database_name") or ""),
        "schema_name": _text(row.get("schema_name")),
        "state": str(row.get("state") or "UNKNOWN").upper(),
        "sql": _text(row.get("definition")),
        "properties": properties,
        "created_at": _text(row.get("created_at")),
    }


async def list_pipes(database: str | None, schema: str | None, **caller: Any) -> list[dict]:
    if database and schema:
        scope = f" IN SCHEMA {_quote(database, 'database')}.{_quote(schema, 'schema')}"
    elif database:
        scope = f" IN DATABASE {_quote(database, 'database')}"
    else:
        scope = " IN ACCOUNT"
    rows = await _run(f"SHOW PIPES{scope}", caller)
    return [_pipe(row) for row in rows]


async def get_pipe(
    name: str, database: str | None, schema: str | None, **caller: Any
) -> dict | None:
    _pipe_name(name, database, schema)
    assert database is not None  # checked by _pipe_name
    scope = f"{_quote(database, 'database')}.{_quote(schema or DEFAULT_SCHEMA, 'schema')}"
    rows = await _run(f"SHOW PIPES LIKE {_string(name)} IN SCHEMA {scope}", caller)
    # LIKE matches `_` as any character: keep the pipe of exactly this name.
    found = [row for row in rows if row.get("name") == name]
    return _pipe(found[0]) if found else None


async def create_pipe(body: Any, **caller: Any) -> dict:
    given = [f for f in STARROCKS_PROPERTIES if f in body.model_fields_set]
    if given:
        raise GatewayPipeError(
            f"{', '.join(given)} are StarRocks pipe properties; a LakeSpace pipe looks "
            "for new files every minute and loads each file once"
        )
    database = body.database or None
    schema = body.schema_name or None
    qualified = _pipe_name(body.name, database, schema)
    auto_ingest = "TRUE" if body.auto_ingest else "FALSE"
    await _run(
        f"CREATE PIPE {qualified} AUTO_INGEST = {auto_ingest} AS {_single_statement(body.sql)}",
        caller,
    )
    pipe = await get_pipe(body.name, database, schema, **caller)
    if pipe is None:
        raise GatewayPipeError("The pipe was created but the active role cannot see it", 409)
    return pipe


async def alter_pipe(
    name: str, action: str, database: str | None, schema: str | None, **caller: Any
) -> dict:
    await _run(f"ALTER PIPE {_pipe_name(name, database, schema)} {action}", caller)
    done = {"SUSPEND": "suspended", "RESUME": "resumed"}[action]
    return {"success": True, "message": f"Pipe '{name}' {done}"}


async def drop_pipe(name: str, database: str | None, schema: str | None, **caller: Any) -> dict:
    await _run(f"DROP PIPE {_pipe_name(name, database, schema)}", caller)
    return {"success": True, "message": f"Pipe '{name}' dropped"}


def _log(text: Any) -> list[dict[str, Any]]:
    try:
        entries = json.loads(text) if isinstance(text, str) else []
    except ValueError:
        return []
    if not isinstance(entries, list):
        return []
    return [entry for entry in entries if isinstance(entry, dict)]


async def list_pipe_files(
    name: str, database: str | None, schema: str | None, **caller: Any
) -> list[dict]:
    """The files the pipe's loads read, newest load first, from ``SHOW LOADS``.

    The gateway lists a pipe's loads to the roles that may monitor the pipe;
    a pipe the caller cannot see lists nothing. Each file carries its status
    and the reason it failed or was skipped, never a value it held. The list
    covers at most the gateway's ``SHOW`` limit of loads.
    """
    if await get_pipe(name, database, schema, **caller) is None:
        return []
    assert database is not None  # checked by get_pipe
    rows = await _run(f"SHOW LOADS IN DATABASE {_quote(database, 'database')}", caller)
    files = []
    for row in rows:
        if row.get("pipe_name") != name or row.get("pipe_schema") != (schema or DEFAULT_SCHEMA):
            continue
        finished = _text(row.get("finished_at"))
        for entry in _log(row.get("load_log")):
            files.append(
                {
                    "file_name": str(entry.get("file") or ""),
                    "state": str(entry.get("status") or "UNKNOWN").upper(),
                    "file_size": None,
                    "error_message": entry.get("note"),
                    "loaded_at": finished,
                }
            )
    return files
