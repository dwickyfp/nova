"""Dashboard widget counts for Home pin captions ("14 widgets"), evaluated by real PG17."""

from __future__ import annotations

import json

import pytest

from app.modules.viz.documents import WIDGET_COUNT_SQL
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg

SCHEMA_3 = {"pages": [
    {"elements": [{"kind": "visual", "overrides": {"kind": "bar"}},
                  {"kind": "group", "children": [{"kind": "visual"}, {"kind": "text"}]},
                  {"kind": "filter"}]},
    {"elements": [{"kind": "visual"}]},
    {"elements": []},
]}
SCHEMA_2 = {"pages": [{"widgets": [{"widget_id": "a"}, {"widget_id": "b"}]}, {"widgets": []}]}


@pytest.mark.parametrize("definition, count", [
    (SCHEMA_3, 3), (SCHEMA_2, 2), ({"pages": [{"title": "Empty"}]}, 0),
])
async def test_visuals_are_counted_once_each(environment, definition, count):  # noqa: F811
    cursor = await environment.admin.execute(
        f"SELECT {WIDGET_COUNT_SQL} AS n FROM (SELECT %s::jsonb AS definition) v",
        (json.dumps(definition),))
    assert (await cursor.fetchall()) == [{"n": count}]
