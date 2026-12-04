"""``/api/v1/studio/files``: LakeStudio · My files, as the signed-in person.

The behaviour is :mod:`app.modules.workspaces.studio_files`; files are
workspace files in the person's own workspace.
"""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, Depends, File, Form, Path, UploadFile
from pydantic import BaseModel, ConfigDict, Field

from app.core.deps import get_current_user
from app.modules.workspaces.studio_files import MAX_BYTES, studio_file_service

router = APIRouter()
CurrentUser = Annotated[dict, Depends(get_current_user)]
_ID = r"^[A-Za-z0-9_.:\-]{1,128}$"
FileId = Annotated[str, Path(pattern=_ID)]


class RenameBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=255)


class DeleteBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    file_ids: list[Annotated[str, Field(pattern=_ID)]] = Field(min_length=1, max_length=200)


class UseBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    thread_id: str = Field(pattern=_ID)
    title: str = Field(min_length=1, max_length=200)


@router.get("")
async def list_files(user: CurrentUser) -> dict[str, Any]:
    return await studio_file_service.list_files(user)


@router.post("", status_code=201)
async def upload_file(
    user: CurrentUser,
    file: Annotated[UploadFile, File()],
    thread_id: Annotated[str | None, Form(pattern=_ID)] = None,
    thread_title: Annotated[str | None, Form(max_length=200)] = None,
) -> dict[str, Any]:
    data = await file.read(MAX_BYTES + 1)
    return await studio_file_service.upload(
        user, file.filename or "file", data, thread_id=thread_id, thread_title=thread_title)


@router.get("/{file_id}")
async def get_file(file_id: FileId, user: CurrentUser) -> dict[str, Any]:
    return await studio_file_service.get(user, file_id)


@router.get("/{file_id}/preview")
async def preview_file(file_id: FileId, user: CurrentUser) -> dict[str, Any]:
    return await studio_file_service.preview(user, file_id)


@router.patch("/{file_id}")
async def rename_file(file_id: FileId, body: RenameBody, user: CurrentUser) -> dict[str, Any]:
    return await studio_file_service.rename(user, file_id, body.name)


@router.post("/delete")
async def delete_files(body: DeleteBody, user: CurrentUser) -> dict[str, Any]:
    return {"deleted": await studio_file_service.delete(user, body.file_ids)}


@router.post("/{file_id}/uses")
async def record_use(file_id: FileId, body: UseBody, user: CurrentUser) -> dict[str, Any]:
    return await studio_file_service.record_use(user, file_id, body.thread_id, body.title)
