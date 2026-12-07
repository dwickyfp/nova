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
"""

from __future__ import annotations

import logging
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
from app.sql_frontend.bound_select import validate_bound_select
from app.sql_frontend.errors import SemanticError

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
            checked = await validate_bound_select(
                sql, self.tables, lambda name: _columns(session, name))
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


def _sql(invocation: ToolInvocation) -> str:
    value = invocation.arguments.get("sql")
    return value if isinstance(value, str) else ""
