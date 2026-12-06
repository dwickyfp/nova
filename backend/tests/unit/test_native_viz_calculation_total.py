"""D5 / D5b: the formula check reports a total beside its split preview.

Astro's draft names its scope, and a preview window narrows both.
"""

from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.modules.viz.calculation_drafts import _parse
from app.modules.viz.contracts.calculations import (
    CalculationCheck,
    CalculationDraft,
    CalculationResult,
)
from app.modules.viz.contracts.datasets import DatasetDefinition
from app.modules.viz.contracts.queries import DatasetQueryResult
from app.modules.viz.dataset_service import NativeDatasetService

DATASET = uuid4()


def _dataset() -> DatasetDefinition:
    return DatasetDefinition.model_validate(
        {
            "dataset_id": str(DATASET),
            "title": "Sales",
            "source": {
                "kind": "table",
                "catalog": "default_catalog",
                "database": "sales",
                "object_name": "orders",
                "physical_id": "t-1",
            },
            "schema_fingerprint": "a" * 64,
            "fields": [
                {
                    "field_id": "city",
                    "name": "city",
                    "source_column": "city",
                    "logical_type": "string",
                    "physical_type": "VARCHAR(30)",
                    "nullable": True,
                    "semantic_role": "dimension",
                }
            ],
        }
    )


def _result(rows: int) -> DatasetQueryResult:
    return DatasetQueryResult.model_validate(
        {
            "dataset_id": str(DATASET),
            "revision": 1,
            "truncated": False,
            "columns": [
                {"key": "m0", "name": "avg_basket", "logical_type": "decimal", "role": "measure"}
            ],
            "rows": [[{"type": "decimal", "value": "191280"}]] * rows,
        }
    )


def _service(queries: list) -> NativeDatasetService:
    service = object.__new__(NativeDatasetService)
    checked = SimpleNamespace(
        returns="Number",
        info=SimpleNamespace(level="aggregate", references=("net_revenue",), data_type="number"),
    )

    async def snapshot(*_args, **_kwargs):
        return {"definition": _dataset()}

    async def calculations(*_args, **_kwargs):
        return SimpleNamespace(check=lambda *_a, **_k: checked)

    async def admitted(_user, _identity, request, _draft):
        queries.append(request)
        return _result(3 if request.dimensions else 1)

    service._query_snapshot = snapshot  # type: ignore[method-assign]
    service._calculations = calculations  # type: ignore[method-assign]
    service._admitted_query = admitted  # type: ignore[method-assign]
    return service


def _check(**changes) -> CalculationCheck:
    return CalculationCheck.model_validate(
        {
            "revision": 1,
            "draft": True,
            "formula": "SUM([net_revenue])",
            "context": {"dashboard_id": str(uuid4()), "revision": 1},
            **changes,
        }
    )


@pytest.mark.asyncio
async def test_a_split_preview_also_reports_the_total_through_the_same_governed_query():
    queries: list = []
    result = await _service(queries).check_calculation(
        {"username": "alice"}, DATASET, _check(preview_by="city")
    )
    assert [len(item.dimensions) for item in queries] == [1, 0]
    total = queries[1]
    assert total.limit == 1 and total.sort == () and total.measures == queries[0].measures
    assert total.context == queries[0].context
    assert result.preview is not None and len(result.preview.rows) == 3
    assert result.total is not None and result.total.rows[0][0].value == "191280"


@pytest.mark.asyncio
async def test_an_unsplit_preview_is_already_the_total_and_runs_once():
    queries: list = []
    result = await _service(queries).check_calculation({"username": "alice"}, DATASET, _check())
    assert len(queries) == 1
    assert result.total is None
    assert "total" not in result.model_dump(mode="json")


def test_the_draft_keeps_a_short_scope_and_old_answers_still_parse():
    formula, notes, scope = _parse(
        '{"formula": "SUM([x])", "notes": ["a"], "scope": "  all\\n members "}'
    )
    assert (formula, notes, scope) == ("SUM([x])", ("a",), "all members")
    assert _parse('{"formula": "SUM([x])"}')[2] == ""
    assert _parse('{"formula": "SUM([x])", "scope": 7}')[2] == ""
    draft = CalculationDraft(formula="SUM([x])", check=CalculationResult(valid=True))
    assert "scope" not in draft.model_dump(mode="json")


@pytest.mark.asyncio
async def test_a_preview_window_narrows_the_preview_and_the_total_and_is_echoed():
    queries: list = []
    window = {"field_id": "order_date", "relative": {"unit": "day", "count": 30}}
    result = await _service(queries).check_calculation(
        {"username": "alice"}, DATASET, _check(preview_by="city", preview_window=window)
    )
    assert len(queries) == 2
    for request in queries:
        predicate = request.filters.expression
        assert predicate.op == "relative_date" and predicate.field.field_id == "order_date"
        assert predicate.field.dataset_id == DATASET and predicate.field.dataset_revision == 1
        assert (predicate.relative.unit, predicate.relative.count, predicate.relative.mode) == (
            "day",
            30,
            "rolling",
        )
    assert result.window is not None and result.window.relative.count == 30
    assert result.model_dump(mode="json")["window"]["field_id"] == "order_date"


@pytest.mark.asyncio
async def test_without_a_window_nothing_changes_on_the_wire():
    queries: list = []
    result = await _service(queries).check_calculation(
        {"username": "alice"}, DATASET, _check(preview_by="city")
    )
    assert all(request.filters is None for request in queries)
    assert "window" not in result.model_dump(mode="json")
    assert "preview_window" not in _check().model_dump(mode="json")
    with pytest.raises(ValueError):
        _check(
            preview_window={"field_id": "order_date", "relative": {"unit": "fortnight", "count": 1}}
        )


def test_a_draft_request_carries_the_preview_split_and_window_only_when_given():
    from app.modules.viz.contracts.calculations import CalculationDraftRequest

    base = {
        "revision": 1,
        "context": {"dashboard_id": str(uuid4()), "revision": 1},
        "description": "basket size",
    }
    assert set(CalculationDraftRequest.model_validate(base).model_dump(mode="json")) >= {
        "description"
    }
    assert "preview_window" not in CalculationDraftRequest.model_validate(base).model_dump(
        mode="json"
    )
    asked = CalculationDraftRequest.model_validate(
        {
            **base,
            "preview_by": "city",
            "preview_window": {"field_id": "order_date", "relative": {"unit": "day", "count": 30}},
        }
    )
    assert (
        asked.preview_by == "city"
        and asked.preview_window is not None
        and asked.preview_window.relative.count == 30
    )
