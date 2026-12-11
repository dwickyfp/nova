"""A SQL dataset runs in the database its picker chose: a database, or a
`database.schema` pair whose schema is then the current one."""

from __future__ import annotations

import pytest

from app.modules.viz import dataset_service as module


class Session:
    def __init__(self):
        self.calls: list[tuple[str, str]] = []

    async def select_database(self, name):
        self.calls.append(("database", name))

    async def select_schema(self, name):
        self.calls.append(("schema", name))

    async def prepare_dataset(self, sql, specs):
        self.calls.append(("prepare", sql))
        return "prepared"


@pytest.mark.parametrize(("database", "selected"), [
    ("lake.sales", [("database", "lake"), ("schema", "sales")]),
    ("lake", [("database", "lake")]),
])
async def test_the_dataset_sql_runs_in_the_chosen_database_and_schema(
    monkeypatch, database, selected,
):
    session = Session()
    monkeypatch.setattr("app.modules.query.service.delegated_connection_for",
                        lambda username: session)
    assert await module._native_dataset({"username": "ana"}, "SELECT 1", database) == "prepared"
    assert session.calls == [*selected, ("prepare", "SELECT 1")]
