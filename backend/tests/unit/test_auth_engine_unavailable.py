"""An unreachable engine is not a refusal.

Sign-in itself checks the user store (test_lakespace_sign_in covers a wrong
password against a store outage).
"""

from __future__ import annotations

import pytest

from app.core.exceptions import StarRocksError


@pytest.mark.parametrize(("error", "unavailable"), [
    (StarRocksError("Connection error: lost"), True),
    (StarRocksError("SQL error: (1203) x", engine_code=1203), True),
    (StarRocksError("SQL error: (1040) x", engine_code=1040), True),
    (StarRocksError("SQL error: (1142) denied", engine_code=1142), False),
    (StarRocksError("SQL error: (1064) syntax", engine_code=1064), False),
    (StarRocksError("SQL error: something"), False),
])
def test_engine_unavailable_is_connection_or_capacity_only(error, unavailable):
    assert error.engine_unavailable is unavailable
