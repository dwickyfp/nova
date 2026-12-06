"""Dashboard bookmarks, toggle buttons and personal favorites (LakeSpace D1, D17).

Bookmarks live in the dashboard document; an empty list is left unwritten so
every stored revision dumps byte for byte. Favorites are personal preferences
read and written as the signed-in user.
"""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import psycopg
import pytest
from pydantic import ValidationError

from app.core.exceptions import LakeSpaceException
from app.modules.viz import favorites
from app.modules.viz.canvas import dashboard_definition
from app.modules.viz.contracts.commands import Operation
from app.modules.viz.contracts.dashboards import DashboardDefinition
from app.modules.viz.documents import parse_document
from app.modules.viz.operations import apply_operation
from tests.unit.test_native_viz_contracts import DATASET, PAGE, WIDGET_A, dashboard

GOLDEN = (
    Path(__file__).resolve().parents[1] / "fixtures" / "viz_dashboards_v3" / "view-bookmarks.json"
)


def ident() -> str:
    return str(uuid4())


def apply(document: DashboardDefinition, changes: list[dict[str, Any]]) -> DashboardDefinition:
    return apply_operation(
        document,
        Operation.model_validate(
            {"operation_id": ident(), "expected_revision": 1, "changes": changes}
        ),
    )


def region_filter() -> dict[str, Any]:
    return {
        "filter_id": ident(),
        "title": "Region",
        "kind": "single_value",
        "field": {"dataset_id": DATASET, "dataset_revision": 1, "field_id": "region"},
        "scope": {"kind": "global"},
    }


def base() -> DashboardDefinition:
    document = dashboard_definition(dashboard())
    return apply(document, [{"op": "filters.replace", "filters": [region_filter()]}])


def bookmark(document: DashboardDefinition, **extra: Any) -> dict[str, Any]:
    filter_id = str(document.filters[0].filter_id)
    return {
        "bookmark_id": ident(),
        "name": "Revenue view",
        "page_id": PAGE,
        "filters": [{"filter_id": filter_id, "values": [{"type": "string", "value": "West"}]}],
        "hidden": [WIDGET_A],
        **extra,
    }


def button(*bookmark_ids: str) -> dict[str, Any]:
    return {
        "kind": "button",
        "element_id": ident(),
        "name": "Toggle",
        "geometry": {"x": 0, "y": 0, "w": 240, "h": 32},
        "states": [
            {"label": f"State {index}", "bookmark_id": item}
            for index, item in enumerate(bookmark_ids)
        ],
    }


def test_documents_without_bookmarks_dump_without_the_field():
    document = base()
    assert "bookmarks" not in document.model_dump(mode="json")


def test_the_bookmarks_golden_reads_back_as_itself():
    stored = json.loads(GOLDEN.read_text())
    document = parse_document("dashboard", stored)
    assert json.loads(json.dumps(document.model_dump(mode="json"), sort_keys=True)) == stored
    assert [item.name for item in document.bookmarks] == ["Revenue view", "Refund view"]
    toggle = next(item for item in document.pages[0].elements if item.kind == "button")
    assert [state.label for state in toggle.states] == ["Revenue", "Refunds"]


def test_bookmarks_replace_sets_and_undoes_bookmarks():
    document = base()
    saved = apply(document, [{"op": "bookmarks.replace", "bookmarks": [bookmark(document)]}])
    assert saved.bookmarks[0].name == "Revenue view"
    assert saved.bookmarks[0].filters[0].values[0].value == "West"
    cleared = apply(saved, [{"op": "bookmarks.replace", "bookmarks": []}])
    assert cleared.model_dump(mode="json") == document.model_dump(mode="json")


@pytest.mark.parametrize(
    "change",
    [
        {"page_id": ident()},
        {"hidden": [ident()]},
        {"filters": [{"filter_id": ident(), "values": []}]},
    ],
)
def test_bookmarks_refuse_unknown_pages_filters_and_items(change):
    document = base()
    stored = {**document.model_dump(mode="json"), "bookmarks": [bookmark(document, **change)]}
    with pytest.raises(ValidationError, match="unknown"):
        DashboardDefinition.model_validate(stored)
    # Through an operation, a reference another editor just removed is dropped instead.
    kept = apply(
        document, [{"op": "bookmarks.replace", "bookmarks": [bookmark(document, **change)]}]
    )
    dumped = json.dumps(kept.model_dump(mode="json"))
    for value in change.values():
        missing = (
            value
            if isinstance(value, str)
            else value[0]
            if isinstance(value[0], str)
            else value[0]["filter_id"]
        )
        assert missing not in dumped


def test_bookmarks_capture_only_what_their_switches_allow():
    document = base()
    with pytest.raises(ValidationError, match="captures data"):
        apply(
            document, [{"op": "bookmarks.replace", "bookmarks": [bookmark(document, data=False)]}]
        )
    with pytest.raises(ValidationError, match="captures display"):
        apply(
            document,
            [{"op": "bookmarks.replace", "bookmarks": [bookmark(document, display=False)]}],
        )
    one = bookmark(document)
    with pytest.raises(ValidationError, match="unique|once"):
        apply(document, [{"op": "bookmarks.replace", "bookmarks": [one, {**one, "name": "Copy"}]}])


def test_removing_what_a_bookmark_names_trims_the_bookmark():
    document = base()
    saved = apply(document, [{"op": "bookmarks.replace", "bookmarks": [bookmark(document)]}])
    trimmed = apply(
        saved,
        [
            {"op": "elements.remove", "page_id": PAGE, "element_ids": [WIDGET_A]},
            {"op": "filters.replace", "filters": []},
        ],
    )
    assert trimmed.bookmarks[0].hidden == () and trimmed.bookmarks[0].filters == ()
    assert trimmed.bookmarks[0].page_id is not None


def test_toggle_buttons_point_at_known_bookmarks_and_update_their_states():
    document = base()
    first, second = bookmark(document, name="Revenue view"), bookmark(document, name="Refund view")
    saved = apply(document, [{"op": "bookmarks.replace", "bookmarks": [first, second]}])
    toggle = button(first["bookmark_id"], second["bookmark_id"])
    added = apply(saved, [{"op": "elements.add", "page_id": PAGE, "elements": [toggle]}])
    changed = apply(
        added,
        [
            {
                "op": "elements.update",
                "page_id": PAGE,
                "updates": [
                    {
                        "element_id": toggle["element_id"],
                        "set": {
                            "states": [
                                {
                                    "label": "Revenue",
                                    "bookmark_id": first["bookmark_id"],
                                    "icon": "receipt",
                                }
                            ],
                            "tooltip": "Switch views",
                            "selected_fill": "brand",
                            "selected_text": "card",
                        },
                    }
                ],
            }
        ],
    )
    element = next(
        item for item in changed.pages[0].elements if str(item.element_id) == toggle["element_id"]
    )
    assert (len(element.states), element.tooltip, element.selected_fill) == (
        1,
        "Switch views",
        "brand",
    )
    with pytest.raises((ValidationError, ValueError), match="unknown bookmark"):
        apply(saved, [{"op": "elements.add", "page_id": PAGE, "elements": [button(ident())]}])
    with pytest.raises(ValidationError, match="different bookmark"):
        apply(
            saved,
            [
                {
                    "op": "elements.add",
                    "page_id": PAGE,
                    "elements": [button(first["bookmark_id"], first["bookmark_id"])],
                }
            ],
        )
    with pytest.raises((ValidationError, ValueError), match="unknown bookmark"):
        apply(added, [{"op": "bookmarks.replace", "bookmarks": [second]}])


# ── Favorites: personal, idempotent, and refused clearly until the key is allowed ──


class Store:
    def __init__(self) -> None:
        self.value: str | None = None
        self.error: Exception | None = None

    async def read(self, actor: Any, principal: Any, key: str) -> str | None:
        assert key == favorites.FAVORITES_KEY
        return self.value

    async def write(self, actor: Any, principal: Any, values: dict[str, Any]) -> None:
        if self.error:
            raise self.error
        self.value = values[favorites.FAVORITES_KEY]


@pytest.fixture
def store(monkeypatch):
    holder = Store()
    monkeypatch.setattr(favorites, "actor_for", lambda user: SimpleNamespace(principal="alice"))
    monkeypatch.setattr(favorites, "read_value", holder.read)
    monkeypatch.setattr(favorites, "write_values", holder.write)
    return holder


USER = {"username": "alice"}


async def test_favorites_read_tolerates_bad_values_and_duplicates(store):
    store.value = "not json"
    assert (await favorites.favorites(USER)).dashboard_ids == ()
    store.value = json.dumps({"not": "a list"})
    assert (await favorites.favorites(USER)).dashboard_ids == ()
    one = ident()
    store.value = json.dumps([one, one, "nonsense", 3])
    assert [str(item) for item in (await favorites.favorites(USER)).dashboard_ids] == [one]


async def test_favorites_toggle_is_idempotent_and_newest_first(store):
    first, second = uuid4(), uuid4()
    await favorites.set_favorite(USER, first, True)
    await favorites.set_favorite(USER, second, True)
    await favorites.set_favorite(USER, second, True)
    assert (await favorites.favorites(USER)).dashboard_ids == (second, first)
    await favorites.set_favorite(USER, second, False)
    await favorites.set_favorite(USER, second, False)
    assert (await favorites.favorites(USER)).dashboard_ids == (first,)
    await favorites.set_favorite(USER, first, False)
    assert store.value is None


async def test_favorites_are_capped(store):
    store.value = json.dumps([ident() for _ in range(favorites.MAX_FAVORITES)])
    with pytest.raises(LakeSpaceException) as refused:
        await favorites.set_favorite(USER, uuid4(), True)
    assert refused.value.status_code == 422


async def test_an_unreviewed_preference_key_is_a_clear_503(store):
    store.error = psycopg.errors.InsufficientPrivilege("new row violates row-level security policy")
    with pytest.raises(LakeSpaceException) as refused:
        await favorites.set_favorite(USER, uuid4(), True)
    assert refused.value.status_code == 503
    assert "administrator" in str(refused.value)


def test_the_favorites_route_is_matched_before_the_collection_route():
    from app.modules.viz.router import router

    paths = [getattr(route, "path", "") for route in router.routes]
    favorites_at = next(
        index for index, path in enumerate(paths) if path.endswith("/favorites/dashboards")
    )
    collection_at = next(
        index for index, path in enumerate(paths) if path.endswith("/{collection}")
    )
    assert favorites_at < collection_at
