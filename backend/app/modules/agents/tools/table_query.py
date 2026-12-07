"""``table_query``: one SELECT over the tables and columns bound to an agent.

The owner binds ``database.table`` and the columns the agent may use
(Configuration › Data, frame 11a). The model writes one SELECT;
``validate_bound_select`` refuses anything outside the binding (another table,
another column, ``*`` past the bound columns, writes, several statements,
table functions and system tables) before anything runs. The query then runs
through ``QueryService`` on the asking person's connection with their active
role, so the engine's grants, masks and row filters apply, and the row limit
and timeout are the ones every assistant query uses. The SQL is always part of
the answer.

On an engine that analyses statements the gateway checks the query instead
of the app's grammar (W5 R11): it binds the query on the asking person's own
session under the active role and reports, per table read, the columns the
query uses in any clause (``references``; STATEMENT_ANALYSIS.md, "Column
references"), and every function it calls by its canonical name
(``functions``), checked against the approved read-only built-ins. A query it
cannot report, over a view or a stage, with a table function or one the role
may not run, is refused.
"""

from __future__ import annotations

import logging
from dataclasses import fields
from typing import Any

from app.common.audit import write_audit_log
from app.core.security import session_can_connect
from app.modules.agents.resources import table_bindings, table_columns
from app.modules.assistant.data_evidence import sql_evidence_kind
from app.modules.assistant.schemas import ToolClassification
from app.modules.assistant.tools import ToolInvocation, ToolOutcome, report_tool_progress
from app.modules.assistant.tools.query_execute import (
    ASSISTANT_MAX_ROWS,
    _active_role,
    _context_value,
    _expose_last_result,
    _render_result,
    _safe_redact,
    _table_from_results,
)
from app.sql_frontend.binding.models import TableName
from app.sql_frontend.bound_select import SYSTEM_SCHEMAS, BoundSelect, validate_bound_select
from app.sql_frontend.errors import SemanticError
from app.sql_frontend.read_queries import ENGINE_READ_FUNCTIONS

logger = logging.getLogger(__name__)


class TableQueryTool:
    name = "table_query"
    description = (
        "Run one SELECT over the tables bound to this agent, using only their bound "
        "columns. Name tables as database.table and list columns explicitly. "
        "Writes, other tables, other columns and system tables are refused. "
        "Always show the SQL you ran in the answer."
    )
    parameters = {
        "type": "object",
        "properties": {"sql": {"type": "string", "description": "One SELECT statement."}},
        "required": ["sql"],
        "additionalProperties": False,
    }
    classification: ToolClassification = "read_only"
    requires_consent = True

    def __init__(self, bindings: dict | None = None) -> None:
        self.tables = table_bindings(bindings)

    def preview(self, invocation: ToolInvocation) -> str:
        return _safe_redact(_sql(invocation))

    async def run(self, invocation: ToolInvocation, context: Any) -> ToolOutcome:
        sql = _sql(invocation).strip()
        user = getattr(context, "user", None) or {}
        username = user.get("username")
        encrypted = str(user.get("encrypted_password") or "")
        if not sql:
            return ToolOutcome(ok=False, summary="", error="No SQL was provided.", recoverable=True)
        if not username or not session_can_connect(encrypted):
            return ToolOutcome(ok=False, summary="",
                               error="No user connection is available for this tool call.")
        safe_sql = _safe_redact(sql)
        report_tool_progress(context, stage="validating_sql", text="Checking the query",
                             sql_preview=safe_sql)
        session = {**user, "active_role": _active_role(context)}
        try:
            checked = await _check(sql, self.tables, session)
        except SemanticError as error:
            reason = str(error)
            await self._audit(context, username, safe_sql, "DENIED", "denied", reason, 0)
            return ToolOutcome(ok=False, summary=f"SQL: {safe_sql}", error=reason,
                               error_class="POLICY_VIOLATION", recoverable=True,
                               trace_detail={"sql": safe_sql})

        from app.modules.query.service import query_service

        report_tool_progress(context, stage="executing_sql", text="Running the query",
                             sql_preview=safe_sql)
        try:
            results = await query_service.execute_statements(
                tenant=user.get("tenant", "default"),
                security_context_version=user.get("security_context_version", 1),
                sql=checked.sql,
                username=username,
                encrypted_password=encrypted,
                database=None,
                schema=None,
                role=session["active_role"],
                max_rows=ASSISTANT_MAX_ROWS,
                session_id=_context_value(context, "audit_session_id"),
                confirm_destructive=False,
            )
        except Exception as error:  # noqa: BLE001 - surfaced as a tool failure
            await self._audit(context, username, safe_sql, "ERROR", "approved",
                              type(error).__name__, 0)
            return ToolOutcome(ok=False, summary=f"SQL: {safe_sql}",
                               error="The query failed before it could run.",
                               trace_detail={"sql": safe_sql})
        failed = next((result.error for result in results if result.error), None)
        if failed is not None or not results:
            message = _safe_redact(failed or "The query returned no result.")
            await self._audit(context, username, safe_sql, "ERROR", "approved", message, 0)
            return ToolOutcome(ok=False, summary=f"SQL: {safe_sql}", error=message,
                               trace_detail={"sql": safe_sql})
        rows = sum(result.row_count or 0 for result in results)
        await self._audit(context, username, safe_sql, "SUCCESS", "approved", None, rows)
        _expose_last_result(context, results, sql=safe_sql)
        rendered = "\n".join(_render_result(result) for result in results)
        return ToolOutcome(
            ok=True,
            summary=f"SQL (show this in the answer):\n```sql\n{safe_sql}\n```\n{rendered}",
            table=_table_from_results(results),
            trace_detail={"sql": safe_sql, "tables": list(checked.tables)},
            metadata={"evidence_kind": sql_evidence_kind(sql), "sql": safe_sql},
        )

    async def _audit(self, context: Any, username: str, sql: str, status: str,
                     decision: str, error: str | None, rows: int) -> None:
        try:
            await write_audit_log(
                event_type="assistant_tool", user_name=username, action=decision,
                object_type="assistant_tool", object_name=self.name, status=status,
                sql_text=sql, rewritten_sql=None, error_message=error, rows_affected=rows,
                session_id=_context_value(context, "audit_session_id"),
                database_name=None, schema_name=None, active_role=_active_role(context),
            )
        except Exception:
            logger.exception("Could not write the table_query audit row")


async def _columns(user: dict, name: TableName) -> tuple[str, ...]:
    return await table_columns(user, name)


async def _check(sql: str, bindings: dict, user: dict) -> BoundSelect:
    """The binding check: the engine's own where it analyses statements."""
    from app.sql_frontend.engine import current_engine

    engine = current_engine()
    if engine.analyzes_statements:
        return await check_on_engine(sql, bindings, user, engine)
    return await validate_bound_select(sql, bindings, lambda name: _columns(user, name))


#: Effects a bound read may have; anything else is refused.
_READ_EFFECTS = frozenset({"reads_data"})


async def check_on_engine(sql: str, bindings: dict, user: dict, engine: Any) -> BoundSelect:
    """Check ``sql`` against ``bindings`` (``"db.table"`` → columns) with the gateway.

    The gateway binds the query on ``user``'s session under its active role and
    reports each table it reads with the columns it uses in any clause, ``*``
    expanded and output aliases not counted, and every function it calls by
    its canonical name, which must be an approved read-only built-in. Tables
    compare on their database and table parts. Anything the gateway cannot
    report is refused; nothing falls back to the app's grammar. Raises
    ``SemanticError``.
    """
    from app.modules.access_control.security_context import SecurityContext

    allowed = {key.casefold(): {c.casefold() for c in cols} for key, cols in bindings.items()}
    try:
        identity = SecurityContext.from_session(user)
        async with engine.connect_as_caller(
            identity.principal, "", identity=identity
        ) as session:
            analysis = await session.analyze(sql, bind=True, references=True)
    except Exception as error:  # noqa: BLE001 - an unanswered check refuses
        raise SemanticError("The query could not be checked") from error
    statements = analysis.statements
    if analysis.error is not None or len(statements) != 1:
        raise SemanticError("The query is not one valid SELECT statement")
    statement = statements[0]
    if statement.error is not None:
        raise SemanticError(f"The query cannot run: {statement.error.message}")
    effects = {f.name for f in fields(statement.effects) if getattr(statement.effects, f.name)}
    if (statement.kind != "query" or not statement.read_only or statement.carries_secret
            or effects - _READ_EFFECTS):
        raise SemanticError("Only one SELECT over the agent's tables can run")
    if statement.references is None:
        why = statement.references_error.message if statement.references_error else (
            "its columns could not be checked")
        raise SemanticError(f"Only the agent's tables can be queried: {why}")
    if statement.functions is None:
        why = statement.functions_error.message if statement.functions_error else (
            "its functions could not be checked")
        raise SemanticError(f"Only approved read-only built-in functions can run: {why}")
    refused = sorted(set(statement.functions) - ENGINE_READ_FUNCTIONS)
    if refused:
        raise SemanticError(
            f"Query function is not an approved read-only built-in: {', '.join(refused)}")
    tables: list[str] = []
    used: set[str] = set()
    for reference in statement.references:
        parts = reference.table.split(".")
        if len(parts) != 3:
            raise SemanticError(f"{reference.table} is not a table this agent may use")
        database, schema, table = parts
        if database.casefold() in SYSTEM_SCHEMAS or schema.casefold() in SYSTEM_SCHEMAS:
            raise SemanticError(f"System tables cannot be queried: {reference.table}")
        key = f"{database}.{table}".casefold()
        if key not in allowed:
            raise SemanticError(f"{database}.{table} is not a table this agent may use")
        for column in reference.columns:
            if column.casefold() not in allowed[key]:
                raise SemanticError(
                    f"{database}.{table}.{column} is not a column this agent may use")
            used.add(column.casefold())
        tables.append(key)
    if not tables:
        raise SemanticError("The query reads none of the agent's tables")
    return BoundSelect(sql=sql, tables=tuple(sorted(set(tables))), columns=tuple(sorted(used)))


def _sql(invocation: ToolInvocation) -> str:
    value = invocation.arguments.get("sql")
    return value if isinstance(value, str) else ""
