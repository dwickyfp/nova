"""D12 "From a stage": a dashboard image taken from a stage the caller may read.

The stage service authorizes the caller on the stage's schema (the policy store) before
anything is listed or read; the picture then goes through the same dashboard
asset store as an upload, which checks edit rights and the picture's bytes.
Nothing new is stored about the stage, and its storage location is never
returned.
"""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from typing import Any
from uuid import UUID

from app.core.exceptions import LakeSpaceException
from app.core.metadata_scope import actor_for
from app.modules.stages.access import StageAccessDenied
from app.modules.stages.service import StagePathError, stage_service

from .assets import LIMIT_WORDS, MAX_BYTES, ImageRefused, native_asset_service
from .contracts.stages import StagePicture, StagePictureAdd, StagePictures

PICTURES = (".png", ".jpg", ".jpeg", ".webp", ".svg")
LISTED = 500


async def _stage(user: Mapping[str, Any], stage_id: str) -> dict[str, Any]:
    try:
        stage = await stage_service.get_stage(stage_id, actor_for(dict(user)), action="read")
    except StageAccessDenied:
        raise LakeSpaceException("Stage access denied", status_code=403) from None
    if stage is None:
        raise LakeSpaceException("Stage not found", status_code=404)
    return stage


def _is_picture(name: str) -> bool:
    return name.lower().endswith(PICTURES)


async def stage_pictures(user: Mapping[str, Any], stage_id: str, prefix: str = "") -> StagePictures:
    """The pictures (PNG, JPEG, WebP or SVG up to 5 MB) and folders directly under ``prefix``."""
    stage = await _stage(user, stage_id)
    try:
        files = await stage_service.list_files(stage, prefix=prefix.strip("/"))
    except StagePathError as error:
        raise LakeSpaceException(str(error), status_code=400) from None
    base = f"{prefix.strip('/')}/" if prefix.strip("/") else ""
    folders = sorted(item["name"] for item in files if item.get("is_dir"))[:LISTED]
    pictures = sorted(
        (
            StagePicture(
                path=f"{base}{item['name']}",
                name=item["name"].rsplit("/", 1)[-1],
                size=int(item["size"]),
            )
            for item in files
            if not item.get("is_dir")
            and _is_picture(item["name"])
            and int(item["size"]) <= MAX_BYTES
        ),
        key=lambda picture: picture.name.lower(),
    )[:LISTED]
    return StagePictures(
        stage_id=stage_id,
        stage_name=str(stage["name"]),
        prefix=prefix.strip("/"),
        folders=tuple(folders),
        pictures=tuple(pictures),
    )


async def _read(stage: dict[str, Any], path: str) -> bytes:
    """The file's bytes, refused once it passes the picture limit."""
    try:
        body = await stage_service.open_file(stage, path)
    except StagePathError as error:
        raise LakeSpaceException(str(error), status_code=400) from None
    except Exception:
        raise LakeSpaceException(
            "The picture was not found on the stage", status_code=404
        ) from None
    try:
        data = await asyncio.to_thread(body.read, MAX_BYTES + 1)
    finally:
        body.close()
    if len(data) > MAX_BYTES:
        raise ImageRefused(f"Pictures can be up to {LIMIT_WORDS}", status_code=413)
    return bytes(data)


async def add_stage_picture(
    user: Mapping[str, Any], dashboard: UUID, request: StagePictureAdd
) -> dict[str, Any]:
    """Add the stage picture to the dashboard; returns the asset as an upload does."""
    if not _is_picture(request.path):
        raise ImageRefused("Use a PNG, JPEG or WebP picture from the stage.")
    stage = await _stage(user, request.stage_id)
    return await native_asset_service.upload(user, dashboard, await _read(stage, request.path))
