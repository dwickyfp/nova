"""A table file's row count travels with its name (frames O2, O3); its values never do."""

from __future__ import annotations

import base64
import io
import json
import zipfile
from contextlib import asynccontextmanager
from datetime import UTC, datetime

from app.modules.agents import observability
from app.modules.assistant.attachments import XLSX_TYPE, _table_rows, validate_attachments


def test_a_csv_counts_its_data_rows_under_the_header() -> None:
    [item] = validate_attachments(
        [
            {
                "name": "stores_q3.csv",
                "media_type": "text/plain",
                "content": "store,city\nS1,Surabaya\nS2,Bandung\n\n",
            }
        ]
    )
    assert item["table_rows"] == 2


def test_a_tsv_reads_tabs_and_text_is_not_a_table() -> None:
    assert _table_rows("a.tsv", "text/plain", "a\tb\n1\t2\n3\t4\n5\t6") == 3
    assert _table_rows("notes.txt", "text/plain", "a,b\n1,2") is None
    [note] = validate_attachments(
        [{"name": "notes.md", "media_type": "text/plain", "content": "# Notes"}]
    )
    assert "table_rows" not in note


def test_a_workbook_counts_each_sheets_rows_under_its_header() -> None:
    sheets = "Sheet: Q3\nstore,margin\nS1,0.3\nS2,0.28\nSheet: Q2\nstore,margin\nS1,0.31"
    assert _table_rows("finance_q3.xlsx", XLSX_TYPE, sheets) == 3


def _xlsx(rows: list[list[str]]) -> str:
    cells = "".join(
        "<row>"
        + "".join(f'<c t="inlineStr"><is><t>{value}</t></is></c>' for value in row)
        + "</row>"
        for row in rows
    )
    ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
    rel = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr(
            "xl/workbook.xml",
            f'<workbook {ns} {rel}><sheets><sheet name="Q3" r:id="r1"/></sheets></workbook>',
        )
        archive.writestr(
            "xl/_rels/workbook.xml.rels",
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>',
        )
        archive.writestr(
            "xl/worksheets/sheet1.xml",
            f"<worksheet {ns}><sheetData>{cells}</sheetData></worksheet>",
        )
    return base64.b64encode(buffer.getvalue()).decode()


def test_an_uploaded_workbook_records_its_row_count() -> None:
    [item] = validate_attachments(
        [
            {
                "name": "finance_q3.xlsx",
                "media_type": XLSX_TYPE,
                "content": _xlsx([["store", "margin"], ["S1", "0.3"], ["S2", "0.2"]]),
            }
        ]
    )
    assert item["table_rows"] == 2


async def test_the_trace_sends_the_row_count_but_never_content(monkeypatch) -> None:
    files = [
        {
            "name": "stores_q3.csv",
            "media_type": "text/plain",
            "size_bytes": 219136,
            "content": "store\nS1",
            "table_rows": 38,
        },
        {
            "name": "promo_banner.png",
            "media_type": "image/png",
            "size_bytes": 1258291,
            "content": "iVBOR...",
            "width_pixels": 1600,
            "height_pixels": 900,
        },
        {
            "name": "odd.csv",
            "media_type": "text/plain",
            "size_bytes": 4,
            "content": "a",
            "table_rows": True,
        },
    ]
    now = datetime(2026, 12, 6, tzinfo=UTC)
    row = {
        "thread_id": "t1",
        "title": "Margin",
        "user_name": "rina",
        "agent_id": "a1",
        "created_at": now,
        "updated_at": now,
        "message_id": "u1",
        "seq": 1,
        "role": "user",
        "model_name": None,
        "prompt_tokens": None,
        "completion_tokens": None,
        "total_tokens": None,
        "message_created_at": now,
        "instructions": None,
        "active_role": "ANALYST",
        "content": "Why?",
        "steps": "[]",
        "attachments": json.dumps(files),
    }

    class Store:
        async def agent_conversation(self, thread_id: str) -> list[dict]:
            return [row]

    @asynccontextmanager
    async def store(owner_name: str):
        yield Store()

    monkeypatch.setattr(observability, "_store", store)
    trace = await observability.thread_trace(owner_name="rina", agent_id="a1", thread_id="t1")
    assert trace is not None
    sent = trace["turns"][0]["attachments"]
    assert sent == [
        {
            "name": "stores_q3.csv",
            "size_bytes": 219136,
            "media_type": "text/plain",
            "table_rows": 38,
        },
        {
            "name": "promo_banner.png",
            "size_bytes": 1258291,
            "media_type": "image/png",
            "width_pixels": 1600,
            "height_pixels": 900,
        },
        {"name": "odd.csv", "size_bytes": 4, "media_type": "text/plain"},
    ]
    assert "content" not in json.dumps(sent)
