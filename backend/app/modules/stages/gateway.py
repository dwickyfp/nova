"""Stages on the LakeSpace engine: the gateway's own stages (W5 R8).

On LakeSpace a stage is a governed schema object (grammar/pipelines.md §1):
``CREATE STAGE db.schema.name [CONNECTION = c] [PATH = '...']``. Each request
runs ``SHOW STAGES``, the stage DDL, ``LIST`` or ``REMOVE`` in the caller's own
gateway session, signed in by identity under the active role. The gateway
decides who may see, create, drop, list or remove, and it issues the storage
keys for the one stage a statement names. The app never reads the stage's
storage location or credentials. A stage's ID is its gateway ``object_id``.

A file is uploaded with ``PUT 'file://<name>' @stage[/folder]``: the bytes
travel with the statement to the gateway, which checks the role's ``WRITE`` on
the stage and the size, then stores the file (``put_file``). The largest file
is the gateway's own limit, the one ``GET`` reads up to, from its
``Capabilities`` answer. Downloading a whole file is not offered here; files are
read with ``GET @stage/path`` or ``SELECT ... FROM @stage``.
"""

from __future__ import annotations

import re
from datetime import datetime
from typing import Any

from app.common.identifiers import check_identifier
from app.core.exceptions import LakeSpaceException
from app.modules.access_control.security_context import SecurityContext

#: The answer to a file download on LakeSpace.
NO_FILE_DOWNLOAD = (
    "On LakeSpace a stage's files are read with GET @stage/path or "
    "SELECT ... FROM @stage; this page does not download them"
)
#: The answer to an upload where the gateway does not store stage files.
NO_UPLOAD = "This LakeSpace gateway does not store files in stages, so uploads are not available"
#: The HTTP status of the gateway's refusal of a ``PUT``, by its error code.
_PUT_STATUS = {
    "LAKESPACE_OBJECT_EXISTS": 409,
    "LAKESPACE_PERMISSION_DENIED": 403,
    "LAKESPACE_OBJECT_NOT_FOUND": 404,
    "LAKESPACE_FEATURE_UNSUPPORTED": 501,
}
#: How much of an upload is read at a time.
_READ_BYTES = 1024 * 1024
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


async def upload_limit(actor: SecurityContext) -> int | None:
    """The largest file the caller's gateway session accepts with ``PUT``, or
    ``None`` when it does not store stage files (its ``Capabilities`` answer)."""
    from app.sql_frontend.engine import current_engine

    # The LakeSpace session's own action; the engine port does not name it.
    caller: Any = current_engine().connect_as_caller(actor.principal, "", identity=actor)
    try:
        async with caller as session:
            answer = await session.gateway_capabilities()
    except Exception:  # noqa: BLE001 - no Capabilities action: not served
        return None
    if answer.get("format") != "lakespace-capabilities/1" or answer.get("stage_put") is not True:
        return None
    limit = answer.get("stage_put_max_bytes")
    usable = isinstance(limit, int) and not isinstance(limit, bool) and limit > 0
    return limit if usable else None


async def read_upload(upload: Any, limit: int, filename: str) -> bytes:
    """The uploaded file's bytes, refused (413) as soon as it passes ``limit``."""
    content = bytearray()
    while chunk := await upload.read(_READ_BYTES):
        content.extend(chunk)
        if len(content) > limit:
            raise GatewayStageError(
                f"{filename} is larger than {limit:,} bytes, the largest file "
                "this LakeSpace gateway accepts in a stage",
                status_code=413,
            )
    return bytes(content)


def put_statement(stage: dict[str, Any], filename: str, *, overwrite: bool) -> str:
    """``PUT 'file://<name>' @stage[/folder] OVERWRITE = ...`` for ``filename``,
    a path below the stage whose last part is the file's name."""
    path = stage_path(filename)
    folder, _, name = path.rpartition("/")
    target = f"@{_qualified(stage)}" + (f"/{folder}" if folder else "")
    return (
        f"PUT {_string('file://' + name)} {target} "
        f"OVERWRITE = {'TRUE' if overwrite else 'FALSE'}"
    )


async def put_file(
    stage: dict[str, Any],
    filename: str,
    content: bytes,
    actor: SecurityContext,
    *,
    overwrite: bool = False,
) -> dict[str, Any]:
    """Stores ``content`` as ``filename`` below the stage with ``PUT``, in the
    caller's gateway session under the active role. The gateway decides: a
    role without ``WRITE`` is refused (403), a file of the same name is kept
    unless ``overwrite`` (409), and a file over its limit is refused."""
    from app.common.sql_guard import redact_sql_credentials
    from app.sql_frontend.engine import current_engine

    sql = put_statement(stage, filename, overwrite=overwrite)
    caller: Any = current_engine().connect_as_caller(actor.principal, "", identity=actor)
    try:
        async with caller as session:
            await session.put_file(sql, content, role=actor.active_role)
    except Exception as exc:  # noqa: BLE001 - the engine's refusal, redacted
        fields = getattr(exc, "engine_error", None) or {}
        status = _PUT_STATUS.get(str(fields.get("code") or ""), 400)
        message = str(fields.get("message") or exc)
        raise GatewayStageError(
            redact_sql_credentials(message)[:2000], status_code=status
        ) from None
    return {"name": stage_path(filename), "size": len(content)}


async def upload_file(
    stage: dict[str, Any],
    filename: str,
    upload: Any,
    actor: SecurityContext,
    *,
    overwrite: bool = False,
) -> dict[str, Any]:
    """An uploaded file stored in the stage: the gateway's limit is asked
    first, the file is read up to it, then ``PUT`` runs."""
    stage_path(filename)
    limit = await upload_limit(actor)
    if limit is None:
        raise GatewayStageError(NO_UPLOAD, status_code=501)
    content = await read_upload(upload, limit, filename)
    return await put_file(stage, filename, content, actor, overwrite=overwrite)
