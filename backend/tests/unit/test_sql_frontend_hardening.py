
import pytest

from app.sql_frontend.binding.types import (
    TypeCompatibility,
    TypeCompatibilityChecker,
    parse_sql_type,
)


@pytest.mark.parametrize(
    "raw,kind",
    [
        ("decimal128(38,9)", "DECIMAL"),
        ("varchar(64)", "VARCHAR"),
        ("ARRAY<MAP<VARCHAR(8),STRUCT<a:INT,b:ARRAY<DECIMAL(12,3)>>>>", "ARRAY"),
        ("futurevector(8)", "UNKNOWN"),
        ("decimal(2,4)", "UNKNOWN"),
    ],
)
def test_nested_types_keep_raw_engine_type(raw, kind):
    typ = parse_sql_type(raw)
    assert typ.kind == kind and typ.raw == raw


@pytest.mark.parametrize(
    "source,target,result",
    [
        ("INT", "BIGINT", "SAFE_WIDEN"),
        ("BIGINT", "INT", "LOSSY"),
        ("DECIMAL(12,3)", "DECIMAL(14,4)", "SAFE_WIDEN"),
        ("DECIMAL(12,3)", "DECIMAL(12,1)", "LOSSY"),
        ("ARRAY<INT>", "ARRAY<BIGINT>", "SAFE_WIDEN"),
        ("ARRAY<future>", "ARRAY<future>", "UNKNOWN"),
    ],
)
def test_schema_widening_is_distinct_from_casting(source, target, result):
    assert TypeCompatibilityChecker.compare(
        parse_sql_type(source), parse_sql_type(target)
    ) == getattr(TypeCompatibility, result)
    assert (
        TypeCompatibilityChecker.query_assignment(parse_sql_type("INT"), parse_sql_type("DOUBLE"))
        == TypeCompatibility.IMPLICIT_CAST
    )
    assert not TypeCompatibilityChecker.safe_schema_widen(
        parse_sql_type("INT"), parse_sql_type("DOUBLE")
    )
