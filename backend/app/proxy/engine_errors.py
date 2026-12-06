"""Engine errors as MySQL error packets (NSQL-ERR-004, MySQL half).

When the proxy on port 4406 runs a client's statements on the engine gateway
(ADR-003 addendum, "MySQL wire through the proxy over Flight SQL"), a gateway
error arrives as ``GatewayFailure`` with its ``lakespace-*`` fields. This module
builds the MySQL ``ERR`` packet for it:

* the SQLSTATE is the engine SQLSTATE, unchanged, so a client sees the same
  SQLSTATE on every protocol;
* the errno is the closest MySQL server error from ``LAKESPACE_ERRNO``, or 1105
  (``ER_UNKNOWN_ERROR``) where MySQL has none or the code is new;
* the message is the engine message, then the hint when there is one, then
  ``[<code>, query <query id>]``. Names stay quoted as written; the
  gateway never puts data values, secrets or policy bodies in these fields;
* a refused sign-in is errno 1045 with SQLSTATE ``28000`` and never says
  whether the user exists.

Nothing in the product path calls this until the proxy runs on the gateway
(W5 cutover); today the proxy relays StarRocks' own errors.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from app.proxy.protocol import (
    DEFAULT_PROTOCOL_CAPABILITIES,
    ER_ACCESS_DENIED_ERROR,
    SQLSTATE_GENERAL,
    build_error_packet,
)
from app.sql_frontend.engine.gateway import GatewayFailure, GatewaySignInRefused

ER_UNKNOWN_ERROR = 1105
SQLSTATE_INVALID_AUTHORIZATION = "28000"

#: Engine error code → MySQL errno (ADR-003, "Error mapping"). Every code in
#: ``engine/crates/lakespace-sql/src/error.rs`` has a row; a unit test keeps the
#: two in step. The SQLSTATE always comes from the error itself.
LAKESPACE_ERRNO: dict[str, int] = {
    "LAKESPACE_SYNTAX_ERROR": 1064,  # ER_PARSE_ERROR
    "LAKESPACE_FEATURE_UNSUPPORTED": 1235,  # ER_NOT_SUPPORTED_YET
    "LAKESPACE_COLUMN_NOT_FOUND": 1054,  # ER_BAD_FIELD_ERROR
    "LAKESPACE_TYPE_MISMATCH": 1210,  # ER_WRONG_ARGUMENTS
    "LAKESPACE_PERMISSION_DENIED": 1142,  # ER_TABLEACCESS_DENIED_ERROR
    "LAKESPACE_RESOURCE_EXHAUSTED": 1041,  # ER_OUT_OF_RESOURCES
    "LAKESPACE_QUERY_CANCELLED": 1317,  # ER_QUERY_INTERRUPTED
    "LAKESPACE_STORAGE_UNAVAILABLE": 1030,  # ER_GET_ERRNO
    "LAKESPACE_CATALOG_CONFLICT": 1213,  # ER_LOCK_DEADLOCK
    "LAKESPACE_COMMIT_OUTCOME_UNKNOWN": 1180,  # ER_ERROR_DURING_COMMIT
    "LAKESPACE_STREAM_STALE": ER_UNKNOWN_ERROR,
    "LAKESPACE_SNAPSHOT_EXPIRED": ER_UNKNOWN_ERROR,
    "LAKESPACE_UNSUPPORTED_ICEBERG_VERSION": 1235,  # ER_NOT_SUPPORTED_YET
    "LAKESPACE_OBJECT_NOT_FOUND": 1146,  # ER_NO_SUCH_TABLE
    "LAKESPACE_OBJECT_EXISTS": 1050,  # ER_TABLE_EXISTS_ERROR
    "LAKESPACE_AMBIGUOUS_NAME": 1052,  # ER_NON_UNIQ_ERROR
    "LAKESPACE_DEPENDENT_OBJECTS": ER_UNKNOWN_ERROR,
    "LAKESPACE_SYNONYM_NOT_ALLOWED": 1064,  # ER_PARSE_ERROR
    "LAKESPACE_INVALID_PROPERTY": 1231,  # ER_WRONG_VALUE_FOR_VAR
    "LAKESPACE_PROPERTY_CONFLICT": 1064,  # ER_PARSE_ERROR
    "LAKESPACE_DML_NONDETERMINISTIC": ER_UNKNOWN_ERROR,
    "LAKESPACE_DDL_IN_TRANSACTION": ER_UNKNOWN_ERROR,
    "LAKESPACE_TRANSACTION_ABORTED": ER_UNKNOWN_ERROR,
    "LAKESPACE_SERIALIZATION_CONFLICT": 1213,  # ER_LOCK_DEADLOCK
    "LAKESPACE_NUMERIC_OUT_OF_RANGE": 1690,  # ER_DATA_OUT_OF_RANGE
    "LAKESPACE_DIVISION_BY_ZERO": 1365,  # ER_DIVISION_BY_ZERO
    "LAKESPACE_INVALID_CAST": 1292,  # ER_TRUNCATED_WRONG_VALUE
    "LAKESPACE_CONSTRAINT_VIOLATION": ER_UNKNOWN_ERROR,
    "LAKESPACE_VALUE_TOO_LONG": 1406,  # ER_DATA_TOO_LONG
    "LAKESPACE_INTERNAL_ERROR": ER_UNKNOWN_ERROR,
}

_SQLSTATE = re.compile(r"[0-9A-Z]{5}")


@dataclass(frozen=True)
class MySQLError:
    """What the proxy writes in one ``ERR`` packet."""

    errno: int
    sqlstate: str
    message: str


def mysql_error(failure: GatewayFailure, *, username: str = "") -> MySQLError:
    """The MySQL error a client sees for a gateway failure."""
    if isinstance(failure, GatewaySignInRefused):
        return MySQLError(
            ER_ACCESS_DENIED_ERROR,
            SQLSTATE_INVALID_AUTHORIZATION,
            f"Access denied for user '{username}'",
        )
    code = failure.code
    sqlstate = failure.sqlstate if failure.sqlstate and _SQLSTATE.fullmatch(failure.sqlstate) \
        else SQLSTATE_GENERAL
    errno = LAKESPACE_ERRNO.get(code, ER_UNKNOWN_ERROR) if code else ER_UNKNOWN_ERROR
    parts = [failure.message.strip() or "The statement failed"]
    if failure.hint:
        parts.append(f"Hint: {failure.hint.strip()}")
    reference = ", ".join(
        item
        for item in (code, f"query {failure.query_id}" if failure.query_id else None)
        if item
    )
    if reference:
        parts.append(f"[{reference}]")
    return MySQLError(errno, sqlstate, " ".join(parts))


def error_packet(
    failure: GatewayFailure,
    *,
    username: str = "",
    capabilities: int = DEFAULT_PROTOCOL_CAPABILITIES,
) -> bytes:
    """The ``ERR`` packet payload for a gateway failure."""
    error = mysql_error(failure, username=username)
    return build_error_packet(
        error.errno, error.message, sqlstate=error.sqlstate, capabilities=capabilities
    )
