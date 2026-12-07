"""The editor's Row limit menu (100, 1,000, 10,000 or No limit) maps to max_rows.

"No limit" asks for the server ceiling, so the request model must accept exactly
that ceiling and refuse anything above it or below one row.
"""

import pytest
from pydantic import ValidationError

from app.modules.query.router import MAX_RESULT_ROWS, QueryRequest


def test_ceiling_is_ten_thousand_rows():
    assert MAX_RESULT_ROWS == 10_000


@pytest.mark.parametrize("rows", [1, 100, 1_000, 5_000, 10_000])
def test_menu_limits_are_accepted(rows):
    assert QueryRequest(sql="SELECT 1", max_rows=rows).max_rows == rows


@pytest.mark.parametrize("rows", [0, -1, 10_001, 1_000_000])
def test_limits_outside_the_range_are_refused(rows):
    with pytest.raises(ValidationError):
        QueryRequest(sql="SELECT 1", max_rows=rows)


def test_default_stays_for_existing_clients():
    assert QueryRequest(sql="SELECT 1").max_rows == 500
