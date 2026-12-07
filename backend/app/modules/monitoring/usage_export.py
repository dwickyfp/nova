"""Encode a bounded usage snapshot using only the requested accounting columns."""

import csv
import io
import json
from typing import Literal

Format = Literal["csv", "json", "parquet"]
Dimension = Literal["model", "action", "person", "agent"]
Interval = Literal["day", "hour"]
_FIELDS = {"model": ("model",), "action": ("action",), "person": ("user_name", "active_role"),
           "agent": ("agent_id",)}
_COUNTS = ("activities", "input_tokens", "output_tokens", "total_tokens")


def export_usage(events: list[dict], interval: Interval, dimensions: list[Dimension],
                 file_format: Format) -> tuple[bytes, str]:
    fields = [field for dimension in dict.fromkeys(dimensions) for field in _FIELDS[dimension]]
    groups: dict[tuple, dict] = {}
    for event in events:
        period = event["at"][:10] if interval == "day" else event["at"][:13] + ":00Z"
        key = (period, *(event.get(field) for field in fields))
        row = groups.setdefault(key, dict(zip(["period", *fields], key, strict=True)))
        row["activities"] = row.get("activities", 0) + 1
        for field in _COUNTS[1:]:
            value = event[field]
            if value is not None:
                row[field] = (row.get(field) or 0) + value
            else:
                row.setdefault(field, None)
    rows = list(groups.values())
    columns = ["period", *fields, *_COUNTS]
    if file_format == "json":
        return json.dumps(rows, ensure_ascii=False).encode(), "application/json"
    if file_format == "parquet":
        import pyarrow as pa
        import pyarrow.parquet as pq

        schema = pa.schema([(field, pa.int64() if field in _COUNTS else pa.string())
                            for field in columns])
        buffer = io.BytesIO()
        pq.write_table(pa.Table.from_pylist(rows, schema=schema), buffer)
        return buffer.getvalue(), "application/vnd.apache.parquet"
    output = io.StringIO(newline="")
    writer = csv.writer(output)
    writer.writerow(columns)
    for row in rows:
        values = [row[field] for field in columns]
        writer.writerow(["'" + value if isinstance(value, str) and
                         value.lstrip().startswith(("=", "+", "-", "@")) else value
                         for value in values])
    return output.getvalue().encode(), "text/csv"
