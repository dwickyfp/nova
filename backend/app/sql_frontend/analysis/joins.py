"""Column equalities between two named tables in one statement, from the central parse tree.

``FROM a JOIN b ON a.x = b.y`` and the implicit ``FROM a, b WHERE a.x = b.y``
both say that people join ``a.x`` with ``b.y``. Join discovery counts these in
query history as evidence next to the data itself. Only comparisons whose two
sides are qualified columns of two different named tables count; a side that
names a subquery, a CTE or an expression does not.

This is analysis only: it never binds names against the engine, executes, or
reads metadata. A statement that does not parse has no joins. On the LakeSpace
engine the gateway's ``AnalyzeJoins`` answers instead
(``app.sql_frontend.engine.syntax.analyze_joins``); this module answers on
StarRocks until W5 step 11.
"""

from __future__ import annotations

from typing import Any

from app.sql_frontend.binding.relations import identifier


def _column(node: Any) -> tuple[str, str] | None:
    """``(qualifier, column)`` of a bare ``q.column`` side, or None for anything else."""
    current = node
    while True:
        names = type(current).__name__
        if names == "DereferenceContext":
            return identifier(current.base), identifier(current.fieldName)
        children = list(current.getChildren()) if hasattr(current, "getChildren") else []
        if len(children) != 1:
            return None
        current = children[0]
