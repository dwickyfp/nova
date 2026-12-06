"""Query Autopilot evidence in the LakeSpace dialect (W5 R1).

What: on the LakeSpace gateway (``LAKESPACE_ENGINE=nova``) Autopilot reads
the same three things it reads from StarRocks, with gateway statements:

- the plan of a replay sample: ``EXPLAIN <query>``, whose ``logical_plan`` row
  is the optimized plan without the role's policy expressions;
- the measured statistics of one executed statement:
  ``DESCRIBE QUERY '<query id>'`` (rows scanned, rows produced, data read,
  peak memory and CPU time). Rows scanned against rows produced is the scan
  amplification Autopilot detects. The gateway shows a statement only to its own user, so the
  owner's statements are read in the owner's session or the Autopilot
  service session acting as the owner;
- the health of an enrolled table: ``SHOW TABLE HEALTH IN SCHEMA d.s``, the
  table's files, snapshots and the maintenance the gateway recommends.

The gateway has no query profile text, ``ANALYZE PROFILE``, engine logs,
resource-group metrics or ``SHOW STATS META``; that evidence is recorded as
unsupported and no statement is sent for it.

How: these helpers write the statements and summarize their rows. They never
open a session; the evidence collector runs each statement through the
caller's session or the job's service session.
"""

from __future__ import annotations

import re
from typing import Any
from uuid import UUID

from app.modules.intelligence.gateway_store import identifier

#: The gateway's maintenance recommendations that compact a table's files.
COMPACTION = frozenset({"OPTIMIZE", "REWRITE DELETE FILES"})

_LINE = re.compile(r"^(?P<indent> *)(?P<operator>[A-Za-z][A-Za-z0-9_]*)(?::\s*(?P<rest>.*))?$")


def on_gateway() -> bool:
    """Whether Autopilot's engine is the LakeSpace gateway."""
    from app.sql_frontend.engine import current_engine

    return current_engine().name == "nova"


def explain(sample: str) -> str:
    """The gateway plan statement for a replay sample."""
    return "EXPLAIN " + sample


def describe_query(query_id: str) -> str:
    """The gateway statement that reads one statement's record."""
    return f"DESCRIBE QUERY '{UUID(query_id)}'"


def table_parts(table: str, database: str) -> tuple[str, str, str]:
    """``(database, schema, table)`` of an enrolled table name.

    A gateway table is ``database.schema.table``; a two-part name is in the
    enrollment's database. A one-part name has no schema and is refused.
    """
    parts = [part.strip('`"') for part in table.split(".")]
    if len(parts) == 2:
        parts.insert(0, database)
    if len(parts) != 3 or not all(parts):
        raise ValueError("gateway_table_requires_schema")
    return parts[0], parts[1], parts[2]


def table_health(table: str, database: str) -> str:
    """``SHOW TABLE HEALTH`` for the schema that holds ``table``."""
    db, schema, _ = table_parts(table, database)
    return f"SHOW TABLE HEALTH IN SCHEMA {identifier(db)}.{identifier(schema)}"


def relation(table: str, database: str) -> str:
    """An enrolled table as a quoted gateway name."""
    return ".".join(identifier(part) for part in table_parts(table, database))


def plan_summary(columns: list[str], rows: list) -> dict:
    """Operators of the ``logical_plan`` row, in plan order, with their depth.

    The hash covers operators, depth and scanned tables, so it changes when
    the plan's shape changes and not when only an expression's text does.
    """
    from app.modules.query_autopilot.models import digest

    index = {name.lower(): i for i, name in enumerate(columns)}
    if "plan_type" not in index or "plan" not in index:
        raise ValueError("gateway_plan_columns_missing")
    text = "\n".join(
        str(row[index["plan"]]) for row in rows if row[index["plan_type"]] == "logical_plan"
    )
    operators: list[dict[str, Any]] = []
    for line in text.splitlines():
        match = _LINE.match(line.rstrip())
        if not match:
            continue
        attributes: dict[str, str] = {}
        rest = match.group("rest") or ""
        if match.group("operator") == "TableScan" and rest:
            attributes["table"] = rest.split()[0].rstrip(",")
        operators.append(
            {
                "ordinal": len(operators),
                "node_id": len(operators),
                "depth": len(match.group("indent")) // 2,
                "operator": match.group("operator"),
                "estimates": {},
                "attributes": attributes,
            }
        )
    if not operators:
        raise ValueError("evidence_not_retained_by_engine")
    policies = sum(1 for row in rows if row[index["plan_type"]] == "lakespace_policy")
    return {
        "operators": operators,
        "governed_tables": policies,
        "hash": digest([{k: v for k, v in op.items() if k != "estimates"} for op in operators]),
    }


def query_summary(columns: list[str], rows: list, query_id: str) -> dict:
    """The measured numbers of one ``DESCRIBE QUERY`` row; no statement text."""
    if len(rows) != 1:
        raise ValueError("evidence_not_retained_by_engine")
    data = dict(zip((c.lower() for c in columns), rows[0], strict=True))
    if str(data.get("query_id")) != str(UUID(query_id)):
        raise ValueError("gateway_query_mismatch")

    def number(key: str) -> int | None:
        value = data.get(key)
        return int(value) if type(value) is int or (
            isinstance(value, float) and value.is_integer()
        ) else None

    facts: dict[str, int] = {}
    if (cpu := number("cpu_time_ms")) is not None:
        facts["cpu_ms"] = cpu
    scanned, produced = number("rows_scanned"), number("rows_produced")
    # Scan amplification compares the two counts of the same execution; a
    # record written before rows produced were counted gives neither.
    if scanned is not None and produced is not None:
        facts["scanned_rows"] = scanned
        facts["output_rows"] = produced
    return {
        "facts": facts,
        "state": data.get("state"),
        "error_code": data.get("error_code"),
        "measured": {
            key: value
            for key in ("rows_scanned", "rows_produced", "bytes_read", "estimated_rows",
                        "peak_memory_bytes", "cpu_time_ms")
            if (value := number(key)) is not None
        },
    }


def health_summary(columns: list[str], rows: list, table: str, database: str) -> dict:
    """The enrolled table's ``SHOW TABLE HEALTH`` row.

    ``compaction_recommended`` is the gateway's own judgment that the table's
    files need compacting; Autopilot does not derive it from thresholds.
    """
    db, schema, name = table_parts(table, database)
    wanted = (db.lower(), schema.lower(), name.lower())
    index = {column.lower(): i for i, column in enumerate(columns)}
    for row in rows:
        key = tuple(str(row[index[c]]).lower() for c in ("database_name", "schema_name", "name"))
        if key != wanted:
            continue
        action = str(row[index["recommended_action"]] or "NONE").upper()
        ratio = row[index["small_file_ratio"]]
        return {
            "facts": {"compaction_recommended": action in COMPACTION},
            "table": ".".join(wanted),
            "recommended_action": action,
            "snapshot_count": row[index["snapshot_count"]],
            "data_file_count": row[index["data_file_count"]],
            "small_file_ratio": float(ratio) if ratio is not None else None,
            "delete_vector_ratio": row[index["delete_vector_ratio"]],
        }
    raise ValueError("evidence_not_retained_by_engine")
