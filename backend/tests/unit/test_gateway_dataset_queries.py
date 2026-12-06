from datetime import UTC, datetime
from decimal import Decimal

import pytest

from app.modules.viz.rebind_review import approval_indices, propose_fields
from app.sql_frontend.engine.dataset import DatasetQuery, arrow_arguments, declarations
from app.sql_frontend.errors import SemanticError
from app.sql_frontend.parameters import BoundParameters, ParameterSpec
from tests.unit.test_native_viz_bindings import dataset


def test_dataset_bind_preserves_types_lists_and_null_without_sending_values_in_description():
    specs = (
        ParameterSpec("numbers", "decimal", multiple=True, precision=8, scale=2),
        ParameterSpec("city", "string", nullable=True),
        ParameterSpec("instant", "timestamp"),
    )
    bound = BoundParameters(
        specs,
        (
            ("numbers", (Decimal("1.30"), Decimal("9.10"))),
            ("city", None),
            ("instant", datetime(2026, 1, 1, tzinfo=UTC)),
        ),
    )
    params = declarations(specs, bound)
    assert params[0]["list_length"] == 2
    assert "1.30" not in str(params)
    query = DatasetQuery(
        "select",
        "select",
        "a" * 64,
        (),
        (),
        (("instant", 0), ("numbers", 1), ("city", 0), ("numbers", 0), ("numbers", 0)),
    )
    batch = arrow_arguments(query, bound, "Asia/Jakarta")
    assert batch.to_pylist() == [
        {
            "1": datetime(2026, 1, 1, 7),
            "2": Decimal("9.10"),
            "3": None,
            "4": Decimal("1.30"),
            "5": Decimal("1.30"),
        }
    ]
    bad = DatasetQuery("select", "select", "a" * 64, (), (), (("numbers", 2),))
    with pytest.raises(SemanticError):
        arrow_arguments(bad, bound, "UTC")


def test_only_exact_field_mapping_is_bulk_approved():
    previous = dataset().fields
    target = (
        previous[0].model_copy(update={"field_id": "new-region"}),
        previous[2],
        previous[1],
        previous[3].model_copy(update={"physical_type": "INT"}),
    )
    matches = propose_fields(previous, target)
    assert approval_indices(matches, None) == [0]
    assert approval_indices(matches, 2) == [2]
    more = propose_fields(previous[:1], previous[1:])
    assert approval_indices(more, None) == []
    assert more[0].proposed is None
    assert all(m.previous is None for m in more[1:])
    with pytest.raises(ValueError):
        approval_indices(matches, 99)
