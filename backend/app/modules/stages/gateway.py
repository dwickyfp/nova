"""Stages on the LakeSpace engine: the gateway's own stages (W5 R8).

On LakeSpace a stage is a governed schema object (grammar/pipelines.md §1):
``CREATE STAGE db.schema.name [CONNECTION = c] [PATH = '...']``. Each request
runs ``SHOW STAGES``, the stage DDL, ``LIST`` or ``REMOVE`` in the caller's own
gateway session, signed in by identity under the active role. The gateway
decides who may see, create, drop, list or remove, and it issues the storage
keys for the one stage a statement names. The app never reads the stage's
storage location or credentials. A stage's ID is its gateway ``object_id``.

The gateway has no statement that uploads or downloads a file, so on LakeSpace
the API refuses those. Files reach a stage with ``COPY INTO @stage`` and are
read with ``SELECT ... FROM @stage``.
"""

from __future__ import annotations

import re
from datetime import datetime
from typing import Any

from app.common.identifiers import check_identifier
from app.core.exceptions import LakeSpaceException
from app.modules.access_control.security_context import SecurityContext

#: The answer to a file upload or download on LakeSpace.
NO_FILE_TRANSFER = (
    "On LakeSpace, files reach a stage with COPY INTO @stage and are read with "
    "SELECT ... FROM @stage; the stage has no upload or download"
)
#: A path inside a stage that ``@stage/path`` can name: the gateway reads the
#: path up to the first space, comma, parenthesis or semicolon.
_PATH_SEGMENT = re.compile(r"[A-Za-z0-9._=-]+")


class GatewayStageError(LakeSpaceException):
    """A refused request, or the gateway's refusal with its message."""

    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message, status_code=status_code)


def _quote(part: str, field: str) -> str:
    return '"' + check_identifier(part, field=field).replace('"', '""') + '"'


def _string(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _qualified(stage: dict[str, Any]) -> str:
    return ".".join(
        (
            _quote(stage["database_name"], "database"),
            _quote(stage["schema_name"], "schema"),
            _quote(stage["name"], "stage name"),
        )
    )


def stage_path(relative: str, field: str = "filename") -> str:
    """``relative`` as the gateway's ``@stage/path``; refused when it cannot be written so."""
    parts = [part for part in relative.split("/") if part]
    if not parts or any(
        part in (".", "..") or not _PATH_SEGMENT.fullmatch(part) for part in parts
    ):
        raise GatewayStageError(
            f"Invalid {field}: on LakeSpace a stage path uses letters, digits, "
            "'.', '_', '-' and '=' between '/'"
        )
    return "/".join(parts)


async def _run(sql: str, actor: SecurityContext) -> list[dict[str, Any]]:
    """One statement in the caller's gateway session; its rows by column."""
    from app.common.sql_guard import redact_sql_credentials
    from app.sql_frontend.engine import current_engine

    try:
        async with current_engine().connect_as_caller(
            actor.principal, "", identity=actor
        ) as session:
            result = await session.execute(sql, role=actor.active_role)
    except Exception as exc:  # noqa: BLE001 - the engine's refusal, redacted
        raise GatewayStageError(redact_sql_credentials(str(exc))[:2000]) from None
    if getattr(result, "error", None):
        raise GatewayStageError(redact_sql_credentials(str(result.error))[:2000])
    return [dict(zip(result.columns, row, strict=True)) for row in result.rows]


def _text(value: Any) -> str:
    return "" if value is None else str(value)


def _stage(row: dict[str, Any]) -> dict[str, Any]:
    """A ``SHOW STAGES`` row as the API's stage: no storage location, ever."""
    created = row.get("created_at")
    return {
        "id": _text(row.get("object_id")),
        "name": _text(row.get("name")),
        "database_name": _text(row.get("database_name")),
        "schema_name": _text(row.get("schema_name")),
        # Empty for a stage whose files LakeSpace keeps; the account
        # connection's name for an external stage.
        "storage_connection": _text(row.get("connection")),
        "base_prefix": _text(row.get("path")),
        "created_at": created if isinstance(created, datetime) else None,
        "created_by": None,
        # The role that owns the stage reads and writes it without a grant.
        "owner_role": _text(row.get("owner_role")),
    }


async def list_stages(actor: SecurityContext) -> list[dict[str, Any]]:
    """The stages the caller's role may see, in every database."""
    rows = await _run("SHOW STAGES IN ACCOUNT", actor)
    return [_stage(row) for row in rows]


async def find_stage(stage_id: str, actor: SecurityContext) -> dict[str, Any] | None:
    """The stage of this ``object_id``, or ``None`` when the role cannot see it."""
    for stage in await list_stages(actor):
        if stage["id"] == stage_id:
            return stage
    return None


async def find_by_name(
    actor: SecurityContext, schema: str, name: str, database: str | None = None
) -> dict[str, Any] | None:
    """The one stage ``name`` in schema ``schema`` the role may see, else ``None``.

    The Database Explorer names a stage by its schema and name; ``database``
    picks one when two databases hold a schema and stage of the same names.
    """
    def same(left: str, right: str) -> bool:
        return left.casefold() == right.casefold()

    found = [
        stage for stage in await list_stages(actor)
        if same(stage["schema_name"], schema) and same(stage["name"], name)
        and (database is None or same(stage["database_name"], database))
    ]
    return found[0] if len(found) == 1 else None


async def scan_files(
    stage: dict[str, Any], actor: SecurityContext, limit: int
) -> tuple[list[dict[str, Any]], bool]:
    """Every file below the stage, named by its path from the stage's root.

    At most ``limit`` files; the flag says the listing stopped there.
    """
    rows = await _run(f"LIST @{_qualified(stage)}", actor)
    files = []
    for row in rows:
        modified = row.get("last_modified")
        files.append(
            {
                "name": _text(row.get("name")),
                "size": int(row.get("size") or 0),
                "last_modified": modified.isoformat() if isinstance(modified, datetime) else None,
            }
        )
    return files[:limit], len(files) > limit


async def file_size(stage: dict[str, Any], path: str, actor: SecurityContext) -> int:
    """The size of the file at ``path``; ``LookupError`` when there is none."""
    path = stage_path(path, "path")
    rows = await _run(f"LIST @{_qualified(stage)} LIKE {_string(path)}", actor)
    entry = next((row for row in rows if _text(row.get("name")) == path), None)
    if entry is None:
        raise LookupError(f"File '{path}' not found")
    return int(entry.get("size") or 0)


def _configured_storage(name: str) -> bool:
    from app.core.config import require_storage_connection

    try:
        require_storage_connection(name)
    except ValueError:
        return False
    return True


def create_statement(data: dict[str, Any]) -> str:
    """The gateway's ``CREATE STAGE`` for ``data``.

    A storage connection of the server configuration (such as ``production``)
    makes a stage whose files LakeSpace keeps in the database's lake. Any other
    name is an account connection (``CREATE CONNECTION ... TYPE = S3``), which
    makes an external, read-only stage over that connection's files.
    """
    qualified = _qualified(data)
    connection = str(data.get("storage_connection") or "")
    clauses = [f"CREATE STAGE {qualified}"]
    if connection and not _configured_storage(connection):
        clauses.append(f"CONNECTION = {_quote(connection, 'connection')}")
    prefix = str(data.get("base_prefix") or "").strip("/")
    if prefix:
        clauses.append(f"PATH = {_string(stage_path(prefix, 'base prefix'))}")
    return " ".join(clauses)


async def create_stage(data: dict[str, Any], actor: SecurityContext) -> dict[str, Any]:
    await _run(create_statement(data), actor)
    scope = f"{_quote(data['database_name'], 'database')}.{_quote(data['schema_name'], 'schema')}"
    rows = await _run(f"SHOW STAGES LIKE {_string(data['name'])} IN SCHEMA {scope}", actor)
    # LIKE matches `_` as any character: keep the stage of exactly this name.
    found = [row for row in rows if row.get("name") == data["name"]]
    if not found:
        raise GatewayStageError("The stage was created but the active role cannot see it", 409)
    return _stage(found[0])


async def drop_stage(stage: dict[str, Any], actor: SecurityContext) -> None:
    """Drops the stage. Its files stay where they are."""
    await _run(f"DROP STAGE {_qualified(stage)}", actor)


async def list_files(
    stage: dict[str, Any], prefix: str, actor: SecurityContext
) -> list[dict[str, Any]]:
    """The files and folders directly under ``prefix``, named relative to it.

    ``LIST`` returns every file below the stage with its path from the stage's
    root; the folders are the first segments of the deeper ones.
    """
    folder = stage_path(prefix, "prefix") if prefix.strip("/") else ""
    sql = f"LIST @{_qualified(stage)}"
    if folder:
        sql += f" LIKE {_string(folder + '/%')}"
    rows = await _run(sql, actor)
    lead = f"{folder}/" if folder else ""
    folders: set[str] = set()
    files: list[dict[str, Any]] = []
    for row in rows:
        path = _text(row.get("name"))
        if not path.startswith(lead) or path == lead:
            continue
        rest = path[len(lead):]
        if "/" in rest:
            folders.add(rest.split("/", 1)[0])
            continue
        modified = row.get("last_modified")
        files.append(
            {
                "name": rest,
                "size": int(row.get("size") or 0),
                "last_modified": modified.isoformat() if isinstance(modified, datetime) else None,
                "is_dir": False,
            }
        )
    listed = [
        {"name": name, "size": 0, "last_modified": None, "is_dir": True}
        for name in sorted(folders)
    ]
    return listed + files


async def remove_file(stage: dict[str, Any], filename: str, actor: SecurityContext) -> int:
    """Removes the file (a folder: every file below it); the number removed."""
    rows = await _run(f"REMOVE @{_qualified(stage)}/{stage_path(filename)}", actor)
    removed = int(rows[0].get("files_removed") or 0) if rows else 0
    if removed == 0:
        raise LookupError(f"File '{filename}' not found")
    return removed
