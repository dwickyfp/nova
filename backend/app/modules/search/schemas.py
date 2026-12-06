from __future__ import annotations

from pydantic import BaseModel


class TableResult(BaseModel):
    catalog: str
    database: str
    name: str
    #: ``table``, ``view`` or ``materialized_view``.
    kind: str
    #: ``sales_db.orders`` for the default catalog, ``lake.sales.orders`` otherwise.
    label: str


class FileResult(BaseModel):
    id: str
    name: str
    path: str


class SearchResults(BaseModel):
    query: str
    tables: list[TableResult]
    files: list[FileResult]


class SuggestedQuestion(BaseModel):
    question: str
    #: The Semantic View the question was verified on, e.g. ``sales_semantic``.
    view: str
    #: The metric it asks about, e.g. ``refunds``; empty when the plan names none.
    metric: str


class SuggestedQuestions(BaseModel):
    questions: list[SuggestedQuestion]
