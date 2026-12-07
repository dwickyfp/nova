"""One SELECT limited to the tables and columns an agent is bound to.

``validate_bound_select`` is the single place an agent's table SQL is checked
before it runs. It accepts exactly one read query (``validate_read_query``:
no DDL or DML, one statement, approved built-in functions only, no table
functions, stages, variables or hints), and then:

* every physical table it reads, after common table expressions are taken
  out, must be a bound ``database.table`` in ``default_catalog`` and never a
  system schema;
* every column name it uses, in any subquery, CTE, join or clause, must be a
  bound column of every referenced table that physically has a column of that
  name. A name that is only an output alias is allowed, but an alias may not
  reuse the name of a column the agent may not use, so an alias can never
  stand in for a hidden column;
* ``*`` and ``t.*`` are allowed only when every column of every referenced
  table is bound, so a star never expands past the binding;
* ``JOIN ... USING`` and lambdas are refused, because their names are not
  plain column references.

Physical columns come from ``columns_of``, which reads the catalog as the
asking user. Nothing here executes the query; the caller runs the original
text under that user's role, so the engine's own masks and row filters apply.
"""

from __future__ import annotations

from dataclasses import dataclass

from app.sql_frontend.binding.models import TableName

SYSTEM_SCHEMAS = frozenset({"information_schema", "sys", "_statistics_", "starrocks_audit_db__"})
_REFUSED_NODES = {"LambdaFunctionExprContext": "A lambda"}


@dataclass(frozen=True, slots=True)
class BoundSelect:
    """What a checked query reads: its tables and the column names it uses."""

    sql: str
    tables: tuple[str, ...]
    columns: tuple[str, ...]


def _key(name: TableName) -> str:
    return f"{(name.database or '').casefold()}.{name.table.casefold()}"
