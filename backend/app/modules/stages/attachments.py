"""A stage file read for a chat attachment (LakeStudio frames F4 and M3).

The chat's Attach menu offers "From a stage": the person picks a file from a
stage their active role can read, and the file is sent with the next message
like an upload. The limits are the composer's (``studio-attachments.ts``):
the same file types, 32 KB for text and 2 MB for any other file.

On StarRocks the stage is the registered one that the caller's grants let them read,
and the file is read through the existing stage owner. On LakeSpace the file
is read with ``GET @stage/path`` in the caller's own gateway session, under
the active role, so the gateway's READ check decides. The gateway's
``Capabilities`` action in that session says whether it serves ``GET`` and its
size limit (``lakespace-capabilities/1``); where it does not, or where the
gateway lacks the action, "From a stage" is unavailable and nothing is read
another way.
"""

from __future__ import annotations

import asyncio
import re
from typing import Any

from app.core.exceptions import LakeSpaceException
from app.modules.access_control.security_context import SecurityContext

#: The composer's text types (``ACCEPTED_EXTENSIONS`` in ``studio-attachments.ts``).
TEXT_EXTENSIONS = frozenset(
    {
        ".txt",
        ".md",
        ".csv",
        ".tsv",
        ".json",
        ".sql",
        ".yaml",
        ".yml",
        ".xml",
        ".log",
        ".py",
        ".js",
        ".ts",
        ".tsx",
        ".jsx",
        ".html",
        ".css",
        ".sh",
        ".toml",
    }
)
#: The composer's binary types, by extension.
BINARY_TYPES = {
    ".pdf": "application/pdf",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
}
MAX_TEXT_BYTES = 32_768
MAX_BINARY_BYTES = 2_097_152


#: The person's reason when the workspace cannot read stage files into a chat.
UNAVAILABLE = "Files cannot be read from a stage into a chat on this workspace yet"
#: The gateway's code for each refusal of ``GET``, as an HTTP status; any other is 403.
_GATEWAY_STATUS = {
    "LAKESPACE_OBJECT_NOT_FOUND": 404,
    "LAKESPACE_INVALID_PROPERTY": 400,
    "LAKESPACE_SYNTAX_ERROR": 501,
}
#: The engine session reports a gateway failure as "SQL error: ... (CODE, SQLSTATE n)".
_CODE = re.compile(r"\b(LAKESPACE_[A-Z_]+)\b")


class StageAttachmentError(LakeSpaceException):
    """A stage file that cannot be attached, with the reason a person reads."""

    def __init__(self, message: str, status_code: int):
        super().__init__(message, status_code=status_code)


def _extension(filename: str) -> str:
    name = filename.rsplit("/", 1)[-1].lower()
    return name[name.rfind(".") :] if "." in name else ""


def media_type(filename: str) -> str:
    """The attachment's media type; refused (415) when the composer does not take it."""
    extension = _extension(filename)
    if extension in TEXT_EXTENSIONS:
        return "text/plain"
    if extension in BINARY_TYPES:
        return BINARY_TYPES[extension]
    raise StageAttachmentError(
        f"{filename.rsplit('/', 1)[-1]} cannot be attached to a chat: "
        "use CSV, Excel, PDF, an image or a text file",
        status_code=415,
    )


def limit_for(filename: str) -> int:
    """The largest attachment of this type, in bytes."""
    return MAX_TEXT_BYTES if media_type(filename) == "text/plain" else MAX_BINARY_BYTES


def _label(limit: int) -> str:
    if limit >= 1_048_576 and limit % 1_048_576 == 0:
        return f"{limit // 1_048_576} MB"
    if limit >= 1024:
        return f"{limit // 1024} KB"
    return f"{limit} bytes"


def check_size(filename: str, size: int, cap: int = MAX_BINARY_BYTES) -> None:
    """Refuses (413) a file over the composer's limit for its type, or the gateway's ``cap``."""
    limit = min(limit_for(filename), cap)
    if size > limit:
        label = _label(limit)
        raise StageAttachmentError(
            f"{filename.rsplit('/', 1)[-1]} is larger than {label}, "
            "the limit for a chat attachment",
            status_code=413,
        )


async def read_registered(stage: dict[str, Any], filename: str) -> bytes:
    """StarRocks: the file through the stage owner, read no further than the limit."""
    from app.modules.stages.service import stage_service

    limit = limit_for(filename)
    body = await stage_service.open_file(stage, filename)
    try:
        content: bytes = await asyncio.to_thread(body.read, limit + 1)
    finally:
        body.close()
    check_size(filename, len(content))
    return content


def _content(rows: list[dict[str, Any]]) -> bytes:
    """The file's bytes from ``GET``'s one row: its ``content`` column, else its binary value."""
    if not rows:
        raise StageAttachmentError("The file was not found in the stage", status_code=404)
    row = rows[0]
    value = row.get("content")
    if value is None:
        value = next(
            (cell for cell in row.values() if isinstance(cell, bytes | bytearray | memoryview)),
            None,
        )
    if not isinstance(value, bytes | bytearray | memoryview):
        raise StageAttachmentError("The stage returned no file content", status_code=502)
    return bytes(value)


async def availability(actor: SecurityContext) -> dict[str, Any]:
    """Whether "From a stage" can read files for this caller, and the largest file.

    On StarRocks the registered stages are read through their owner, up to the
    composer's limit. On LakeSpace it is the gateway's ``Capabilities`` answer
    in the caller's session; any other answer, or a gateway without the action,
    is unavailable.
    """
    from app.modules.stages import gateway
    from app.sql_frontend.engine import current_engine

    if not gateway.on_gateway():
        return {"available": True, "max_bytes": MAX_BINARY_BYTES, "reason": None}
    # The LakeSpace session's own action; the engine port does not name it.
    caller: Any = current_engine().connect_as_caller(actor.principal, "", identity=actor)
    try:
        async with caller as session:
            answer = await session.gateway_capabilities()
    except Exception:  # noqa: BLE001 - no Capabilities action: not served
        answer = {}
    served = answer.get("format") == "lakespace-capabilities/1" and answer.get("stage_get") is True
    if not served:
        return {"available": False, "max_bytes": None, "reason": UNAVAILABLE}
    limit = answer.get("stage_get_max_bytes")
    usable = isinstance(limit, int) and not isinstance(limit, bool) and limit > 0
    cap = min(limit, MAX_BINARY_BYTES) if usable else MAX_BINARY_BYTES
    return {"available": True, "max_bytes": cap, "reason": None}


async def read_gateway(
    stage: dict[str, Any], filename: str, actor: SecurityContext, cap: int
) -> bytes:
    """LakeSpace: ``LIST`` for the size, then ``GET``, in the caller's session under the role.

    ``cap`` is the largest file :func:`availability` allowed for this caller.
    """
    from app.common.sql_guard import redact_sql_credentials
    from app.modules.stages import gateway
    from app.sql_frontend.engine import current_engine

    path = gateway.stage_path(filename)
    qualified = gateway._qualified(stage)
    try:
        listed = await gateway._run(f"LIST @{qualified} LIKE {gateway._string(path)}", actor)
    except gateway.GatewayStageError as exc:
        raise StageAttachmentError(exc.message, status_code=403) from None
    entry = next((row for row in listed if str(row.get("name") or "") == path), None)
    if entry is None:
        raise StageAttachmentError("The file was not found in the stage", status_code=404)
    check_size(filename, int(entry.get("size") or 0), cap)
    try:
        async with current_engine().connect_as_caller(
            actor.principal, "", identity=actor
        ) as session:
            result = await session.execute(f"GET @{qualified}/{path}", role=actor.active_role)
    except Exception as exc:  # noqa: BLE001 - the engine's refusal, redacted
        raise _refusal(exc, redact_sql_credentials(str(exc))) from None
    error = getattr(result, "error", None)
    if error:
        raise _refusal(error, redact_sql_credentials(str(error)))
    content = _content([dict(zip(result.columns, row, strict=True)) for row in result.rows])
    check_size(filename, len(content), cap)
    return content


def _refusal(error: Any, message: str) -> StageAttachmentError:
    """The gateway's refusal of ``GET`` by its code; a role without READ is 403."""
    code = getattr(error, "code", None)
    if not isinstance(code, str):
        found = _CODE.search(str(error))
        code = found.group(1) if found else ""
    status = _GATEWAY_STATUS.get(code, 403)
    if status == 501:
        return StageAttachmentError(UNAVAILABLE, status_code=501)
    return StageAttachmentError(message[:2000] or "The stage refused the read", status_code=status)
