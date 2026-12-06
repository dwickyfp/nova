import csv
import io
import json

import pyarrow.parquet as pq
import pytest

from app.modules.monitoring.usage_export import export_usage


@pytest.mark.parametrize("file_format", ["csv", "json", "parquet"])
def test_usage_export_aggregates_specified_dimensions_without_content(file_format):
    event = {"at": "2026-11-30T06:12:11+00:00", "model": "=sensitive", "user_name": "rina",
             "content": "private body", "input_tokens": 3, "output_tokens": None, "total_tokens": 3}
    content, _ = export_usage([event, event], "hour", ["model"], file_format)
    if file_format == "csv":
        [row] = csv.DictReader(io.StringIO(content.decode()))
        assert row["model"] == "'=sensitive" and row["output_tokens"] == ""
    elif file_format == "json":
        [row] = json.loads(content)
    else:
        [row] = pq.read_table(io.BytesIO(content)).to_pylist()
    assert set(row) == {"period", "model", "activities", "input_tokens",
                        "output_tokens", "total_tokens"}
    assert row["period"] == "2026-11-30T06:00Z"
    assert int(row["activities"]) == 2 and int(row["total_tokens"]) == 6
