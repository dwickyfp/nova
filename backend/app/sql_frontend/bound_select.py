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

from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Any

from app.sql_frontend.antlr_utils import walk_nodes
from app.sql_frontend.binding.models import TableName
from app.sql_frontend.binding.relations import identifier
from app.sql_frontend.errors import SemanticError, SQLFrontendError
from app.sql_frontend.parser import parse_statement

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


def _field_name(node: Any) -> str | None:
    """The column name a ``base.field`` dereference ends in."""
    if node.fieldName is not None:
        return identifier(node.fieldName)
    token = node.DOT_IDENTIFIER()
    return token.getText().lstrip(".").strip("`") if token is not None else None


async def validate_bound_select(
    sql: str,
    bindings: Mapping[str, frozenset[str]],
    columns_of: Callable[[TableName], Awaitable[tuple[str, ...]]],
) -> BoundSelect:
    """Check ``sql`` against ``bindings`` (``"db.table"`` → allowed columns).

    Raises ``SemanticError`` naming what is outside the binding.
    """
    from app.sql_frontend.analysis.lineage import read_query_sources

    allowed = {key.casefold(): {c.casefold() for c in cols} for key, cols in bindings.items()}
    try:
        parsed = parse_statement(sql)
    except SQLFrontendError as error:
        raise SemanticError("The query is not one valid SELECT statement") from error
    # One composable SELECT; the empty database makes every name carry its
    # database, so nothing is guessed from a session default.
    try:
        sources = read_query_sources(parsed, database="")
    except SemanticError as error:
        raise SemanticError(f"Only one SELECT over the agent's tables can run: {error}") from None
    tables: dict[str, TableName] = {}
    for name in sources:
        key = _key(name)
        if (name.database or "").casefold() in SYSTEM_SCHEMAS:
            raise SemanticError(f"System tables cannot be queried: {name.database}.{name.table}")
        if key not in allowed:
            raise SemanticError(f"{name.database}.{name.table} is not a table this agent may use")
        tables[key] = name
    if not tables:
        raise SemanticError("The query reads none of the agent's tables")

    physical: dict[str, set[str]] = {}
    for key, name in tables.items():
        names = {column.casefold() for column in await columns_of(name)}
        if not names:
            raise SemanticError(f"{name.database}.{name.table} is not accessible")
        physical[key] = names
    hidden = {c for key in tables for c in physical[key] - allowed[key]}

    aliases: set[str] = set()
    used: set[str] = set()
    qualifiers: set[int] = set()
    for node in walk_nodes(parsed.statement_context):
        kind = type(node).__name__
        if kind in _REFUSED_NODES or (kind == "JoinCriteriaContext" and node.USING() is not None):
            what = _REFUSED_NODES.get(kind, "JOIN ... USING")
            raise SemanticError(f"{what} is not supported in agent table queries")
        if kind == "SelectAllContext":
            if hidden:
                raise SemanticError(
                    "SELECT * would include columns this agent may not use; name the columns")
        elif kind == "SelectSingleContext":
            alias = node.identifier() or node.string()
            if alias is not None:
                aliases.add(identifier(alias).casefold() if node.identifier() else
                            alias.getText().strip("'\"").casefold())
        elif kind == "CommonTableExpressionContext":
            aliases.add(identifier(node.identifier()).casefold())
            if node.columnAliases() is not None:
                aliases.update(identifier(i).casefold() for i in node.columnAliases().identifier())
        elif kind in ("SubqueryWithAliasContext", "InlineTableContext", "TableAtomContext"):
            if node.alias is not None:
                aliases.add(identifier(node.alias).casefold())
            if kind != "TableAtomContext" and node.columnAliases() is not None:
                aliases.update(identifier(i).casefold() for i in node.columnAliases().identifier())
        elif kind == "DereferenceContext":
            # ``t.col`` / ``db.t.col``: the last part is the column; the base
            # names a table or alias and is not itself a column.
            base = node.base
            while type(base).__name__ == "DereferenceContext":
                qualifiers.add(id(base))
                base = base.base
            if type(base).__name__ == "ColumnRefContext":
                qualifiers.add(id(base))
            field = _field_name(node)
            if field is not None and id(node) not in qualifiers:
                used.add(field.casefold())

    for node in walk_nodes(parsed.statement_context):
        if type(node).__name__ == "ColumnRefContext" and id(node) not in qualifiers:
            used.add(identifier(node.columnReference().identifier()).casefold())

    for alias in aliases & hidden:
        raise SemanticError(f"The name {alias} belongs to a column this agent may not use")
    for column in sorted(used):
        holders = [key for key in tables if column in physical[key]]
        if not holders:
            if column in aliases:
                continue
            raise SemanticError(f"{column} is not a column of the agent's tables")
        refused = [key for key in holders if column not in allowed[key]]
        if refused:
            table = tables[refused[0]]
            raise SemanticError(
                f"{table.database}.{table.table}.{column} is not a column this agent may use")
    return BoundSelect(sql=parsed.normalized_sql, tables=tuple(sorted(tables)),
                       columns=tuple(sorted(used)))
