"""Aggregate planning: quoted identifiers, typed bound values, exact output types."""

from datetime import UTC, date, datetime
from uuid import UUID

import pytest
from pydantic import ValidationError

from app.modules.viz.aggregate import plan_aggregate, relative_bounds
from app.modules.viz.contracts.datasets import DatasetField
from app.modules.viz.contracts.filters import FilterTree, RelativeWindow
from app.modules.viz.contracts.queries import DatasetQueryRequest
from app.sql_frontend.errors import SemanticError

DATASET = UUID("aaaaaaaa-0000-4000-8000-000000000001")


def field(field_id, column, logical, physical, role="dimension", timezone=None):
    return DatasetField(field_id=field_id, name=column.title(), source_column=column,
                        logical_type=logical, physical_type=physical, semantic_role=role,
                        nullable=True, timezone=timezone)


FIELDS = (
    field("f_city", "city", "string", "VARCHAR(32)"),
    field("f_amount", "amount", "decimal", "DECIMAL(18,2)", "measure"),
    field("f_qty", "qty", "integer", "BIGINT", "measure"),
    field("f_day", "sale_day", "date", "DATE"),
    field("f_at", "sold`at", "timestamp", "DATETIME", timezone="Asia/Jakarta"),
    field("f_ratio", "ratio", "float", "DOUBLE", "measure"),
)


def predicate(field_id, op, *values, **extra):
    return {"type": "predicate", "op": op, "values": list(values), **extra,
            "field": {"dataset_id": str(DATASET), "dataset_revision": 3, "field_id": field_id}}


def request(**values):
    return DatasetQueryRequest(revision=3, **values)


def plan(req, now=None):
    return plan_aggregate("SELECT * FROM sales", FIELDS, req, dataset_id=str(DATASET),
                          reserved_parameters={"lakespace_q0"}, now=now)


def test_relative_windows_are_half_open_calendar_ranges():
    now = datetime(2024, 3, 1, 1, 0, tzinfo=UTC)  # already 1 March in Jakarta
    zone = "Asia/Jakarta"
    assert relative_bounds(RelativeWindow(unit="month", mode="previous", timezone=zone), now) == (
        date(2024, 2, 1), date(2024, 3, 1))
    assert relative_bounds(RelativeWindow(unit="day", count=7, timezone=zone), now) == (
        date(2024, 2, 24), date(2024, 3, 2))
    assert relative_bounds(RelativeWindow(unit="year", mode="to_date", timezone=zone), now) == (
        date(2024, 1, 1), date(2024, 3, 2))
    assert relative_bounds(RelativeWindow(unit="quarter", mode="previous",
                                          fiscal_start_month=4, timezone=zone), now) == (
        date(2023, 10, 1), date(2024, 1, 1))
    sunday_week = RelativeWindow(unit="week", mode="to_date", week_start="sunday", timezone=zone)
    assert relative_bounds(sunday_week, now) == (date(2024, 2, 25), date(2024, 3, 2))
    result = plan(request(measures=[{"aggregation": "count"}], filters=FilterTree(
        expression=predicate("f_at", "relative_date",
                             relative={"unit": "month", "mode": "previous", "timezone": zone}))),
        now=now)
    assert "(`sold``at` >= :lakespace_q0_ AND `sold``at` < :lakespace_q1)" in result.sql
    start = dict(result.values)["lakespace_q0_"]
    assert start.isoformat() == "2024-02-01T00:00:00+07:00"


@pytest.mark.parametrize(("measure", "message"), [
    ({"field_id": "f_city", "aggregation": "sum"}, "numeric"),
    ({"field_id": "missing", "aggregation": "count"}, "unknown field"),
])
def test_invalid_measures_are_refused(measure, message):
    with pytest.raises(SemanticError, match=message):
        plan(request(measures=[measure]))


@pytest.mark.parametrize("bad", [
    predicate("f_city", "eq", {"type": "integer", "value": "1"}),
    predicate("f_amount", "like_literal", {"type": "string", "value": "1"}),
    predicate("f_city", "eq", {"type": "string", "value": "x"}, stage="aggregate"),
    {**predicate("f_city", "eq", {"type": "string", "value": "x"}),
     "field": {"dataset_id": str(DATASET), "dataset_revision": 2, "field_id": "f_city"}},
])
def test_mismatched_filters_are_refused(bad):
    with pytest.raises(SemanticError):
        plan(request(measures=[{"aggregation": "count"}], filters=FilterTree(expression=bad)))


def test_request_shape_validation():
    with pytest.raises(ValidationError):
        DatasetQueryRequest(revision=1)
    with pytest.raises(ValidationError):
        DatasetQueryRequest(revision=1, measures=[{"aggregation": "sum"}])
    with pytest.raises(ValidationError):
        DatasetQueryRequest(revision=1, dimensions=[{"field_id": "a"}], sort=[{"column": "m0"}])
    with pytest.raises(SemanticError, match="date grain"):
        plan(request(dimensions=[{"field_id": "f_city", "date_grain": "day"}]))


def test_distinct_values_for_filter_options():
    result = plan(request(dimensions=[{"field_id": "f_city"}], limit=200))
    assert result.sql.endswith("GROUP BY `city`\nORDER BY `d0` ASC\nLIMIT 201")


def test_date_bounds_on_timestamps_use_the_fields_own_midnight():
    tree = FilterTree(expression={"type": "and", "children": [
        predicate("f_at", "gte", {"type": "date", "value": "2024-02-01"}),
        predicate("f_at", "lt", {"type": "date", "value": "2024-03-01"}),
    ]})
    result = plan(request(measures=[{"aggregation": "count"}], filters=tree))
    assert "(`sold``at` >= :lakespace_q0_)" in result.sql
    assert "(`sold``at` < :lakespace_q1)" in result.sql
    values = dict(result.values)
    assert values["lakespace_q0_"].isoformat() == "2024-02-01T00:00:00+07:00"
    assert values["lakespace_q1"].isoformat() == "2024-03-01T00:00:00+07:00"
    assert [spec.type for spec in result.specs] == ["timestamp", "timestamp"]


def test_only_a_measure_filter_has_no_where_and_ranges_work():
    result = plan(
        request(
            dimensions=[{"field_id": "f_city"}],
            measures=[{"field_id": "f_qty", "aggregation": "count"}],
            filters=FilterTree(
                expression=predicate(
                    "f_qty",
                    "between",
                    {"type": "integer", "value": "2"},
                    {"type": "integer", "value": "9"},
                    stage="aggregate",
                )
            ),
        )
    )
    assert "WHERE" not in result.sql
    assert "HAVING (COUNT(`qty`) BETWEEN :lakespace_q0_ AND :lakespace_q1)" in result.sql


@pytest.mark.parametrize(
    ("expression", "measures", "message"),
    [
        # A measure filter for a field the query does not show.
        (
            predicate("f_amount", "gt", {"type": "decimal", "value": "1"}, stage="aggregate"),
            [{"field_id": "f_qty", "aggregation": "sum"}],
            "measure shown in the query",
        ),
        # The same field with two aggregations: which total is meant is unclear.
        (
            predicate("f_amount", "gt", {"type": "decimal", "value": "1"}, stage="aggregate"),
            [
                {"field_id": "f_amount", "aggregation": "sum"},
                {"field_id": "f_amount", "aggregation": "avg"},
            ],
            "more than one aggregation",
        ),
        # Text totals (MIN of a name) cannot be compared as numbers.
        (
            predicate("f_city", "eq", {"type": "string", "value": "x"}, stage="aggregate"),
            [{"field_id": "f_city", "aggregation": "max"}],
            "numeric totals",
        ),
        # Row and total filters joined by OR have no single stage to run in.
        (
            {
                "type": "or",
                "children": [
                    predicate("f_city", "eq", {"type": "string", "value": "x"}),
                    predicate(
                        "f_amount", "gt", {"type": "decimal", "value": "1"}, stage="aggregate"
                    ),
                ],
            },
            [{"field_id": "f_amount", "aggregation": "sum"}],
            "OR or NOT",
        ),
        (
            predicate(
                "f_amount", "like_literal", {"type": "string", "value": "1"}, stage="aggregate"
            ),
            [{"field_id": "f_amount", "aggregation": "sum"}],
            "compared",
        ),
        (
            predicate("f_amount", "gt", {"type": "decimal", "value": "1"}, stage="post_aggregate"),
            [{"field_id": "f_amount", "aggregation": "sum"}],
            "calculated results",
        ),
    ],
)
def test_measure_filters_that_cannot_run_are_refused(expression, measures, message):
    with pytest.raises(SemanticError, match=message):
        plan(
            request(
                dimensions=[{"field_id": "f_city"}],
                measures=measures,
                filters=FilterTree(expression=expression),
            )
        )
