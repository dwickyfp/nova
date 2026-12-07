"""Files uploaded to the Astro panel before the message (frame A7).

A file is checked with the message's own rules when it is uploaded, kept
encrypted in the caller's session, and taken once by the message that names
it, only by its owner.
"""

from __future__ import annotations

from typing import Any

import pytest

from app.modules.assistant import uploads
from app.modules.assistant.schemas import MessageRequest


class _Store:
    def __init__(self) -> None:
        self.values: dict[tuple[str, str], str] = {}
        self.ttl: int | None = None

    async def put_assistant_upload(
        self, session_id: str, upload_id: str, value: str, ttl_seconds: int
    ) -> bool:
        self.values[(session_id, upload_id)] = value
        self.ttl = ttl_seconds
        return True

    async def take_assistant_upload(self, session_id: str, upload_id: str) -> str | None:
        return self.values.pop((session_id, upload_id), None)


@pytest.fixture
def store(monkeypatch) -> _Store:
    fake = _Store()
    monkeypatch.setattr(uploads, "session_store", fake)
    return fake


async def _stage(name: str = "stores_q3.csv", data: bytes = b"city,stores\nBandung,38\n") -> Any:
    return await uploads.stage_upload(
        session_id="s1", user_name="alice", name=name, data=data,
    )


@pytest.mark.asyncio
async def test_an_upload_is_kept_encrypted_and_sent_once(store: _Store) -> None:
    staged = await _stage()
    assert staged["name"] == "stores_q3.csv"
    assert staged["size_bytes"] == 23
    assert store.ttl == uploads.UPLOAD_TTL_SECONDS
    # Nothing readable is kept in the session store.
    assert all("Bandung" not in value for value in store.values.values())

    items = await uploads.take_uploads(
        [staged["upload_id"]], session_id="s1", user_name="alice",
    )
    assert items == [{
        "name": "stores_q3.csv", "media_type": "text/plain",
        "content": "city,stores\nBandung,38\n",
    }]
    with pytest.raises(uploads.UploadError):
        await uploads.take_uploads(
            [staged["upload_id"]], session_id="s1", user_name="alice",
        )


@pytest.mark.asyncio
async def test_an_upload_belongs_to_its_owner(store: _Store) -> None:
    staged = await _stage()
    with pytest.raises(uploads.UploadError, match="no longer available"):
        await uploads.take_uploads([staged["upload_id"]], session_id="s1", user_name="bob")
    # Another session of the same person does not see it either.
    staged = await _stage()
    with pytest.raises(uploads.UploadError, match="no longer available"):
        await uploads.take_uploads([staged["upload_id"]], session_id="s2", user_name="alice")


@pytest.mark.asyncio
async def test_an_unknown_upload_is_refused(store: _Store) -> None:
    with pytest.raises(uploads.UploadError, match="no longer available"):
        await uploads.take_uploads(
            ["up_missing"], session_id="s1", user_name="alice",
        )
    with pytest.raises(uploads.UploadError):
        await uploads.take_uploads(
            ["up_missing"], session_id=None, user_name="alice",
        )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name", "data", "message"),
    [
        ("tool.exe", b"MZ", "Unsupported attachment type"),
        ("notes.txt", b"\xff\xfe", "UTF-8"),
        ("banner.png", b"not an image", "not a valid image"),
        ("big.txt", b"x" * 40_000, "exceeds 32 KB"),
    ],
)
async def test_an_upload_follows_the_message_rules(
    store: _Store, name: str, data: bytes, message: str
) -> None:
    with pytest.raises(uploads.UploadError, match=message):
        await _stage(name, data)
    assert store.values == {}


def test_a_message_may_name_uploads_but_not_more_than_three_files() -> None:
    assert MessageRequest(content="", attachment_ids=["up_1"]).attachment_ids == ["up_1"]
    with pytest.raises(ValueError, match="at most 3 files"):
        MessageRequest(
            content="Compare",
            attachment_ids=["up_1", "up_2"],
            attachments=[
                {"name": "a.txt", "content": "a", "media_type": "text/plain"},
                {"name": "b.txt", "content": "b", "media_type": "text/plain"},
            ],
        )
