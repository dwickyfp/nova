"""Execute a preflighted worksheet on the Flight session that classified it."""

from __future__ import annotations

import re
from contextlib import nullcontext
from dataclasses import asdict, dataclass

from app.common.sql_guard import (
    CredentialsRedactionError,
    redact_sql_credentials,
    split_sql_statements,
)
from app.modules.access_control.security_context import SecurityContext
from app.modules.query.native import answer_procedure, retired_syntax
from app.modules.query.repository import QueryResult, _text_rows
from app.modules.query.service import _observe_sql_execution
from app.modules.query.worksheet_roles import role_fence
from app.observability.metrics import SQL_SOURCE
from app.sql_frontend.engine import current_engine
from app.sql_frontend.engine.analysis import AnalysisError, AnalyzedStatement
from app.sql_frontend.engine.port import EngineSession
from app.sql_frontend.vertical import vertical_as_semicolons

#: What the SQL Workspace sends, and ``list_schemas`` offers, when no schema
#: is chosen. It is not a schema name: the session keeps the database's
#: current schema.
NO_SCHEMA = "default"


@dataclass
class WorksheetResult:
    result: QueryResult
    database: str | None
    schema: str | None


@dataclass
class WorksheetRoleChange:
    role: str


def _refusal(
    message: str,
    code: str,
    statement: AnalyzedStatement | None = None,
    engine_error: dict | None = None,
) -> QueryResult:
    return QueryResult(
        error=message,
        error_code=code,
        engine_error=engine_error,
        statement_kind=statement.kind if statement else None,
        effects=asdict(statement.effects) if statement else None,
        needs_confirmation=code == "confirmation_required",
        destructive=bool(statement and statement.worksheet and statement.worksheet.confirmation),
    )


#: Connection DDL can hold an endpoint or a secret; history keeps only its kind.
_CONNECTION_DDL = re.compile(
    r"\b(CREATE(?:\s+OR\s+(?:REPLACE|ALTER))?|ALTER|DROP)\s+CONNECTION\b", re.IGNORECASE
)


def history_text(sql: str, statement: AnalyzedStatement | None = None) -> str:
    """What history records for a statement the worksheet refused before it ran.

    The same form as a statement that ran: its text with credential values
    redacted. A statement that carries a secret, or connection DDL, is recorded
    by its kind only, as when it runs; text that cannot be redacted is replaced
    by a placeholder, never stored raw.
    """
    if statement is not None and (
        statement.carries_secret
        or (statement.target is not None and statement.target.kind == "connection")
    ):
        return statement.kind.upper()
    connection = _CONNECTION_DDL.search(sql)
    if connection:
        return f"{' '.join(connection.group(1).upper().split())} CONNECTION"
    try:
        return redact_sql_credentials(sql.strip())
    except CredentialsRedactionError:
        return "-- statement with a credential"


def _failed_statement(sql: str, error: AnalysisError) -> str:
    """The statement a whole-worksheet analysis error points at, else the worksheet."""
    index = error.statement_index
    if index is not None:
        statements = split_sql_statements(sql)
        if 0 <= index < len(statements):
            return statements[index]
    return sql


def engine_error_of(error: AnalysisError) -> dict:
    """The engine's error as the worksheet shows it: its code, SQLSTATE,
    message, hint and position. The engine never puts a literal or a secret
    in its message, so it is shown as it is."""
    return {
        "code": error.code,
        "sqlstate": error.sqlstate,
        "message": error.message,
        "hint": error.hint,
        "line": error.line,
        "column": error.column,
    }


def engine_sentence(message: str) -> str:
    """The engine's own message, word for word: it starts with the name it is
    about (``file_format is not a LakeSpace property``), so it is not
    re-cased."""
    return message.strip() or "The engine refused the statement."


@_observe_sql_execution
async def _execute(
    session: EngineSession,
    sql: str,
    username: str,
    role: str,
    database: str | None,
    schema: str | None,
    session_id: str | None,
    max_rows: int | None,
    affected_rows: bool,
) -> QueryResult:
    return await session.execute_worksheet(
        sql, role=role, affected_rows=affected_rows, max_rows=max_rows
    )


async def run_worksheet(
    sql: str,
    identity: SecurityContext,
    *,
    database: str | None,
    schema: str | None,
    max_rows: int | None,
    confirm: bool,
    allow_stage_export: bool,
    explain: bool = False,
) -> list[WorksheetResult] | WorksheetRoleChange:
    # ``\\G`` ends a statement like ``;`` and asks for one record per block.
    # The engine does not know it, so it is written as ``; `` before analysis.
    sql, vertical_at = vertical_as_semicolons(sql)
    engine = current_engine()
    async with engine.connect_as_caller(
        identity.principal, "", database=database, identity=identity
    ) as session:
        analysis = await session.prepare_worksheet(sql, None if schema == NO_SCHEMA else schema)
        database, schema = analysis.database, analysis.schema

        def refused(
            message: str,
            code: str,
            stmt: AnalyzedStatement | None = None,
            engine_error: dict | None = None,
            text: str | None = None,
        ):
            # A refused statement keeps its text, so history shows what was
            # run even when it never reached the engine (QA D9).
            result = _refusal(message, code, stmt, engine_error)
            result.original_sql = history_text(sql if text is None else text, stmt)
            return [WorksheetResult(result, database, schema)]

        if analysis.error:
            retired = retired_syntax(analysis.error)
            return refused(
                retired or engine_sentence(analysis.error.message),
                analysis.error.code,
                engine_error=engine_error_of(analysis.error),
                text=_failed_statement(sql, analysis.error),
            )
        if not analysis.statements:
            return refused("Empty SQL", "syntax_error")
        if explain and len(analysis.statements) != 1:
            return refused("EXPLAIN requires a single query", "syntax_error")
        encoded = sql.encode("utf-8")
        parts = []
        previous = 0
        for stmt in analysis.statements:
            guard = stmt.worksheet
            if guard is None or not previous <= stmt.start < stmt.end <= len(encoded):
                return refused("Gateway worksheet admission is unavailable", "analysis_unavailable")
            previous = stmt.end
            statement_text = encoded[stmt.start : stmt.end].decode("utf-8")

            def refused_here(
                message: str,
                code: str,
                engine_error: dict | None = None,
                stmt: AnalyzedStatement = stmt,
                text: str = statement_text,
            ):
                return refused(message, code, stmt, engine_error, text)

            if guard.refusal:
                return refused_here(f"Worksheet refused {guard.refusal}", "security_rejection")
            if stmt.error:
                return refused_here(
                    retired_syntax(stmt.error) or engine_sentence(stmt.error.message),
                    stmt.error.code,
                    engine_error_of(stmt.error),
                )
            if stmt.carries_secret and not (stmt.target and stmt.target.kind == "connection"):
                return refused_here(
                    f"{stmt.kind.upper()} requires its protected command interface",
                    "unsupported_worksheet_command",
                )
            if guard.switch_role is not None:
                if len(analysis.statements) != 1 or explain:
                    return refused_here("Run USE ROLE on its own", "security_rejection")
                return WorksheetRoleChange(guard.switch_role)
            if explain and stmt.procedure is not None:
                return refused_here("EXPLAIN does not apply to CALL", "syntax_error")
            if explain and not stmt.read_only:
                return refused_here("EXPLAIN requires a read-only query", "security_rejection")
            if guard.stage_export and not allow_stage_export:
                return refused_here(
                    "Stage export is unavailable in this context", "security_rejection"
                )
            if guard.confirmation and not confirm:
                return refused_here(
                    f"{stmt.kind.upper()} requires confirmation", "confirmation_required"
                )
            parts.append(
                sql
                if len(analysis.statements) == 1
                else encoded[stmt.start : stmt.end].decode("utf-8")
            )

        ends = [stmt.start for stmt in analysis.statements[1:]] + [len(encoded) + 1]
        vertical = [
            any(stmt.start < offset < end for offset in vertical_at)
            for stmt, end in zip(analysis.statements, ends, strict=True)
        ]

        results = []
        transaction_open = False
        for stmt, original, is_vertical in zip(
            analysis.statements, parts, vertical, strict=True
        ):
            assert stmt.worksheet is not None
            query = f"EXPLAIN {original}" if explain else original
            try:
                token = SQL_SOURCE.set("web")
                fence = await role_fence(identity, stmt) if not explain else nullcontext()
                try:
                    async with fence:
                        if stmt.procedure is not None:
                            # CALL SYSTEM$...: the app answers it as the caller
                            # (the gateway refuses it on its own connection).
                            result = await answer_procedure(
                                query, stmt, security=identity, session_id=identity.session_id,
                            )
                        elif stmt.target and stmt.target.kind == "connection":
                            # Connection DDL can contain a rejected endpoint or secret.
                            # Keep its SQL out of telemetry and history even on failure.
                            result = await session.execute_worksheet(
                                query,
                                role=identity.active_role,
                                affected_rows=stmt.worksheet.affected_rows,
                                max_rows=max_rows,
                            )
                            result.executed_sql = ""
                        else:
                            result = await _execute(
                                session,
                                query,
                                identity.principal,
                                identity.active_role,
                                database,
                                schema,
                                identity.session_id,
                                max_rows,
                                stmt.worksheet.affected_rows,
                            )
                finally:
                    SQL_SOURCE.reset(token)
            except Exception as error:
                engine_error = getattr(error, "engine_error", None)
                result = (
                    _refusal(
                        engine_sentence(engine_error["message"]),
                        engine_error["code"],
                        stmt,
                        engine_error,
                    )
                    if engine_error
                    else _refusal(str(error), getattr(error, "code", "execution_error"), stmt)
                )
            # A binary cell, such as GET's file content, is shown as text:
            # UTF-8 when it is, else 0x hex.
            if result.rows:
                result.rows = _text_rows(result.rows)
            result.original_sql = (
                stmt.kind.upper()
                if stmt.target and stmt.target.kind == "connection"
                else redact_sql_credentials(original)
            )
            result.statement_kind = stmt.kind
            result.vertical = is_vertical
            result.effects = asdict(stmt.effects)
            result.destructive = stmt.worksheet.confirmation
            if result.success and stmt.session_state:
                context = await session.analyze("")
                database, schema = context.database, context.schema
            if result.success and stmt.transaction_control:
                transaction_open = stmt.kind == "begin"
            results.append(WorksheetResult(result, database, schema))
            if not result.success:
                break
        if transaction_open:
            from app.modules.query.worksheet_session import (
                FAILED_TRANSACTION_ROLLED_BACK,
                OPEN_TRANSACTION_ROLLED_BACK,
                ROLLBACK_UNKNOWN,
            )

            try:
                await session.execute_worksheet(
                    "ROLLBACK", role=identity.active_role, affected_rows=False, max_rows=None
                )
            except Exception:
                results[-1].result.warnings.append(ROLLBACK_UNKNOWN)
            else:
                results[-1].result.warnings.append(
                    OPEN_TRANSACTION_ROLLED_BACK
                    if results[-1].result.success
                    else FAILED_TRANSACTION_ROLLED_BACK
                )
        return results
