"""The guard and redaction every path applies to SQL a user hands LakeSpace.

1. **Guard**: reject the statements the SQL guard blocks, statement by
   statement. Whether a statement is destructive, and so needs confirmation,
   comes from the gateway's analysis on the caller's session
   (``app.modules.query.native``), not from the app.
2. **Redact**: produce the credential-free form that may leave the process.

The guard runs on the statement as the user wrote it.
"""

from __future__ import annotations

from app.common.sql_guard import (
    guard_sql,
    redact_sql_credentials,
    split_sql_statements,
)


def guard_user_statement(sql: str, *, allow_stage_export: bool = False) -> None:
    """Apply the SQL guard to every statement of ``sql``.

    Splits first, because the API accepts multi-statement scripts: a guard
    anchored on the whole blob is blind to everything after the first ``;``.
    A single statement carries no ``;`` outside a string literal, so it comes
    back unchanged.

    Raises:
        ForbiddenSQLError: if any statement is blocked.
    """
    for statement in split_sql_statements(sql) or [sql]:
        guard_sql(statement, allow_stage_export=allow_stage_export)


def redact_for_output(sql: str) -> str:
    """The credential-free form of a statement, safe to store or return.

    Thin wrapper over the guard module's redactor, exposed here so callers of
    this pipeline have one obvious function to reach for and do not import the
    guard directly for redaction.
    """
    return redact_sql_credentials(sql)
