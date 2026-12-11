"""Command menu search (frame 80): governed tables and the caller's own files."""

from __future__ import annotations

import pytest

from app.modules.search import service as search
from tests.unit.test_catalog_metadata import ADMIN, ANALYST, _service, audits, engine  # noqa: F401

FILES = {
    "alice": [
        {"id": "f1", "name": "orders_by_region.sql", "path": "/orders_by_region.sql",
         "entry_type": "file"},
        {"id": "f2", "name": "orders", "path": "/orders", "entry_type": "folder"},
        {"id": "f3", "name": "churn.ipynb", "path": "/churn.ipynb", "entry_type": "file"},
    ],
    "lakespace_admin": [
        {"id": "f9", "name": "payroll_orders_review.sql", "path": "/payroll_orders_review.sql",
         "entry_type": "file"},
    ],
}


@pytest.fixture
def stores(engine, audits, monkeypatch):  # noqa: F811
    asked: list[str] = []

    async def list_entries(username: str) -> list[dict]:
        asked.append(username)
        return FILES.get(username, [])

    monkeypatch.setattr(search, "governance_service", _service())
    monkeypatch.setattr(search.workspace_service, "list_entries", list_entries)
    return asked


async def test_finds_tables_the_role_lists_and_the_callers_own_files(stores):
    result = await search.search(ANALYST, "orders")
    assert [(t.label, t.kind) for t in result.tables] == [("sales.orders", "table")]
    assert [f.name for f in result.files] == ["orders_by_region.sql"]
    assert stores == ["alice"]


async def test_a_caller_never_sees_tables_or_files_they_cannot_open(stores):
    # hr.payroll is listed only for ACCOUNTADMIN; the administrator's file is theirs alone.
    analyst = await search.search(ANALYST, "payroll")
    assert analyst.tables == [] and analyst.files == []
    admin = await search.search(ADMIN, "payroll")
    assert [t.label for t in admin.tables] == ["hr.payroll"]
    assert [f.name for f in admin.files] == ["payroll_orders_review.sql"]


async def test_other_catalogs_are_named_in_full_and_short_terms_search_nothing(stores):
    assert [t.label for t in (await search.search(ADMIN, "events")).tables] == ["lake.web.events"]
    stores.clear()
    empty = await search.search(ADMIN, "o")
    assert empty.tables == [] and empty.files == [] and stores == []


async def test_a_failing_source_leaves_the_other_answering(stores, monkeypatch):
    async def broken(username: str) -> list[dict]:
        raise RuntimeError("store down")

    monkeypatch.setattr(search.workspace_service, "list_entries", broken)
    result = await search.search(ANALYST, "orders")
    assert [t.label for t in result.tables] == ["sales.orders"] and result.files == []
