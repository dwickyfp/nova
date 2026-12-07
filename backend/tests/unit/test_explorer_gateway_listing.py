"""The Explorer tree on the gateway lists empty catalogs and databases.

A LakeSpace (internal) catalog, and a database just made in it, hold no
table yet: the tree adds what ``SHOW DATABASES`` and ``SHOW SCHEMAS`` list
for the caller's role to what its readable tables name. A refused listing
hides, never fails the tree.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

from app.modules.explorer.repository import GatewayCallerMetadata


class FakeCursor:
    def __init__(self, session: FakeSession) -> None:
        self._session = session
        self._rows: list[dict[str, Any]] = []

    async def __aenter__(self) -> FakeCursor:
        return self

    async def __aexit__(self, *exc: Any) -> None:
        return None

    async def execute(self, sql: str) -> None:
        self._session.statements.append(sql)
        answer = self._session.answers.get(sql)
        if isinstance(answer, Exception):
            raise answer
        self._rows = [{"name": name} for name in answer or []]

    async def fetchall(self) -> list[dict[str, Any]]:
        return self._rows


class FakeSession:
    def __init__(self, tables: list[tuple[str, str, str]], answers: dict[str, Any]) -> None:
        self._listing = [
            SimpleNamespace(database=d, schema=s, name=t, table_type="TABLE")
            for d, s, t in tables
        ]
        self.answers = answers
        self.statements: list[str] = []

    async def _tables(self, *_args: Any) -> list[SimpleNamespace]:
        return self._listing

    def cursor(self, dicts: bool = False) -> FakeCursor:
        assert dicts, "SHOW rows are read by column"
        return FakeCursor(self)


def test_a_new_catalog_and_its_new_database_are_listed() -> None:
    session = FakeSession(
        [("lake", "public", "orders")],
        {
            "SHOW DATABASES": ["lake", "sales"],
            'SHOW SCHEMAS IN DATABASE "sales"': ["q1"],
            'SHOW SCHEMAS IN DATABASE "lake"': ["public", "information_schema", "staging"],
        },
    )
    metadata = GatewayCallerMetadata(session)

    catalogs = asyncio.run(metadata.catalogs())
    assert [c["name"] for c in catalogs] == ["lake", "sales"]
    assert asyncio.run(metadata.databases("sales")) == ["q1"]
    assert asyncio.run(metadata.databases("lake")) == ["public", "staging"]
    assert asyncio.run(metadata.relations("sales", "q1")) == {}


def test_a_refused_listing_leaves_what_the_tables_name() -> None:
    session = FakeSession(
        [("lake", "public", "orders")],
        {
            "SHOW DATABASES": RuntimeError("the gateway is draining"),
            'SHOW SCHEMAS IN DATABASE "lake"': RuntimeError("refused"),
        },
    )
    metadata = GatewayCallerMetadata(session)

    assert [c["name"] for c in asyncio.run(metadata.catalogs())] == ["lake"]
    assert asyncio.run(metadata.databases("lake")) == ["public"]


def test_a_catalog_name_is_quoted_in_the_listing() -> None:
    session = FakeSession([], {})
    asyncio.run(GatewayCallerMetadata(session).databases('we"ird'))
    assert session.statements == ['SHOW SCHEMAS IN DATABASE "we""ird"']
