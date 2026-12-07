"""Checks of draft SQL as the caller, without running it.

The engine's own frontend parses, validates and binds the SQL on the
caller's session (W5 R11); the app parses nothing.
"""

from __future__ import annotations

import asyncio
from typing import Any

from app.common.sql_guard import redact_sql_credentials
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
        try:
            checks, verified = await _check_on_engine(sql, context)
        except Exception:
            return ToolOutcome(ok=False, summary="", error="SQL could not be checked safely.")
        valid, problem = all(c["valid"] for c in checks), None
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


#: A planning check is bounded; a slow catalog only means "not verified".
PLAN_TIMEOUT_SECONDS = 15.0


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


validate_sql_tool = ValidateSQLTool()
