"""The gateway's join discovery reading (R11, ``lakespace-joins/1``).

``GatewaySession.analyze_joins`` sends statements, each with the default
database its tables resolve in, to the gateway's ``AnalyzeJoins`` action,
which reads the column equalities between two named tables with the engine's
grammar. It reads syntax only: nothing is bound and the answer is the same
under any role. Nothing here parses SQL.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from app.sql_frontend.engine.analysis import AnalysisError, AnalysisFormatError, _error, _require

REQUEST_FORMAT = "lakespace-joins-request/1"
FORMAT = "lakespace-joins/1"
ACTION = "AnalyzeJoins"
#: The gateway's limits: statements per request and bytes per request body.
MAX_STATEMENTS = 512
MAX_REQUEST_BYTES = 1 << 20


@dataclass(frozen=True, slots=True)
class JoinPair:
    """``left_table.left_column = right_table.right_column``, tables as ``database.table``."""

    left_table: str
    left_column: str
    right_table: str
    right_column: str

    def ordered(self) -> tuple[str, str]:
        """Both sides as ``database.table.column``, sorted so either order counts once."""
        left = f"{self.left_table}.{self.left_column}"
        right = f"{self.right_table}.{self.right_column}"
        return (left, right) if left <= right else (right, left)


@dataclass(frozen=True)
class StatementJoins:
    pairs: tuple[JoinPair, ...] = ()
    #: The statement does not parse; it has no joins.
    error: AnalysisError | None = None


@dataclass(frozen=True)
class AnalyzedJoins:
    dialect: str
    statements: tuple[StatementJoins, ...]


def _pair(value: Any) -> JoinPair:
    p = _require(value, Mapping, "pair")
    fields = {
        name: _require(p.get(name), str, f"pair.{name}")
        for name in ("left_table", "left_column", "right_table", "right_column")
    }
    if not all(fields.values()):
        raise AnalysisFormatError("pair is not valid")
    return JoinPair(**fields)


def _statement(value: Any) -> StatementJoins:
    s = _require(value, Mapping, "statement")
    if "error" in s:
        return StatementJoins(error=_error(s["error"]))
    return StatementJoins(pairs=tuple(_pair(p) for p in _require(s.get("pairs"), list, "pairs")))


def parse_joins(payload: Mapping[str, Any], count: int) -> AnalyzedJoins:
    """Read a ``lakespace-joins/1`` result for ``count`` statements."""
    if not isinstance(payload, Mapping) or payload.get("format") != FORMAT:
        raise AnalysisFormatError(f"the result is not {FORMAT}")
    statements = tuple(
        _statement(s) for s in _require(payload.get("statements"), list, "statements")
    )
    if len(statements) != count:
        raise AnalysisFormatError("the result does not answer every statement")
    dialect = _require(payload.get("dialect"), str, "dialect")
    if not dialect:
        raise AnalysisFormatError("dialect is not valid")
    return AnalyzedJoins(dialect=dialect, statements=statements)


def joins_request(statements: Sequence[tuple[str, str | None]]) -> dict[str, Any]:
    """The ``lakespace-joins-request/1`` body for ``(sql, database)`` pairs."""
    if len(statements) > MAX_STATEMENTS:
        raise ValueError(f"at most {MAX_STATEMENTS} statements per request")
    return {
        "format": REQUEST_FORMAT,
        "statements": [
            {"sql": sql, "database": database} if database else {"sql": sql}
            for sql, database in statements
        ],
    }
