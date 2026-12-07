"""LakeStudio My files: the files a person attached in chats, kept for reuse.

Payloads are ordinary workspace files in the caller's personal workspace,
under ``LakeStudio/Files``; this module adds no second file writer. Every
create, rename, read and delete goes through :data:`workspace_service`, so the
existing metadata transaction, object receipts, digest checks and audit apply.

Two small facts per file live in the person's own preference store
(``lakespace_meta.config_user_preferences``), one key per file
(``studio.files.<entry id>``):

- ``facts``: what the upload contained (rows and columns, pages, sheets or
  image size), measured once from the bytes when the file is created. They
  are a derived note written right after the entry: when that write fails
  the file still lists, with its type only;
- ``uses``: the chats the person attached it to ("Used in").

Nothing here reads another person's files, and a personal workspace is never
shared, so "Who can use it" is always the owner and the chats they attach it
to. Attaching a file to a chat gives that chat a copy of the content for that
message; deleting the file later does not change answers already given.
"""

from __future__ import annotations

import csv
import io
import json
import logging
import re
import zipfile
from collections.abc import Iterable, Mapping
from datetime import UTC, datetime
from typing import Any, Literal

from app.common.preferences import PreferenceChange, PreferenceRepository
from app.core.exceptions import StorageError
from app.core.metadata_db import MetadataConflict
from app.core.metadata_scope import actor_for, metadata_transaction
from app.modules.workspaces.actor import acting_as, acting_session

logger = logging.getLogger(__name__)

PARENT_FOLDER = "LakeStudio"
FOLDER_NAME = "Files"
FOLDER = f"{PARENT_FOLDER}/{FOLDER_NAME}"
#: Largest single upload. Chat attachments themselves stay bounded by the
#: assistant's own attachment limits.
MAX_BYTES = 50 * 1024 * 1024
PREVIEW_ROWS = 6
MAX_USES = 50
_KEY_PREFIX = "studio.files."
_CAS_ATTEMPTS = 3

Category = Literal["spreadsheet", "document", "image", "other"]

_TYPES: dict[str, tuple[Category, str]] = {
    "csv": ("spreadsheet", "CSV"),
    "tsv": ("spreadsheet", "TSV"),
    "xlsx": ("spreadsheet", "Excel"),
    "xls": ("spreadsheet", "Excel"),
    "parquet": ("spreadsheet", "Parquet"),
    "pdf": ("document", "PDF"),
    "docx": ("document", "Word"),
    "doc": ("document", "Word"),
    "md": ("document", "Markdown"),
    "txt": ("document", "Text"),
    "png": ("image", "Image"),
    "jpg": ("image", "Image"),
    "jpeg": ("image", "Image"),
    "gif": ("image", "Image"),
    "webp": ("image", "Image"),
    "json": ("other", "JSON"),
    "sql": ("other", "SQL"),
    "yaml": ("other", "YAML"),
    "yml": ("other", "YAML"),
    "xml": ("other", "XML"),
}


def _extension(name: str) -> str:
    return name.rsplit(".", 1)[-1].lower() if "." in name else ""


def classify(name: str) -> tuple[Category, str]:
    """The type tab a file belongs to and its plain type label."""
    return _TYPES.get(_extension(name), ("other", _extension(name).upper() or "File"))


# ── Facts measured from the bytes ─────────────────────────────────────────


def _delimiter(name: str) -> str:
    return "\t" if _extension(name) == "tsv" else ","


def _text(data: bytes) -> str:
    return data.decode("utf-8-sig", errors="replace")


def _number(value: str) -> bool:
    return bool(re.fullmatch(r"-?[\d,]*\.?\d+(e-?\d+)?%?", value.strip(), re.IGNORECASE))


def _date(value: str) -> bool:
    return bool(re.fullmatch(r"\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?", value.strip()))


def _column_type(values: Iterable[str]) -> Literal["text", "number", "date"]:
    present = [v for v in values if v.strip()]
    if present and all(_date(v) for v in present):
        return "date"
    if present and all(_number(v) for v in present):
        return "number"
    return "text"


def describe(name: str, data: bytes) -> dict[str, Any]:
    """What a file holds, measured once from its bytes. Never raises on bad content."""
    category, label = classify(name)
    facts: dict[str, Any] = {"category": category, "type_label": label}
    ext = _extension(name)
    try:
        if ext in {"csv", "tsv"}:
            reader = csv.reader(io.StringIO(_text(data)), delimiter=_delimiter(name))
            header = next(reader, None)
            facts["columns"] = len(header) if header else 0
            facts["rows"] = sum(1 for row in reader if any(cell.strip() for cell in row))
        elif ext == "pdf":
            from pypdf import PdfReader

            facts["pages"] = len(PdfReader(io.BytesIO(data), strict=False).pages)
        elif ext == "xlsx":
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                workbook = archive.read("xl/workbook.xml").decode("utf-8", errors="replace")
            facts["sheets"] = len(re.findall(r"<(?:\w+:)?sheet\b", workbook))
        elif ext == "docx":
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                app = archive.read("docProps/app.xml").decode("utf-8", errors="replace")
            pages = re.search(r"<Pages>(\d+)</Pages>", app)
            if pages:
                facts["pages"] = int(pages.group(1))
        elif category == "image":
            from PIL import Image

            with Image.open(io.BytesIO(data)) as image:
                facts["width"], facts["height"] = image.size
        elif ext == "json":
            parsed = json.loads(_text(data))
            if isinstance(parsed, list) and parsed and all(isinstance(r, dict) for r in parsed):
                facts["rows"] = len(parsed)
                facts["columns"] = len({key for row in parsed for key in row})
    except Exception:  # noqa: BLE001 — an unreadable file still lists, without facts
        logger.info("My files could not measure %s", ext or "a file")
    return facts


def preview(name: str, data: bytes) -> dict[str, Any] | None:
    """The first rows of a table-like file, or ``None`` when it has no rows to show."""
    ext = _extension(name)
    header: list[str]
    rows: list[list[str]]
    total: int
    if ext in {"csv", "tsv"}:
        reader = csv.reader(io.StringIO(_text(data)), delimiter=_delimiter(name))
        header = next(reader, [])
        body = [row for row in reader if any(cell.strip() for cell in row)]
        total = len(body)
        rows = [(row + [""] * len(header))[: len(header)] for row in body[:PREVIEW_ROWS]]
    elif ext == "json":
        try:
            parsed = json.loads(_text(data))
        except ValueError:
            return None
        if not (isinstance(parsed, list) and parsed and all(isinstance(r, dict) for r in parsed)):
            return None
        header = list(dict.fromkeys(key for row in parsed for key in row))
        total = len(parsed)
        rows = [
            ["" if row.get(key) is None else str(row.get(key)) for key in header]
            for row in parsed[:PREVIEW_ROWS]
        ]
    else:
        return None
    if not header:
        return None
    columns = [
        {"name": column, "type": _column_type(row[index] for row in rows)}
        for index, column in enumerate(header)
    ]
    return {"columns": columns, "rows": rows, "total_rows": total, "total_columns": len(header)}


# ── Per-file preferences ──────────────────────────────────────────────────


def _key(entry_id: str) -> str:
    return f"{_KEY_PREFIX}{entry_id}"


def _decode(value: str | None) -> dict[str, Any]:
    try:
        parsed = json.loads(value or "{}")
    except ValueError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _now() -> str:
    return datetime.now(UTC).isoformat()


async def _read_meta(username: str, entry_ids: list[str]) -> dict[str, tuple[dict[str, Any], int]]:
    found: dict[str, tuple[dict[str, Any], int]] = {}
    if not entry_ids:
        return found
    async with metadata_transaction(actor_for(acting_session()), read_only=True) as scope:
        repository = PreferenceRepository(scope.connection)
        for start in range(0, len(entry_ids), 100):
            chunk = entry_ids[start:start + 100]
            records = await repository.read(username, [_key(entry_id) for entry_id in chunk])
            for entry_id in chunk:
                record = records.get(_key(entry_id))
                if record is None:
                    continue
                found[entry_id] = ({} if record.deleted else _decode(record.value), record.revision)
    return found


def _use(thread_id: str, title: str) -> dict[str, str]:
    return {"thread_id": thread_id[:128], "title": title.strip()[:200] or "Untitled chat",
            "used_at": _now()}


# ── The service ───────────────────────────────────────────────────────────


def _public(entry: Mapping[str, Any], meta: Mapping[str, Any]) -> dict[str, Any]:
    name = str(entry["name"])
    category, label = classify(name)
    facts = {**{"category": category, "type_label": label}, **(meta.get("facts") or {})}
    uses = sorted(meta.get("uses") or [], key=lambda use: str(use.get("used_at", "")),
                  reverse=True)
    return {
        "id": str(entry["id"]),
        "name": name,
        "category": facts.get("category", category),
        "type_label": facts.get("type_label", label),
        "size_bytes": int(entry.get("size_bytes") or 0),
        "rows": facts.get("rows"),
        "columns": facts.get("columns"),
        "pages": facts.get("pages"),
        "sheets": facts.get("sheets"),
        "width": facts.get("width"),
        "height": facts.get("height"),
        "uploaded_at": entry.get("created_at"),
        "updated_at": entry.get("updated_at"),
        "uploaded_in": meta.get("uploaded_in"),
        "used_in": uses,
        "last_used_at": uses[0]["used_at"] if uses else None,
    }


class StudioFileService:
    """My files for one person, through the workspace file owner."""

    def __init__(self, files: Any | None = None) -> None:
        self._injected = files

    @property
    def _files(self) -> Any:
        if self._injected is not None:
            return self._injected
        from app.modules.workspaces.service import workspace_service

        return workspace_service

    @staticmethod
    def _owner(user: Mapping[str, Any]) -> str:
        return str(user["username"])

    async def _entries(self, user: Mapping[str, Any]) -> list[dict[str, Any]]:
        return [
            entry for entry in await self._files.list_entries(self._owner(user))
            if entry.get("entry_type") == "file" and entry.get("parent_path") == FOLDER
        ]

    async def _entry(self, user: Mapping[str, Any], entry_id: str) -> dict[str, Any]:
        for entry in await self._entries(user):
            if str(entry["id"]) == entry_id:
                return entry
        raise StorageError("This file is not in My files", status_code=404)

    async def list_files(self, user: Mapping[str, Any]) -> dict[str, Any]:
        with acting_as(user):
            entries = await self._entries(user)
            meta = await _read_meta(self._owner(user), [str(e["id"]) for e in entries])
        files = [_public(entry, meta.get(str(entry["id"]), ({}, 0))[0]) for entry in entries]
        return {"files": files, "total_bytes": sum(f["size_bytes"] for f in files)}

    async def get(self, user: Mapping[str, Any], entry_id: str) -> dict[str, Any]:
        with acting_as(user):
            entry = await self._entry(user, entry_id)
            meta = await _read_meta(self._owner(user), [entry_id])
        return _public(entry, meta.get(entry_id, ({}, 0))[0])

    async def preview(self, user: Mapping[str, Any], entry_id: str) -> dict[str, Any]:
        with acting_as(user):
            entry = await self._entry(user, entry_id)
            _, data = await self._files.read_entry_bytes(self._owner(user), entry_id)
        return {"table": preview(str(entry["name"]), data)}

    async def _ensure_folder(self, owner: str) -> None:
        paths = {e.get("path") for e in await self._files.list_entries(owner)}
        for parent, name in (("", PARENT_FOLDER), (PARENT_FOLDER, FOLDER_NAME)):
            path = f"{parent}/{name}" if parent else name
            if path in paths:
                continue
            try:
                await self._files.create_folder(owner, parent, name)
            except StorageError as error:
                if error.status_code != 409:
                    raise

    async def upload(
        self, user: Mapping[str, Any], name: str, data: bytes, *,
        thread_id: str | None = None, thread_title: str | None = None,
    ) -> dict[str, Any]:
        clean = name.strip().replace("/", "_")
        if not clean or clean in {".", ".."}:
            raise StorageError("The file needs a name", status_code=422)
        if len(data) > MAX_BYTES:
            raise StorageError("Files can be up to 50 MB", status_code=413)
        owner = self._owner(user)
        facts = describe(clean, data)
        meta: dict[str, Any] = {"facts": facts, "uses": []}
        if thread_id:
            use = _use(thread_id, thread_title or "")
            meta["uses"] = [use]
            meta["uploaded_in"] = {"thread_id": use["thread_id"], "title": use["title"]}

        with acting_as(user):
            await self._ensure_folder(owner)
            taken = {str(e["name"]) for e in await self._entries(user)}
            final = clean
            stem, dot, ext = clean.rpartition(".")
            for n in range(2, 100):
                if final not in taken:
                    break
                final = f"{stem} ({n}).{ext}" if dot and stem else f"{clean} ({n})"
            entry = await self._files.create_file_bytes(owner, FOLDER, final, data)
            try:
                async with metadata_transaction(actor_for(acting_session())) as scope:
                    await PreferenceRepository(scope.connection).change(
                        owner, {_key(str(entry["id"])): PreferenceChange(0, json.dumps(meta))},
                    )
            except Exception:  # noqa: BLE001 — the file is stored; only its note is missing
                logger.warning("My files stored a file without its facts")
        return _public(entry, meta)

    async def record_use(
        self, user: Mapping[str, Any], entry_id: str, thread_id: str, title: str,
    ) -> dict[str, Any]:
        owner = self._owner(user)
        with acting_as(user):
            entry = await self._entry(user, entry_id)
            for _ in range(_CAS_ATTEMPTS):
                current = await _read_meta(owner, [entry_id])
                meta, revision = current.get(entry_id, ({}, 0))
                uses = [u for u in meta.get("uses") or [] if u.get("thread_id") != thread_id]
                meta = {**meta, "uses": [_use(thread_id, title), *uses][:MAX_USES]}
                try:
                    async with metadata_transaction(actor_for(acting_session())) as scope:
                        await PreferenceRepository(scope.connection).change(
                            owner, {_key(entry_id): PreferenceChange(revision, json.dumps(meta))},
                        )
                    return _public(entry, meta)
                except MetadataConflict:
                    continue  # another write won; read the new revision and try again
            raise StorageError("My files changed at the same time; try again", status_code=409)

    async def rename(self, user: Mapping[str, Any], entry_id: str, name: str) -> dict[str, Any]:
        clean = name.strip()
        if not clean or "/" in clean:
            raise StorageError("Use a file name without slashes", status_code=422)
        with acting_as(user):
            await self._entry(user, entry_id)
            moved = await self._files.rename_entry(self._owner(user), entry_id, clean)
            meta = await _read_meta(self._owner(user), [entry_id])
        return _public(moved, meta.get(entry_id, ({}, 0))[0])

    async def delete(self, user: Mapping[str, Any], entry_ids: list[str]) -> list[str]:
        owner = self._owner(user)
        deleted: list[str] = []
        with acting_as(user):
            mine = {str(e["id"]) for e in await self._entries(user)}
            missing = [entry_id for entry_id in entry_ids if entry_id not in mine]
            if missing:
                raise StorageError("This file is not in My files", status_code=404)
            for entry_id in entry_ids:
                await self._files.delete_entry(owner, entry_id)
                deleted.append(entry_id)
            meta = await _read_meta(owner, deleted)
            tombstones = {
                _key(entry_id): PreferenceChange(revision, None, deleted=True)
                for entry_id, (_, revision) in meta.items() if revision
            }
            if tombstones:
                try:
                    async with metadata_transaction(actor_for(acting_session())) as scope:
                        await PreferenceRepository(scope.connection).change(owner, tombstones)
                except Exception:  # noqa: BLE001 — a stale note never lists without its file
                    logger.info("My files kept notes for %d deleted files", len(tombstones))
        return deleted


studio_file_service = StudioFileService()
