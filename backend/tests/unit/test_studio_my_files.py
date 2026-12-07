"""LakeStudio · My files: types, measured facts, previews and the service."""

from __future__ import annotations

import io
import json
from contextlib import asynccontextmanager, contextmanager
from typing import Any

import pytest
from PIL import Image

from app.core.exceptions import StorageError
from app.modules.workspaces import studio_files
from app.modules.workspaces.studio_files import (
    FOLDER,
    StudioFileService,
    classify,
    describe,
    preview,
)


def test_types_and_labels():
    assert classify("stores_q3.csv") == ("spreadsheet", "CSV")
    assert classify("supplier_sla.xlsx") == ("spreadsheet", "Excel")
    assert classify("supplier_contract_2026.pdf") == ("document", "PDF")
    assert classify("refund_policy.docx") == ("document", "Word")
    assert classify("promo_banner.png") == ("image", "Image")
    assert classify("pricing_rules.json") == ("other", "JSON")
    assert classify("no_extension") == ("other", "File")


def test_facts_are_measured_from_the_bytes():
    rows = "\n".join(f"SBY-{i:03},Surabaya,2026-09-07,{i * 1000},{i}" for i in range(20))
    csv_bytes = f"store_id,city,week,net_sales_idr,refunds\n{rows}\n\n".encode()
    assert describe("stores.csv", csv_bytes) == {
        "category": "spreadsheet", "type_label": "CSV", "columns": 5, "rows": 20}
    image = io.BytesIO()
    Image.new("RGB", (1600, 900)).save(image, format="PNG")
    facts = describe("promo_banner.png", image.getvalue())
    assert (facts["width"], facts["height"]) == (1600, 900)
    records = json.dumps([{"a": 1, "b": 2}, {"a": 3, "c": 4}]).encode()
    assert describe("rules.json", records)["rows"] == 2
    assert describe("rules.json", records)["columns"] == 3
    # An unreadable file still lists, with its type only.
    assert describe("broken.pdf", b"not a pdf") == {"category": "document", "type_label": "PDF"}


def test_preview_keeps_six_rows_and_types_columns():
    rows = "\n".join(f"SBY-{i:03},2026-09-07,{i}.5" for i in range(20))
    table = preview("stores.csv", f"store_id,week,refunds\n{rows}\n".encode())
    assert table is not None
    assert [c["type"] for c in table["columns"]] == ["text", "date", "number"]
    assert len(table["rows"]) == 6 and table["rows"][0] == ["SBY-000", "2026-09-07", "0.5"]
    assert (table["total_rows"], table["total_columns"]) == (20, 3)
    assert preview("notes.pdf", b"%PDF") is None
    assert preview("empty.csv", b"") is None


class _Files:
    def __init__(self) -> None:
        self.entries: list[dict[str, Any]] = []
        self.deleted: list[str] = []

    async def list_entries(self, owner: str) -> list[dict[str, Any]]:
        return list(self.entries)

    async def create_folder(self, owner: str, parent: str, name: str) -> None:
        path = f"{parent}/{name}" if parent else name
        self.entries.append({"id": path, "path": path, "entry_type": "folder", "name": name})

    async def create_file_bytes(self, owner: str, parent: str, name: str, data: bytes) -> dict:
        entry = {"id": f"f{len(self.entries)}", "name": name, "entry_type": "file",
                 "parent_path": parent, "path": f"{parent}/{name}", "size_bytes": len(data),
                 "created_at": "2026-12-01T09:12:00+00:00", "data": data}
        self.entries.append(entry)
        return entry

    async def read_entry_bytes(self, owner: str, entry_id: str) -> tuple[dict, bytes]:
        entry = next(e for e in self.entries if e["id"] == entry_id)
        return entry, entry["data"]

    async def delete_entry(self, owner: str, entry_id: str) -> None:
        self.entries = [e for e in self.entries if e["id"] != entry_id]
        self.deleted.append(entry_id)


@pytest.fixture
def service(monkeypatch: pytest.MonkeyPatch) -> tuple[StudioFileService, dict[str, Any]]:
    notes: dict[str, tuple[str, int]] = {}

    class _Repo:
        def __init__(self, _connection: Any) -> None:
            pass

        async def read(self, owner: str, keys: list[str]) -> dict[str, Any]:
            from app.common.preferences import PreferenceRecord

            return {k: PreferenceRecord(notes[k][0], notes[k][1], False, None)
                    for k in keys if k in notes}

        async def change(self, owner: str, changes: dict[str, Any]) -> None:
            for key, change in changes.items():
                revision = notes.get(key, (None, 0))[1]
                if change.expected_revision != revision:
                    from app.core.metadata_db import MetadataConflict

                    raise MetadataConflict()
                notes[key] = (change.value, revision + 1)

    class _Scope:
        connection = None

    @asynccontextmanager
    async def transaction(*_args: Any, **_kwargs: Any):
        yield _Scope()

    @contextmanager
    def acting(_user: Any):
        yield

    monkeypatch.setattr(studio_files, "PreferenceRepository", _Repo)
    monkeypatch.setattr(studio_files, "metadata_transaction", transaction)
    monkeypatch.setattr(studio_files, "actor_for", lambda *_: None)
    monkeypatch.setattr(studio_files, "acting_session", lambda: None)
    monkeypatch.setattr(studio_files, "acting_as", acting)
    return StudioFileService(_Files()), notes


@pytest.mark.asyncio
async def test_upload_records_facts_uses_and_deletes_notes(service):
    files, notes = service
    user = {"username": "alice"}
    data = b"store_id,city\nSBY-014,Surabaya\nMLG-003,Malang\n"
    row = await files.upload(user, "stores_q3.csv", data, thread_id="t1",
                             thread_title="Why did refunds rise in Surabaya?")
    assert (row["rows"], row["columns"], row["category"]) == (2, 2, "spreadsheet")
    assert row["uploaded_in"]["title"] == "Why did refunds rise in Surabaya?"
    again = await files.upload(user, "stores_q3.csv", data)
    assert again["name"] == "stores_q3 (2).csv"
    used = await files.record_use(user, row["id"], "t2", "Weekly sales memo")
    assert [u["thread_id"] for u in used["used_in"]] == ["t2", "t1"]
    listed = await files.list_files(user)
    assert listed["total_bytes"] == 2 * len(data)
    assert {f["name"] for f in listed["files"]} == {"stores_q3.csv", "stores_q3 (2).csv"}
    table = (await files.preview(user, row["id"]))["table"]
    assert table["rows"][1] == ["MLG-003", "Malang"]
    assert await files.delete(user, [row["id"]]) == [row["id"]]
    assert notes[f"studio.files.{row['id']}"][0] is None
    with pytest.raises(StorageError):
        await files.get(user, row["id"])
    assert all(e.get("parent_path") in (None, FOLDER) for e in files._files.entries)


@pytest.mark.asyncio
async def test_bad_names_and_large_files_are_refused(service):
    files, _ = service
    user = {"username": "alice"}
    with pytest.raises(StorageError) as error:
        await files.upload(user, "  ", b"x")
    assert error.value.status_code == 422
    with pytest.raises(StorageError) as error:
        await files.upload(user, "big.csv", b"x" * (studio_files.MAX_BYTES + 1))
    assert error.value.status_code == 413
    with pytest.raises(StorageError):
        await files.rename(user, "missing", "a.csv")
