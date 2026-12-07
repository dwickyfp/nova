
import pytest

from app.sql_frontend.binding.types import SqlType, UnknownType, parse_sql_type


@pytest.mark.parametrize("raw,bits", [
    ("tinyint(4)", 8), ("smallint(6)", 16), ("int(11)", 32),
    ("bigint(20)", 64), ("largeint(40)", 128), ("tinyint(1)", 8),
])
def test_integer_catalog_display_width_does_not_change_storage_type(raw, bits):
    assert parse_sql_type(raw) == SqlType("INTEGER", bits=bits)


@pytest.mark.parametrize("raw", ["int(0)", "int(256)", "int(11,2)", "int(-1)"])
def test_invalid_integer_width_is_not_treated_as_precision(raw):
    assert isinstance(parse_sql_type(raw), UnknownType)
