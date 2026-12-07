"""D12 "From a stage": pictures on a stage, chosen for a dashboard image.

A stage is named to the user as ``@name``; its storage location never leaves
the server. Listing and reading run as the caller, through the stage service's
Ranger check on the stage's schema.
"""

from __future__ import annotations

from typing import Annotated

from pydantic import AfterValidator, Field

from .common import Contract


def _inside(value: str) -> str:
    """A path inside a stage: no leading slash, no "..", as the stage service accepts."""
    if value.startswith("/") or "\x00" in value or ".." in value.split("/"):
        raise ValueError("Use a path inside the stage")
    return value


StagePath = Annotated[str, Field(min_length=1, max_length=1024), AfterValidator(_inside)]


class StagePicture(Contract):
    path: StagePath
    name: str = Field(min_length=1, max_length=256)
    size: int = Field(ge=0)


class StagePictures(Contract):
    """The pictures and folders directly under ``prefix`` on one stage."""

    stage_id: str = Field(min_length=1, max_length=64)
    stage_name: str = Field(min_length=1, max_length=256)
    prefix: str = Field(default="", max_length=1024)
    folders: tuple[str, ...] = Field(default=(), max_length=500)
    pictures: tuple[StagePicture, ...] = Field(default=(), max_length=500)


class StagePictureAdd(Contract):
    """Add a stage picture to a dashboard, as an uploaded image is added."""

    stage_id: str = Field(min_length=1, max_length=64)
    path: StagePath
