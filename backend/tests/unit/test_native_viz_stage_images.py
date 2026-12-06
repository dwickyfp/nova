"""D12 "From a stage": pictures are listed and added as the caller, via the stage service."""

from __future__ import annotations

import io
from types import SimpleNamespace
from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.core.exceptions import LakeSpaceException
from app.modules.stages.access import StageAccessDenied
from app.modules.viz import stage_images
from app.modules.viz.assets import MAX_BYTES
from app.modules.viz.contracts.stages import StagePictureAdd

STAGE = {
    "id": "s1",
    "name": "brand_assets",
    "storage_connection": "secret-endpoint",
    "base_prefix": "x",
}
FILES = [
    {"name": "logos", "size": 0, "last_modified": None, "is_dir": True},
    {"name": "Nusa-logo.PNG", "size": 2048, "last_modified": "t", "is_dir": False},
    {"name": "hero.webp", "size": MAX_BYTES + 1, "last_modified": "t", "is_dir": False},
    {"name": "notes.txt", "size": 10, "last_modified": "t", "is_dir": False},
    {"name": "banner.jpg", "size": 10, "last_modified": "t", "is_dir": False},
]


@pytest.fixture
def stages(monkeypatch):
    calls: dict = {"actions": [], "uploads": []}

    async def get_stage(stage_id, actor, *, action="read"):
        calls["actions"].append((stage_id, action))
        if stage_id == "denied":
            raise StageAccessDenied("no")
        return dict(STAGE) if stage_id == "s1" else None

    async def list_files(stage, prefix=""):
        calls["prefix"] = prefix
        return FILES

    async def open_file(stage, path):
        return io.BytesIO(calls.get("bytes", b"\x89PNG..."))

    async def upload(user, dashboard, data):
        calls["uploads"].append((dashboard, data))
        return {"asset_id": str(uuid4()), "width": 10, "height": 10}

    monkeypatch.setattr(
        stage_images,
        "stage_service",
        SimpleNamespace(get_stage=get_stage, list_files=list_files, open_file=open_file),
    )
    monkeypatch.setattr(stage_images, "native_asset_service", SimpleNamespace(upload=upload))
    monkeypatch.setattr(stage_images, "actor_for", lambda user: user)
    return calls


@pytest.mark.asyncio
async def test_lists_only_pictures_within_the_limit_and_never_the_storage_location(stages):
    listed = await stage_images.stage_pictures({"username": "alice"}, "s1", "/brand/")
    assert stages["actions"] == [("s1", "read")] and stages["prefix"] == "brand"
    assert listed.stage_name == "brand_assets" and listed.folders == ("logos",)
    assert [(item.name, item.path) for item in listed.pictures] == [
        ("banner.jpg", "brand/banner.jpg"),
        ("Nusa-logo.PNG", "brand/Nusa-logo.PNG"),
    ]
    assert "secret-endpoint" not in listed.model_dump_json()


@pytest.mark.asyncio
@pytest.mark.parametrize(("stage_id", "status"), [("denied", 403), ("missing", 404)])
async def test_a_stage_the_caller_cannot_read_is_refused(stages, stage_id, status):
    with pytest.raises(LakeSpaceException) as error:
        await stage_images.stage_pictures({"username": "alice"}, stage_id)
    assert error.value.status_code == status
    with pytest.raises(LakeSpaceException):
        await stage_images.add_stage_picture(
            {"username": "alice"}, uuid4(), StagePictureAdd(stage_id=stage_id, path="a.png")
        )
    assert stages["uploads"] == []


@pytest.mark.asyncio
async def test_adds_the_picture_through_the_dashboard_asset_store(stages):
    dashboard = uuid4()
    added = await stage_images.add_stage_picture(
        {"username": "alice"}, dashboard, StagePictureAdd(stage_id="s1", path="logos/nusa.png")
    )
    assert stages["uploads"] == [(dashboard, b"\x89PNG...")] and "asset_id" in added


@pytest.mark.asyncio
async def test_refuses_a_file_that_is_not_a_picture_or_too_large(stages):
    with pytest.raises(LakeSpaceException) as error:
        await stage_images.add_stage_picture(
            {"username": "alice"}, uuid4(), StagePictureAdd(stage_id="s1", path="notes.txt")
        )
    assert error.value.status_code == 415 and stages["actions"] == []
    stages["bytes"] = b"x" * (MAX_BYTES + 1)
    with pytest.raises(LakeSpaceException) as error:
        await stage_images.add_stage_picture(
            {"username": "alice"}, uuid4(), StagePictureAdd(stage_id="s1", path="big.png")
        )
    assert error.value.status_code == 413 and stages["uploads"] == []


@pytest.mark.parametrize("path", ["/etc/a.png", "../a.png", "a/../../b.png", ""])
def test_a_path_outside_the_stage_is_refused_by_the_contract(path):
    with pytest.raises(ValidationError):
        StagePictureAdd(stage_id="s1", path=path)
