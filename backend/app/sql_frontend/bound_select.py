"""What an agent's checked table query reads, and the schemas it may never read.

``agents.tools.table_query.check_on_engine`` builds a :class:`BoundSelect`
from the gateway's bound analysis on the caller's session; nothing here
parses SQL.
"""

from __future__ import annotations

from dataclasses import dataclass

SYSTEM_SCHEMAS = frozenset({"information_schema", "sys", "_statistics_", "starrocks_audit_db__"})


@dataclass(frozen=True, slots=True)
class BoundSelect:
    """What a checked query reads: its tables and the column names it uses."""

    sql: str
    tables: tuple[str, ...]
    columns: tuple[str, ...]
