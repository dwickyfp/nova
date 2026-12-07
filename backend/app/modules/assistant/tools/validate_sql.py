"""Checks of draft SQL as the caller, without running it.

On an engine that analyses statements (the LakeSpace engine, W5 R11) its own
frontend parses, validates and binds the SQL on the caller's session, and
the app parses nothing. Elsewhere the app's grammar checks the syntax and the
engine plans one read statement as the caller.
"""

from __future__ import annotations

import asyncio
import re
from typing import Any

from app.common.sql_guard import redact_sql_credentials, split_sql_statements
from app.core.security import session_can_connect
from app.modules.assistant.schemas import ToolClassification
from app.modules.assistant.tools import ToolInvocation, ToolOutcome
from app.sql_frontend.engine import current_engine

#: The most statements one check takes.
MAX_STATEMENTS = 8


def _screen(sql: str) -> None:
    """Refuse a draft that is empty, too long or holds a credential."""
    if not sql.strip() or len(sql) > 16000:
        raise ValueError("Provide SQL of 1 to 16000 characters.")
    screened = sql.replace("'<temporary_password>'", "''")
    if redact_sql_credentials(screened) != screened:
        raise ValueError("Use placeholders instead of credentials in SQL drafts.")


def check_sql(sql: str) -> list[dict[str, Any]]:
    _screen(sql)
    statements = split_sql_statements(sql)
    if not 1 <= len(statements) <= MAX_STATEMENTS:
        raise ValueError("Validate at most eight statements at once.")
    checks = []
    from app.sql_frontend.analysis.validation import validate_action
    from app.sql_frontend.ast.builder import ast_builders
    from app.sql_frontend.ast.statements import NativeStatement, StageAwareStatement
    from app.sql_frontend.parser import parse_statement

    for index, stmt in enumerate(statements, 1):
        errors: list[str] = []
        dialect = "StarRocks 4.1"
        try:
            parsed = parse_statement(stmt)
            if type(parsed.statement_context).__name__ == "CreateWarehouseStatementContext":
                raise ValueError("LakeSpace warehouse creation is not supported")
            statement = ast_builders.build(parsed)
            if isinstance(statement, StageAwareStatement):
                dialect = "LakeSpace stage"
            elif not isinstance(statement, NativeStatement):
                validate_action(statement)
                dialect = "LakeSpace " + type(statement).__name__.removesuffix("Statement")
        except ValueError as exc:
            errors = [str(exc)[:500]]
        checks.append(
            {"statement": index, "valid": not errors, "dialect": dialect, "errors": errors}
        )
    return checks


class ValidateSQLTool:
    name = "validate_sql"
    description = (
        "Check draft SQL without running it. The database checks each statement's syntax, and "
        "checks as the active role that the tables and columns a query reads exist and may be "
        "read; nothing runs and no row is read. Supports '<temporary_password>' placeholders."
    )
    parameters = {
        "type": "object",
        "properties": {"sql": {"type": "string"}},
        "required": ["sql"],
        "additionalProperties": False,
    }
    classification: ToolClassification = "read_only"
    requires_consent = False

    def preview(self, invocation: ToolInvocation) -> str:
        return "Check the SQL without running it"

    async def run(self, invocation: ToolInvocation, context: Any) -> ToolOutcome:
        sql = invocation.arguments.get("sql")
        if not isinstance(sql, str):
            return ToolOutcome(ok=False, summary="", error="SQL is required.")
        if current_engine().analyzes_statements:
            try:
                checks, verified = await _check_on_engine(sql, context)
            except Exception:
                return ToolOutcome(ok=False, summary="", error="SQL could not be checked safely.")
            valid, problem = all(c["valid"] for c in checks), None
        else:
            try:
                checks = check_sql(sql)
            except Exception:
                return ToolOutcome(ok=False, summary="", error="SQL could not be checked safely.")
            valid = all(c["valid"] for c in checks)
            verified, problem = (
                await _plan_as_caller(sql, context) if valid and len(checks) == 1 else (False, None)
            )
        if problem:
            checks[0]["valid"] = False
            checks[0]["errors"] = [problem]
        return ToolOutcome(
            ok=True,
            summary=(
                "The database could not plan this SQL for the active role: " + problem
                if problem else
                "Syntax checked and the database planned it for the active role; nothing ran."
                if verified else
                "Syntax checked; tables and columns have not been verified."
            ),
            data={
                "valid": valid and not problem,
                "statements": checks,
                "executed": False,
                "objects_verified": verified,
            },
        )


_READ = re.compile(r"^\s*(?:SELECT|WITH)\b", re.IGNORECASE)
#: A table function as a source (FILES(...), TABLE(...), ...): planning it can
#: reach outside storage, so such SQL is never planned without consent.
_TABLE_FUNCTION = re.compile(
    r"(?:\bFROM|\bJOIN)\s*(?:LATERAL\s+)?[\w.`]+\s*\("
    # A comma-joined source inside the FROM clause, before WHERE and the rest.
    r"|(?:\bFROM|\bJOIN)\b(?:(?!\b(?:WHERE|GROUP|ORDER|HAVING|LIMIT|UNION)\b)[^;])*?,"
    r"\s*(?:LATERAL\s+)?[\w.`]+\s*\((?![^()]*\bSELECT\b)"
    r"|\b(?:FILES|TABLE)\s*\(",
    re.IGNORECASE,
)
#: A planning check is bounded; a slow catalog only means "not verified".
PLAN_TIMEOUT_SECONDS = 15.0


async def _plan_as_caller(sql: str, context: Any) -> tuple[bool, str | None]:
    """Ask the database to plan one read statement as the caller (EXPLAIN only).

    It checks that the tables and columns exist and that the active role may
    read them, without running the query or reading a row. Stage references are
    left out: planning them would resolve storage credentials.
    """
    from app.common.sql_guard import strip_sql_comments
    from app.core.exceptions import StarRocksError
    from app.modules.assistant.tools.query_execute import (
        _active_role,
        _context_value,
        _is_privilege_error,
        _safe_redact,
    )
    from app.modules.query.service import query_service

    statement = strip_sql_comments(sql).strip()
    user = getattr(context, "user", None) or {}
    if (
        not _READ.match(statement)
        or "@" in statement
        or _TABLE_FUNCTION.search(statement)
        or not user.get("username")
        or not session_can_connect(user.get("encrypted_password"))
    ):
        return False, None
    try:
        result = await asyncio.wait_for(
            query_service.explain(
                sql=statement,
                username=user["username"],
                encrypted_password=user["encrypted_password"],
                database=_context_value(context, "database"),
                schema=_context_value(context, "schema_name"),
                role=_active_role(context),
            ),
            timeout=PLAN_TIMEOUT_SECONDS,
        )
    except StarRocksError as exc:
        # The engine answered and refused the plan: that is the check's result.
        # Without an engine code the connection failed, which verifies nothing.
        if exc.engine_code is None:
            return False, None
        return True, _plan_problem(exc.message, _is_privilege_error, _safe_redact)
    except Exception:  # noqa: BLE001 - an unplanned check is "not verified", not a failure
        return False, None
    if not result.error:
        return True, None
    return True, _plan_problem(result.error, _is_privilege_error, _safe_redact)


async def _check_on_engine(sql: str, context: Any) -> tuple[list[dict[str, Any]], bool]:
    """The engine's own analysis of ``sql`` on the caller's session (W5 R11).

    Each statement is parsed and validated, and a query is bound under the
    caller's active role, which checks that its tables and columns exist and
    may be read; nothing runs and no row is read. The objects are verified
    when every statement is a query that bound. A missing object and one the
    role may not use read the same, as the engine words them.
    """
    from app.modules.access_control.security_context import SecurityContext
    from app.modules.assistant.tools.query_execute import _context_value, _safe_redact

    _screen(sql)
    identity = SecurityContext.from_session(getattr(context, "user", None) or {})
    async with current_engine().connect_as_caller(
        identity.principal, "", identity=identity,
        database=_context_value(context, "database"),
    ) as session:
        analysis = await asyncio.wait_for(
            session.analyze(sql, bind=True), timeout=PLAN_TIMEOUT_SECONDS
        )

    def problem(error: Any) -> list[str]:
        return [str(_safe_redact(error.message))[:500]] if error else []

    if analysis.error is not None:
        return [{"statement": 1, "valid": False, "dialect": "LakeSpace",
                 "errors": problem(analysis.error)}], False
    if not 1 <= len(analysis.statements) <= MAX_STATEMENTS:
        raise ValueError("Validate at most eight statements at once.")
    checks = [
        {"statement": s.index + 1, "valid": s.error is None,
         "dialect": f"LakeSpace {s.kind}", "errors": problem(s.error)}
        for s in analysis.statements
    ]
    verified = all(s.error is None and s.columns is not None for s in analysis.statements)
    return checks, verified


def _plan_problem(message: str, denied: Any, redact: Any) -> str:
    if denied(message):
        return "the active role may not read one of these tables."
    return str(redact(message))[:300]


validate_sql_tool = ValidateSQLTool()
