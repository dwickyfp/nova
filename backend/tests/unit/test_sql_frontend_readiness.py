
import pytest

from app.sql_frontend.binding.types import (
    TypeCompatibility,
    TypeCompatibilityChecker,
    parse_sql_type,
)


@pytest.mark.parametrize(
    "source,target,result",
    [
        ("MAP<INT,INT>", "MAP<INT,BIGINT>", "SAFE_WIDEN"),
        ("MAP<INT,INT>", "MAP<BIGINT,INT>", "UNKNOWN"),
        ("STRUCT<id INT, label VARCHAR(8)>", "STRUCT<id BIGINT,label VARCHAR(32)>", "SAFE_WIDEN"),
        ("STRUCT<id INT>", "STRUCT<other INT>", "INCOMPATIBLE"),
        ("DATETIME", "VARCHAR(20)", "INCOMPATIBLE"),
        ("BOOLEAN", "BOOLEAN", "EXACT"),
    ],
)
def test_struct_map_and_non_numeric_compatibility(source, target, result):
    assert TypeCompatibilityChecker.compare(
        parse_sql_type(source), parse_sql_type(target)
    ) == getattr(TypeCompatibility, result)
