"""Typed comparison helpers of the L3 SQL contract (native engine C1 S5)."""

from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal

from tests.integration.sql_contract import contracts
from tests.integration.sql_contract.contracts import AREAS, ERRORS, Predicate, describe, same


def test_same_compares_types_as_well_as_values() -> None:
    assert same([[Decimal("1.10")]], [[Decimal("1.10")]])
    assert not same([[Decimal("1.10")]], [[Decimal("1.1")]])
    assert not same([[1]], [[1.0]])
    assert not same([[1]], [[True]])
    assert not same([[0.3]], [[0.30000000000000004]])
    assert same([[None, "a"]], [(None, "a")])
    assert not same([[None]], [[0]])
    assert not same([[1], [2]], [[1]])
    assert same([[datetime(2026, 1, 1)]], [[datetime(2026, 1, 1)]])
    assert not same([[datetime(2026, 1, 1)]], [["2026-01-01 00:00:00"]])


def test_describe_names_value_and_type() -> None:
    assert describe([[Decimal("1.5"), None]]) == "[[Decimal('1.5'):Decimal, None:NoneType]]"


def test_day_accepts_dates_datetimes_and_text() -> None:
    assert contracts._day(date(2026, 2, 28)) == date(2026, 2, 28)
    assert contracts._day(datetime(2026, 2, 28, 1)) == date(2026, 2, 28)
    assert contracts._day("2026-02-28 00:00:00") == date(2026, 2, 28)
    assert contracts._day(5) is None


def test_division_predicate_rejects_floats_and_wrong_digits() -> None:
    check = contracts._three_digits_only
    assert check([[Decimal("0.333333")]])
    assert not check([[0.3333333]])
    assert not check([[Decimal("0.3334")]])
    assert not check([[Decimal("1.333")]])


def test_contract_ids_are_unique_and_areas_are_covered() -> None:
    ids = [c.contract_id for area in AREAS.values() for c in area] + [
        c.contract_id for c in ERRORS
    ]
    assert len(ids) == len(set(ids))
    assert set(AREAS) == {"decimal", "integer", "temporal", "nulls"}
    assert any(isinstance(c.expected, Predicate) for c in AREAS["decimal"])
