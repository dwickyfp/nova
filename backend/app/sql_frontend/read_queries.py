"""The read-only built-in functions an agent's ``table_query`` may call (by engine name)."""

from __future__ import annotations

from collections.abc import Iterable

REPLAY_SAFE_FUNCTIONS = frozenset(
    {
        "abs",
        "ceil",
        "floor",
        "round",
        "coalesce",
        "ifnull",
        "nullif",
        "date_trunc",
        "date_format",
        "year",
        "month",
        "day",
        "hour",
        "lower",
        "upper",
        "length",
        "substring",
        "concat",
        "cast",
        "sum",
        "count",
        "avg",
        "min",
        "max",
    }
)
_READ_FUNCTIONS = REPLAY_SAFE_FUNCTIONS | {
    "date_add",
    "date_sub",
    "datediff",
    "convert_tz",
    "last_day",
    "dayofweek",
    "dayofyear",
    "week",
    "weekofyear",
    "monthname",
    "str_to_date",
    "trim",
    "ltrim",
    "rtrim",
    "concat_ws",
    "substr",
    "char_length",
    "replace",
    "split_part",
    "power",
    "sqrt",
    "ln",
    "log",
    "log10",
    "exp",
    "sign",
    "truncate",
    "greatest",
    "least",
}
#: Each approved spelling and the name the LakeSpace engine reports for it in a
#: bound query's ``functions`` (engine ``functions.rs`` synonyms and
#: ``plan/functions.rs`` provisions). ``None``: LakeSpace has no such function,
#: so nothing it reports can match. ``cast`` is syntax, never a reported call.
_ENGINE_NAMES: dict[str, str | None] = {
    "ifnull": "coalesce",
    "date_format": "to_char",
    "year": "date_part",
    "month": "date_part",
    "day": "date_part",
    "hour": "date_part",
    "dayofweek": "date_part",
    "dayofyear": "date_part",
    "week": "date_part",
    "weekofyear": "date_part",
    "length": "character_length",
    "char_length": "character_length",
    "substring": "substr",
    "cast": None,
    "date_add": "lakespace$date_add",
    "date_sub": None,
    "datediff": "lakespace$date_diff",
    "convert_tz": "lakespace$convert_timezone",
    "last_day": "lakespace$last_day",
    "monthname": None,
    "str_to_date": "lakespace$to_date",
    "trim": "btrim",
    "concat_ws": None,
    "log10": "log",
    "sign": "signum",
    "truncate": "trunc",
}
#: The approved read-only built-ins by the LakeSpace engine's canonical names.
ENGINE_READ_FUNCTIONS = frozenset(
    engine_name
    for name in _READ_FUNCTIONS
    if (engine_name := _ENGINE_NAMES.get(name, name)) is not None
)
#: Read-only window functions, which a bound query reports as
#: window calls, by the engine's names. The approved aggregates are approved
#: as windows too, under the same names. ``unnest`` is never approved.
ENGINE_WINDOW_FUNCTIONS = frozenset({
    "row_number", "rank", "dense_rank", "percent_rank", "cume_dist", "ntile",
    "lag", "lead", "first_value", "last_value", "nth_value",
})
#: The approved date functions by the engine's names.
ENGINE_DATE_FUNCTIONS = frozenset({
    "date_trunc", "date_part", "to_char", "lakespace$date_add", "lakespace$date_diff",
    "lakespace$last_day", "lakespace$convert_timezone", "lakespace$to_date",
}) & ENGINE_READ_FUNCTIONS
#: The engine's ``TIMESTAMPTZ`` session-zone helpers. A query cannot name them;
#: they are approved only with an approved date function. ``functions`` is a
#: flat list, so "with" means the same query calls one.
ENGINE_ZONE_HELPERS = frozenset({"lakespace$to_local", "lakespace$from_local"})


def engine_functions_refused(functions: Iterable[str]) -> tuple[str, ...]:
    """The functions in a bound query's ``functions`` that are not approved."""
    called = set(functions)
    approved = ENGINE_READ_FUNCTIONS | ENGINE_WINDOW_FUNCTIONS
    if called & ENGINE_DATE_FUNCTIONS:
        approved |= ENGINE_ZONE_HELPERS
    return tuple(sorted(called - approved))
