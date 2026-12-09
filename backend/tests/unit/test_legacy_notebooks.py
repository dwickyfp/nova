"""Notebooks saved before the rename open as LakeSpace notebooks (rebrand R8b)."""

from __future__ import annotations

import json

from app.modules.notebooks import legacy_notebooks
from app.modules.notebooks.document import parse_ipynb, to_ipynb

OLD = legacy_notebooks.LEGACY_KEY


def _saved_before_the_rename() -> str:
    return json.dumps({
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": {OLD: {"revision": 7, "database": "sales"}, "kernelspec": {"name": "x"}},
        "cells": [
            {"cell_type": "code", "id": "c1", "source": "SELECT 1",
             "metadata": {OLD: {"kind": "sql", "name": "one",
                                "engine": legacy_notebooks.LEGACY_ENGINE}, "tags": ["a"]},
             "outputs": [], "execution_count": None},
        ],
    })


def test_a_notebook_saved_before_the_rename_reads_with_the_current_names():
    document = parse_ipynb(_saved_before_the_rename())

    assert document.revision == 7 and document.database == "sales"
    (cell,) = document.cells
    assert (cell.kind, cell.name, cell.engine) == ("sql", "one", "lakespace")
    assert cell.extra_metadata == {"tags": ["a"]}
    assert OLD not in document.extra_metadata


def test_saving_it_again_writes_only_the_current_names():
    text = to_ipynb(parse_ipynb(_saved_before_the_rename()))
    saved = json.loads(text)

    assert OLD not in saved["metadata"] and OLD not in saved["cells"][0]["metadata"]
    assert saved["metadata"]["lakespace"]["revision"] == 7
    assert saved["cells"][0]["metadata"]["lakespace"]["engine"] == "lakespace"


def test_the_current_key_wins_when_a_file_carries_both():
    raw = json.loads(_saved_before_the_rename())
    raw["metadata"]["lakespace"] = {"revision": 9}
    assert parse_ipynb(json.dumps(raw)).revision == 9
