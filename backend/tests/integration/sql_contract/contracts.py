"""The SQL type and error contract LakeSpace users see today (native engine C1 S5).

Each ``Contract`` is one statement and the exact result a caller receives
through ``QueryService`` (the path behind the worksheet, the MySQL proxy,
Studio and Dataviz), with Python values as the client decodes them. The
values pin the behavior of the pinned StarRocks image and LakeSpace's frontend, so
a change to that behavior is caught and recorded. They document today's
behavior only (ADR-001, consequence 7): they are not compatibility targets for
the planned LakeSpace dialect or engine.

Expected values are typed: ``Decimal("1.10")`` is not ``Decimal("1.1")``,
``1`` is not ``1.0``. ``Predicate`` contracts state a property instead of one
value where the exact form is engine-defined but its guarantee is not.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal
from typing import Any

Rows = list[list[Any]]


@dataclass(frozen=True)
class Predicate:
    description: str
    check: Callable[[Rows], bool]


@dataclass(frozen=True)
class Contract:
    contract_id: str
    sql: str
    expected: Rows | Predicate
    note: str = ""


@dataclass(frozen=True)
class ErrorContract:
    contract_id: str
    sql: str
    error_code: str
    engine_error_code: int | None = None
    note: str = ""


def _three_digits_only(rows: Rows) -> bool:
    value = rows[0][0]
    if not isinstance(value, Decimal):
        return False
    digits = format(value, "f").split(".")
    return digits[0] == "0" and len(digits) == 2 and 2 <= len(digits[1]) <= 18 and set(
        digits[1]
    ) == {"3"}


DECIMAL: tuple[Contract, ...] = (
    Contract("decimal.literal_38_9",
             "SELECT CAST('12345678901234567890.123456789' AS DECIMAL(38,9)) AS v",
             [[Decimal("12345678901234567890.123456789")]],
             "DECIMAL(38,9) keeps all 29 significant digits"),
    Contract("decimal.scale_is_kept",
             "SELECT CAST('1.10' AS DECIMAL(5,2)) AS v",
             [[Decimal("1.10")]], "trailing zeros of the declared scale are kept"),
    Contract("decimal.add_takes_the_larger_scale",
             "SELECT CAST('1.10' AS DECIMAL(5,2)) + CAST('2.205' AS DECIMAL(6,3)) AS v",
             [[Decimal("3.305")]]),
    Contract("decimal.multiply_adds_scales",
             "SELECT CAST('1.10' AS DECIMAL(5,2)) * CAST('2.5' AS DECIMAL(4,1)) AS v",
             [[Decimal("2.750")]]),
    Contract("decimal.divide_is_exact_decimal",
             "SELECT CAST(1 AS DECIMAL(10,2)) / CAST(3 AS DECIMAL(10,2)) AS v",
             Predicate("a DECIMAL 0.333… with 2 to 18 digits, never a binary float",
                       _three_digits_only)),
    Contract("decimal.literal_arithmetic_is_decimal",
             "SELECT 0.1 + 0.2 AS v",
             [[Decimal("0.3")]], "unsuffixed decimal literals are DECIMAL, not DOUBLE"),
    Contract("decimal.double_arithmetic_is_binary",
             "SELECT CAST(0.1 AS DOUBLE) + CAST(0.2 AS DOUBLE) AS v",
             [[0.30000000000000004]]),
    Contract("decimal.round_half_away_from_zero",
             "SELECT ROUND(CAST('2.5' AS DECIMAL(3,1))) AS a, "
             "ROUND(CAST('-2.5' AS DECIMAL(3,1))) AS b",
             Predicate("2.5 rounds to 3 and -2.5 to -3",
                       lambda rows: rows[0][0] == 3 and rows[0][1] == -3)),
    Contract("decimal.cast_widens_past_the_declared_precision",
             "SELECT CAST(12345 AS DECIMAL(4,2)) AS v",
             [[Decimal("12345.00")]],
             "observed on the pinned image (L3, 2026-11-30): an integer that does not fit "
             "DECIMAL(4,2) is not NULL and not an error; the result is DECIMAL(8,2) and keeps "
             "the value"),
)

INTEGER: tuple[Contract, ...] = (
    Contract("integer.bigint_overflow_wraps",
             "SELECT CAST(9223372036854775807 AS BIGINT) + 1 AS v",
             [[-9223372036854775808]], "BIGINT addition wraps instead of raising"),
    Contract("integer.tinyint_sum_widens",
             "SELECT CAST(127 AS TINYINT) + CAST(1 AS TINYINT) AS v",
             [[128]], "integer addition widens to the next type"),
    Contract("integer.largeint_round_trips",
             "SELECT CAST('170141183460469231731687303715884105727' AS LARGEINT) AS v",
             Predicate("the 128-bit maximum arrives without loss",
                       lambda rows: int(rows[0][0]) == 2**127 - 1)),
    Contract("integer.divide_by_zero_is_null",
             "SELECT 1 / 0 AS a, 1 % 0 AS b", [[None, None]]),
    Contract("integer.integer_division_is_decimal_or_double",
             "SELECT 7 / 2 AS v",
             Predicate("7 / 2 is 3.5, not integer division",
                       lambda rows: rows[0][0] == Decimal("3.5"))),
    Contract("integer.div_operator_truncates",
             "SELECT 7 DIV 2 AS a, -7 DIV 2 AS b", [[3, -3]]),
    Contract("integer.invalid_string_cast_is_null",
             "SELECT CAST('abc' AS INT) AS v", [[None]]),
)

TEMPORAL: tuple[Contract, ...] = (
    Contract("temporal.datetime_has_no_zone",
             "SELECT CAST('2026-03-08 02:30:00' AS DATETIME) AS v",
             [[datetime(2026, 3, 8, 2, 30)]],
             "a wall-clock time that does not exist in New York is stored as written"),
    Contract("temporal.microseconds_are_kept",
             "SELECT CAST('2026-01-01 00:00:00.123456' AS DATETIME) AS v",
             [[datetime(2026, 1, 1, 0, 0, 0, 123456)]]),
    Contract("temporal.convert_tz_standard",
             "SELECT CONVERT_TZ('2026-07-01 12:00:00', 'Asia/Jakarta', 'UTC') AS v",
             [[datetime(2026, 7, 1, 5, 0)]]),
    Contract("temporal.convert_tz_dst_gap",
             "SELECT CONVERT_TZ('2026-03-08 02:30:00', 'America/New_York', 'UTC') AS v",
             [[datetime(2026, 3, 8, 7, 30)]],
             "a time in the spring-forward gap is read with the standard-time offset"),
    Contract("temporal.convert_tz_dst_fold",
             "SELECT CONVERT_TZ('2026-11-01 01:30:00', 'America/New_York', 'UTC') AS v",
             [[datetime(2026, 11, 1, 5, 30)]],
             "an ambiguous fall-back time resolves to its first (daylight) occurrence"),
    Contract("temporal.month_add_clamps_to_month_end",
             "SELECT DATE_ADD(CAST('2026-01-31' AS DATE), INTERVAL 1 MONTH) AS v",
             Predicate("31 January plus one month is 28 February",
                       lambda rows: _day(rows[0][0]) == date(2026, 2, 28))),
    Contract("temporal.leap_day_plus_year",
             "SELECT DATE_ADD(CAST('2024-02-29' AS DATE), INTERVAL 1 YEAR) AS v",
             Predicate("29 February 2024 plus one year is 28 February 2025",
                       lambda rows: _day(rows[0][0]) == date(2025, 2, 28))),
    Contract("temporal.week_starts_monday",
             "SELECT DATE_TRUNC('week', CAST('2026-11-29' AS DATE)) AS v",
             Predicate("Sunday 29 November 2026 truncates to Monday 23 November",
                       lambda rows: _day(rows[0][0]) == date(2026, 11, 23))),
    Contract("temporal.invalid_date_is_null",
             "SELECT CAST('2026-02-30' AS DATE) AS v", [[None]]),
)

_VALUES = "(SELECT 2 AS v UNION ALL SELECT NULL UNION ALL SELECT 1) t"

NULLS: tuple[Contract, ...] = (
    Contract("nulls.ascending_puts_null_first",
             f"SELECT v FROM {_VALUES} ORDER BY v", [[None], [1], [2]]),
    Contract("nulls.descending_puts_null_last",
             f"SELECT v FROM {_VALUES} ORDER BY v DESC", [[2], [1], [None]]),
    Contract("nulls.nulls_last_is_honoured",
             f"SELECT v FROM {_VALUES} ORDER BY v ASC NULLS LAST", [[1], [2], [None]]),
    Contract("nulls.nulls_first_is_honoured",
             f"SELECT v FROM {_VALUES} ORDER BY v DESC NULLS FIRST", [[None], [2], [1]]),
    Contract("nulls.count_ignores_null",
             f"SELECT COUNT(*) AS a, COUNT(v) AS b, SUM(v) AS c FROM {_VALUES}",
             Predicate("COUNT(*) is 3, COUNT(v) is 2, SUM(v) is 3",
                       lambda rows: rows[0][0] == 3 and rows[0][1] == 2 and rows[0][2] == 3)),
    Contract("nulls.aggregate_of_only_nulls",
             "SELECT SUM(v) AS a, COUNT(v) AS b FROM (SELECT CAST(NULL AS INT) AS v) t",
             [[None, 0]]),
    Contract("nulls.null_forms_one_group",
             "SELECT v, COUNT(*) AS n FROM (SELECT NULL AS v UNION ALL SELECT NULL "
             "UNION ALL SELECT 1) t GROUP BY v ORDER BY v",
             [[None, 2], [1, 1]]),
    Contract("nulls.comparison_is_unknown",
             "SELECT NULL = NULL AS a, NULL <=> NULL AS b, NULL IS NULL AS c",
             Predicate("= is NULL, <=> and IS NULL are true",
                       lambda rows: rows[0][0] is None and bool(rows[0][1])
                       and bool(rows[0][2]))),
    Contract("nulls.concat_with_null_is_null",
             "SELECT CONCAT('a', NULL) AS a, CONCAT_WS('-', 'a', NULL, 'b') AS b",
             [[None, "a-b"]]),
)

ERRORS: tuple[ErrorContract, ...] = (
    ErrorContract("errors.syntax", "SELEC 1", "syntax_error",
                  note="the LakeSpace parser rejects the statement before the engine"),
    ErrorContract("errors.unknown_table",
                  "SELECT * FROM lakespace_contract_missing_db.missing_table", "execution_error"),
    ErrorContract("errors.unknown_column", "SELECT missing_column FROM (SELECT 1 AS v) t",
                  "execution_error"),
    ErrorContract("errors.unknown_function", "SELECT lakespace_contract_missing_fn(1)",
                  "execution_error"),
)

AREAS: dict[str, tuple[Contract, ...]] = {
    "decimal": DECIMAL,
    "integer": INTEGER,
    "temporal": TEMPORAL,
    "nulls": NULLS,
}


def _day(value: Any) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, str):
        return date.fromisoformat(value[:10])
    return None


def same(expected: Any, actual: Any) -> bool:
    """Typed equality: values must match and so must their Python types."""
    if isinstance(expected, list) and isinstance(actual, list | tuple):
        return len(expected) == len(actual) and all(
            same(e, a) for e, a in zip(expected, actual, strict=True)
        )
    if expected is None or actual is None:
        return expected is None and actual is None
    if isinstance(expected, Decimal):
        return isinstance(actual, Decimal) and str(expected) == str(actual)
    if isinstance(expected, bool) or isinstance(actual, bool):
        return type(expected) is type(actual) and expected == actual
    if isinstance(expected, int):
        return type(actual) is int and expected == actual
    if isinstance(expected, float):
        return type(actual) is float and repr(expected) == repr(actual)
    return type(expected) is type(actual) and expected == actual


def describe(value: Any) -> str:
    """A mismatch line names value and type, so one CI run shows every deviation."""
    if isinstance(value, list | tuple):
        return "[" + ", ".join(describe(item) for item in value) + "]"
    return f"{value!r}:{type(value).__name__}"
