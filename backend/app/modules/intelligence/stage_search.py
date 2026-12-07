"""Read and revalidate stage search chunks under the selected user role."""

from __future__ import annotations

import asyncio
import zipfile
from collections.abc import AsyncIterator
from dataclasses import dataclass
from io import BytesIO
from pathlib import PurePosixPath
from typing import Literal
from xml.etree import ElementTree

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.modules.access_control.security_context import SecurityContext
from app.modules.ai_ml.stage_embedding import allowed_roles
from app.modules.assistant.attachments import MAX_BINARY_BYTES, MAX_TEXT_TOTAL_BYTES, _pdf_text
from app.modules.intelligence.feature_store import FeatureSchedule
from app.modules.stages.access import StageAccessDenied
from app.modules.stages.service import StageService, stage_service
from app.modules.task_orchestration.delegation import DelegationError, owner_session

CHUNK_CHARS = 1600
MAX_FILES = 10_000


class StageSearchPaused(Exception):
    """A public, value-free reason a build needs owner action."""

    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


class StageSearchSource(BaseModel):
    model_config = ConfigDict(extra="forbid")
    stage_id: str = Field(min_length=1, max_length=64)
    prefix: str = Field(default="", max_length=384)
    execution_role: str = Field(pattern=r"^[A-Za-z_][A-Za-z0-9_$]{0,127}$")
    file_types: list[Literal["pdf", "md", "docx"]] = Field(min_length=1, max_length=3)
    schedule: FeatureSchedule | None = None

    @field_validator("prefix")
    @classmethod
    def safe_prefix(cls, value: str) -> str:
        return StageService._safe_relative_path(value, field="prefix") if value else ""

    @field_validator("execution_role")
    @classmethod
    def named_role(cls, value: str) -> str:
        if value.upper() in {"ALL", "DEFAULT", "NONE"}:
            raise ValueError("Choose one named role")
        return value


class StageSourceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    stage_source: StageSearchSource
    model_alias: str | None = Field(default=None, min_length=1, max_length=128)


class StageSearchCreate(StageSourceRequest):
    name: str = Field(pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")


async def registration(source: StageSearchSource, actor: SecurityContext) -> dict:
    try:
        stage = await stage_service.get_stage(source.stage_id, actor, action="read")
    except StageAccessDenied:
        stage = None
    if not stage:
        raise StageSearchPaused("StageAccessUnavailable")
    return stage


async def create_definition(body: StageSearchCreate, actor: SecurityContext, roles: list) -> dict:
    source = body.stage_source
    if source.execution_role not in roles:
        raise HTTPException(403, "Choose a role assigned to your account")
    try:
        async with owner_session(actor.principal, source.execution_role):
            stage = await registration(source, actor.switched(source.execution_role))
    except (StageSearchPaused, DelegationError):
        raise HTTPException(403, "Your selected role cannot read this stage for indexing") from None
    return {
        "name": body.name, "stage_source": source.model_dump(mode="json", exclude_none=True),
        "source_relation": f"@{stage['name']}" + (f"/{source.prefix}" if source.prefix else ""),
        "key_columns": ["path", "chunk"], "content_columns": ["title", "body"],
        "filter_columns": [], "entity_id": None, "model_alias": body.model_alias,
    }


async def check_provider(provider: str, actor: SecurityContext) -> None:
    if actor.active_role not in await allowed_roles(provider, actor):
        raise StageSearchPaused("StageProviderUnavailable")


def file_text(path: str, data: bytes) -> str:
    ext = PurePosixPath(path).suffix.lower()
    if len(data) > MAX_BINARY_BYTES:
        raise ValueError("File exceeds the text extraction limit")
    if ext == ".pdf":
        return _pdf_text(data, "source")
    if ext == ".md":
        text = data.decode("utf-8-sig")
    elif ext == ".docx":
        with zipfile.ZipFile(BytesIO(data)) as archive:
            info = archive.getinfo("word/document.xml")
            if info.file_size > MAX_BINARY_BYTES:
                raise ValueError("Document exceeds the text extraction limit")
            raw = archive.read(info).decode("utf-8-sig")
            if "\x00" in raw or "<!DOCTYPE" in raw.upper() or "<!ENTITY" in raw.upper():
                raise ValueError("Unsupported document declaration")
            xml = ElementTree.fromstring(raw)
            ns = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
            text = "\n".join("".join(t.text or "" for t in para.iter(ns + "t"))
                             for para in xml.iter(ns + "p"))
    else:
        raise ValueError("Unsupported stage document type")
    if len(text.encode()) > MAX_TEXT_TOTAL_BYTES:
        raise ValueError("File exceeds the text extraction limit")
    return text.strip()


async def read_chunks(stage: dict, path: str) -> list[str]:
    raw = await stage_service.read_range(stage, path, 0, MAX_BINARY_BYTES + 1)
    text = await asyncio.to_thread(file_text, path, raw)
    return [text[i:i + CHUNK_CHARS] for i in range(0, len(text), CHUNK_CHARS)]


def includes(source: StageSearchSource, path: str) -> bool:
    return (not source.prefix or path.startswith(source.prefix + "/")) and (
        PurePosixPath(path).suffix.lower().lstrip(".") in source.file_types
    )


@dataclass
class FileProgress:
    percent: int | None = None


async def batches(
    source: StageSearchSource,
    actor: SecurityContext,
    batch_size: int,
    progress: FileProgress | None = None,
) -> AsyncIterator[list[tuple]]:
    stage = await registration(source, actor)
    files, truncated = await stage_service.scan_files(stage, MAX_FILES, prefix=source.prefix)
    if truncated:
        raise ValueError("Stage source contains too many files")
    rows: list[tuple] = []
    paths = [item["name"] for item in files if includes(source, item["name"])]
    for index, path in enumerate(paths):
        stage = await registration(source, actor)
        chunks = await read_chunks(stage, path)
        for ordinal, text in enumerate(chunks):
            rows.append((path, ordinal, PurePosixPath(path).name, text))
            if progress is not None:
                completed = index + int(ordinal + 1 == len(chunks))
                progress.percent = 100 * completed // len(paths)
            if len(rows) == batch_size:
                yield rows
                rows = []
    if rows:
        yield rows
