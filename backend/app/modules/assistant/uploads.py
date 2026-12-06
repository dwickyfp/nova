"""Files uploaded to the Astro panel before the message is sent (A7).

The panel uploads each file as soon as it is picked, so the chip can show
"Uploading 62%" and the message itself stays small. An upload is checked with
the same rules as a file sent inside a message (:func:`validate_attachments`),
kept encrypted in the caller's sign-in session for an hour, bound to its owner,
and taken once when the message that names it is sent. A new chat has no
conversation yet when its files are picked, so an upload is not bound to one. The
message then stores the file exactly as an inline attachment.
"""

from __future__ import annotations

import base64
import json
import secrets
from typing import Any

from app.core.redis import session_store
from app.core.security import decrypt_password, encrypt_password
from app.modules.assistant.attachments import (
    MAX_BINARY_BYTES,
    MAX_TEXT_BYTES,
    _file_type,
    validate_attachments,
)

#: How long an upload waits for its message.
UPLOAD_TTL_SECONDS = 3600
#: The most bytes read from one upload: the larger of the text and binary limits.
MAX_UPLOAD_BYTES = max(MAX_BINARY_BYTES, MAX_TEXT_BYTES)


class UploadError(ValueError):
    """An upload that cannot be kept or sent; the message is safe to show."""


def raw_attachment(name: str, data: bytes) -> dict[str, Any]:
    """The request-shaped attachment for ``data``: text as text, the rest as base64."""
    try:
        media_type = _file_type(name)
    except ValueError as exc:
        raise UploadError(str(exc)) from exc
    if media_type == "text/plain":
        try:
            content = data.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise UploadError(f"Attachment {name} must contain UTF-8 text.") from exc
    else:
        content = base64.b64encode(data).decode("ascii")
    item = {"name": name, "media_type": media_type, "content": content}
    try:
        validate_attachments([item])
    except ValueError as exc:
        raise UploadError(str(exc)) from exc
    return item


async def stage_upload(
    *, session_id: str, user_name: str, name: str, data: bytes
) -> dict[str, Any]:
    """Check and keep one file; returns what the chip shows and the id to send."""
    item = raw_attachment(name, data)
    upload_id = f"up_{secrets.token_urlsafe(18)}"
    value = encrypt_password(
        json.dumps({"user_name": user_name, "item": item})
    )
    kept = await session_store.put_assistant_upload(
        session_id, upload_id, value, UPLOAD_TTL_SECONDS
    )
    if not kept:
        raise UploadError("Files cannot be uploaded right now. Try again.")
    return {
        "upload_id": upload_id,
        "name": item["name"],
        "media_type": item["media_type"],
        "size_bytes": len(data),
    }


async def take_uploads(
    upload_ids: list[str], *, session_id: str | None, user_name: str
) -> list[dict[str, Any]]:
    """The request-shaped attachments for ``upload_ids``, each taken once.

    An id that is unknown, expired, already sent, or staged by someone else is
    refused the same way, so nothing leaks.
    """
    items: list[dict[str, Any]] = []
    for upload_id in upload_ids:
        value = (
            await session_store.take_assistant_upload(session_id, upload_id)
            if session_id else None
        )
        staged = json.loads(decrypt_password(value)) if value else None
        if (
            not isinstance(staged, dict)
            or staged.get("user_name") != user_name
            or not isinstance(staged.get("item"), dict)
        ):
            raise UploadError("An attached file is no longer available. Attach it again.")
        items.append(staged["item"])
    return items
