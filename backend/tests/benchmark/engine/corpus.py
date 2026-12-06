"""Literal-free workload shapes for the engine inventory and benchmark (C1 S2).

``redact`` turns one SQL statement into a shape that keeps keywords,
identifiers, operators and LIMIT/OFFSET counts and replaces every other value
with a placeholder. It runs on the LakeSpace lexer, so it handles every statement
kind, including ones the parser rejects. A statement is dropped, not
redacted, when it may carry credentials or the lexer cannot read it, because a
mis-tokenized literal could otherwise survive.

``classify`` assigns a workload class from the redacted shape only; it never
sees the original text.
"""

from __future__ import annotations

import hashlib
import math
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

from app.common.sql_guard import redact_sql_credentials
from app.sql_dialect.grammar.StarRocksLexer import StarRocksLexer
from app.sql_frontend.parser import tokenize_sql

REDACTION_VERSION = 1

_NUMBERS = {
    StarRocksLexer.INTEGER_VALUE,
    StarRocksLexer.DECIMAL_VALUE,
    StarRocksLexer.DOUBLE_VALUE,
}
_STRINGS = {StarRocksLexer.SINGLE_QUOTED_TEXT, StarRocksLexer.DOUBLE_QUOTED_TEXT}
_BINARY = {StarRocksLexer.BINARY_SINGLE_QUOTED_TEXT, StarRocksLexer.BINARY_DOUBLE_QUOTED_TEXT}
_LITERALS = _NUMBERS | _STRINGS | _BINARY
_IDENTIFIERS = {
    StarRocksLexer.LETTER_IDENTIFIER,
    StarRocksLexer.DIGIT_IDENTIFIER,
    StarRocksLexer.BACKQUOTED_IDENTIFIER,
}
#: Row counts after these keywords describe the workload, not user data.
_COUNT_KEYWORDS = {"LIMIT", "OFFSET"}
PLACEHOLDERS = ("?n", "?s", "?b")
MAX_SQL_CHARS = 65_533

_AGGREGATES = {
    "COUNT", "SUM", "AVG", "MIN", "MAX", "APPROX_COUNT_DISTINCT", "NDV",
    "PERCENTILE_APPROX", "PERCENTILE_CONT", "PERCENTILE_DISC", "STDDEV", "VARIANCE",
    "BITMAP_UNION_COUNT", "HLL_UNION_AGG", "GROUP_CONCAT", "ARRAY_AGG", "COUNT_IF",
    "SUM_IF", "MEDIAN", "ANY_VALUE",
}
_TIME_BUCKETS = {
    "DATE_TRUNC", "TIME_SLICE", "DATE_FORMAT", "YEAR", "QUARTER", "MONTH", "WEEK",
    "WEEKOFYEAR", "DAY", "DAYOFWEEK", "HOUR", "TO_DATE", "DATE", "STR_TO_DATE",
    "DATE_SUB", "DATE_ADD", "DAYS_SUB", "DAYS_ADD", "MONTHS_SUB", "MONTHS_ADD",
    "YEARS_SUB", "YEARS_ADD", "LAG", "LEAD",
}
_SYSTEM_SCHEMAS = {"INFORMATION_SCHEMA", "SYS", "_STATISTICS_", "`INFORMATION_SCHEMA`"}
_METADATA_VERBS = {
    "SHOW", "DESC", "DESCRIBE", "EXPLAIN", "USE", "SET", "ADMIN", "GRANT", "REVOKE",
    "KILL", "REFRESH", "ANALYZE", "CANCEL", "PAUSE", "RESUME", "STOP",
}
_DDL_VERBS = {"CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME", "RECOVER", "UNDROP"}
_DML_VERBS = {"INSERT", "UPDATE", "DELETE", "MERGE", "UPSERT", "REPLACE"}
_TRANSACTION_VERBS = {"BEGIN", "START", "COMMIT", "ROLLBACK"}

#: The classes the inventory and the benchmark corpus share.
QUERY_CLASSES = (
    "kpi",
    "top_k",
    "time_intelligence",
    "crossfilter",
    "grouped_aggregate",
    "drill",
    "scan_preview",
    "catalog_metadata",
    "session_probe",
)
OTHER_CLASSES = ("etl", "dml", "ddl", "metadata_session", "transaction", "other")
WORKLOAD_CLASSES = QUERY_CLASSES + OTHER_CLASSES


class RedactionRefused(ValueError):
    """The statement is excluded from the corpus; ``reason`` says why."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _placeholder(token_type: int) -> str:
    if token_type in _NUMBERS:
        return "?n"
    if token_type in _STRINGS:
        return "?s"
    return "?b"


def _collapse_lists(parts: list[str]) -> list[str]:
    """``(?n , ?n , ?n)`` becomes ``(?list)`` so IN-lists of any size share a shape."""
    out: list[str] = []
    index = 0
    while index < len(parts):
        run_end = index
        while (
            run_end + 2 < len(parts)
            and parts[run_end] in PLACEHOLDERS
            and parts[run_end + 1] == ","
            and parts[run_end + 2] in PLACEHOLDERS
        ):
            run_end += 2
        if run_end > index:
            out.append("?list")
            index = run_end + 1
        else:
            out.append(parts[index])
            index += 1
    return out


def redact(sql: str) -> str:
    """Return the literal-free shape of one statement, or raise ``RedactionRefused``."""
    if not isinstance(sql, str) or not sql.strip():
        raise RedactionRefused("empty")
    if len(sql) > MAX_SQL_CHARS:
        raise RedactionRefused("too_long")
    if redact_sql_credentials(sql) != sql:
        raise RedactionRefused("credential")
    stream, errors = tokenize_sql(sql)
    if errors:
        raise RedactionRefused("unlexable")
    parts: list[str] = []
    previous = ""
    for token in stream.tokens:
        # Comments and optimizer hints are off the default channel; both can
        # carry free text, so neither reaches the shape.
        if token.channel != 0 or token.type == -1:
            continue
        if token.type == StarRocksLexer.SEMICOLON:
            continue
        if token.type in _LITERALS:
            if token.type == StarRocksLexer.INTEGER_VALUE and previous in _COUNT_KEYWORDS:
                part = token.text
            else:
                part = _placeholder(token.type)
        elif token.type in _IDENTIFIERS:
            part = token.text
        else:
            part = token.text.upper()
        parts.append(part)
        previous = part
    if not parts:
        raise RedactionRefused("empty")
    shape = " ".join(_collapse_lists(parts))
    assert_literal_free(shape)
    return shape


def assert_literal_free(shape: str) -> None:
    """Re-lex the shape; only LIMIT/OFFSET counts may remain as values."""
    stream, errors = tokenize_sql(shape)
    previous = ""
    for token in stream.tokens:
        if token.channel != 0 or token.type == -1:
            continue
        if token.type in _LITERALS and not (
            token.type == StarRocksLexer.INTEGER_VALUE and previous in _COUNT_KEYWORDS
        ):
            raise RedactionRefused("residual_literal")
        previous = token.text.upper()
    del errors  # placeholders such as ``?n`` are not SQL; lexer errors are expected


def shape_id(shape: str) -> str:
    return hashlib.sha256(f"{REDACTION_VERSION}:{shape}".encode()).hexdigest()[:16]


def _words(shape: str) -> list[str]:
    return shape.split(" ")


def _has_call(words: list[str], names: set[str]) -> bool:
    return any(
        word.upper() in names and index + 1 < len(words) and words[index + 1] == "("
        for index, word in enumerate(words)
    )


def _qualified_upper(words: list[str]) -> set[str]:
    return {word.upper() for word in words}


def _where_values(words: list[str]) -> int:
    """Values compared in WHERE clauses (an IN-list counts as two), not in projections."""
    count = 0
    inside = False
    for word in words:
        if word == "WHERE":
            inside = True
        elif word in {"GROUP", "ORDER", "HAVING", "LIMIT", "UNION", "SELECT"}:
            inside = False
        elif inside:
            count += {"?n": 1, "?s": 1, "?b": 1, "?list": 2}.get(word, 0)
    return count


def statement_kind(shape: str) -> str:
    words = _words(shape)
    first = words[0]
    if first == "(":
        first = next((word for word in words if word != "("), first)
    if first in {"SELECT", "WITH", "VALUES"}:
        return "query"
    if first in _DML_VERBS:
        return "dml"
    if first in _DDL_VERBS:
        return "ddl"
    if first in _METADATA_VERBS:
        return "metadata_session"
    if first in _TRANSACTION_VERBS:
        return "transaction"
    return "other"


def classify(shape: str) -> str:
    """Assign one workload class to a redacted shape."""
    words = _words(shape)
    kind = statement_kind(shape)
    has_select = "SELECT" in words
    if kind == "dml":
        return "etl" if has_select else "dml"
    if kind == "ddl":
        if has_select or ("MATERIALIZED" in words and "VIEW" in words):
            return "etl"
        return "ddl"
    if kind in {"metadata_session", "transaction", "other"}:
        return kind
    upper = _qualified_upper(words)
    if upper & _SYSTEM_SCHEMAS:
        return "catalog_metadata"
    if "FROM" not in words:
        return "session_probe"
    aggregated = _has_call(words, _AGGREGATES) or "GROUP" in words
    grouped = "GROUP" in words
    ordered = "ORDER" in words
    limited = "LIMIT" in words
    filters = _where_values(words)
    if aggregated:
        if grouped and _has_call(words, _TIME_BUCKETS):
            return "time_intelligence"
        if grouped and ordered and limited:
            return "top_k"
        if grouped and filters >= 2:
            return "crossfilter"
        if not grouped:
            return "kpi"
        return "grouped_aggregate"
    if "WHERE" in words:
        return "drill"
    return "scan_preview"


def tables(shape: str) -> tuple[str, ...]:
    """Relation names after FROM/JOIN/INTO/UPDATE/TABLE, as written (qualified)."""
    words = _words(shape)
    found: list[str] = []
    for index, word in enumerate(words[:-1]):
        if word not in {"FROM", "JOIN", "INTO", "UPDATE", "TABLE"}:
            continue
        name = words[index + 1]
        if name in {"(", "SELECT", "LATERAL", "FILES", "TABLE"}:
            continue
        cursor = index + 2
        while cursor + 1 < len(words) and words[cursor] == ".":
            name = f"{name}.{words[cursor + 1]}"
            cursor += 2
        if name not in found:
            found.append(name)
    return tuple(found)


def percentile(values: list[float], fraction: float) -> float | None:
    """Nearest-rank percentile; ``None`` for an empty sample."""
    if not values:
        return None
    ordered = sorted(values)
    rank = max(1, math.ceil(fraction * len(ordered)))
    return ordered[rank - 1]


@dataclass
class Shape:
    shape_id: str
    text: str
    statement_kind: str
    workload_class: str
    tables: tuple[str, ...]
    executions: int = 0
    errors: int = 0
    refusals: int = 0
    from_worksheet: int = 0
    durations_ms: list[float] = field(default_factory=list)
    first_month: str = ""
    last_month: str = ""

    def record(self, row: Mapping[str, Any]) -> None:
        self.executions += 1
        status = str(row.get("status") or "").upper()
        if status in {"ERROR", "FAILED"}:
            self.errors += 1
        elif status in {"CONFIRMATION_REQUIRED", "DENIED", "REFUSED"}:
            self.refusals += 1
        if row.get("file_id"):
            self.from_worksheet += 1
        duration = row.get("duration_ms")
        if isinstance(duration, int | float) and duration >= 0:
            self.durations_ms.append(float(duration))
        month = str(row.get("event_time") or "")[:7]
        if month:
            self.first_month = min(self.first_month or month, month)
            self.last_month = max(self.last_month, month)

    def as_record(self) -> dict[str, Any]:
        return {
            "shape_id": self.shape_id,
            "workload_class": self.workload_class,
            "statement_kind": self.statement_kind,
            "executions": self.executions,
            "errors": self.errors,
            "refusals": self.refusals,
            "from_worksheet": self.from_worksheet,
            "history_duration_ms": {
                "p50": percentile(self.durations_ms, 0.50),
                "p95": percentile(self.durations_ms, 0.95),
                "max": max(self.durations_ms) if self.durations_ms else None,
            },
            "first_month": self.first_month,
            "last_month": self.last_month,
            "tables": list(self.tables),
            "sql": self.text,
        }


@dataclass
class Corpus:
    shapes: dict[str, Shape] = field(default_factory=dict)
    dropped: dict[str, int] = field(default_factory=dict)
    rows_read: int = 0

    def add(self, row: Mapping[str, Any]) -> None:
        """Fold one history row (``sql_text`` plus metrics) into the corpus."""
        self.rows_read += 1
        try:
            text = redact(str(row.get("sql_text") or ""))
        except RedactionRefused as refused:
            self.dropped[refused.reason] = self.dropped.get(refused.reason, 0) + 1
            return
        key = shape_id(text)
        shape = self.shapes.get(key)
        if shape is None:
            shape = Shape(key, text, statement_kind(text), classify(text), tables(text))
            self.shapes[key] = shape
        shape.record(row)

    def extend(self, rows: Iterable[Mapping[str, Any]]) -> None:
        for row in rows:
            self.add(row)

    def records(self) -> list[dict[str, Any]]:
        ordered = sorted(self.shapes.values(), key=lambda s: (-s.executions, s.shape_id))
        return [shape.as_record() for shape in ordered]

    def summary(self) -> dict[str, Any]:
        classes: dict[str, dict[str, Any]] = {}
        for shape in self.shapes.values():
            entry = classes.setdefault(
                shape.workload_class, {"shapes": 0, "executions": 0, "durations": []},
            )
            entry["shapes"] += 1
            entry["executions"] += shape.executions
            entry["durations"].extend(shape.durations_ms)
        kept = sum(shape.executions for shape in self.shapes.values())
        months = [s.first_month for s in self.shapes.values() if s.first_month]
        last = [s.last_month for s in self.shapes.values() if s.last_month]
        return {
            "redaction_version": REDACTION_VERSION,
            "rows_read": self.rows_read,
            "rows_kept": kept,
            "rows_dropped": dict(sorted(self.dropped.items())),
            "distinct_shapes": len(self.shapes),
            "window": {"first_month": min(months, default=""), "last_month": max(last, default="")},
            "classes": {
                name: {
                    "shapes": value["shapes"],
                    "executions": value["executions"],
                    "share": round(value["executions"] / kept, 4) if kept else 0.0,
                    "history_p50_ms": percentile(value["durations"], 0.50),
                    "history_p95_ms": percentile(value["durations"], 0.95),
                }
                for name, value in sorted(classes.items())
            },
        }
