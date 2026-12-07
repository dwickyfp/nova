"""``query_execute`` — the assistant's one read-only tool (T-C1/T-C2/T-C3).

Non-negotiable properties (spec §5, §7):

* **Delegate-first.** The tool runs on the *requesting user's* connection —
  ``username`` / ``encrypted_password`` / ``active_role`` / ``session_id`` from
  the authenticated request — so StarRocks RBAC is the authorization source of
  truth. There is no service-identity fallback.
* **In-process.** It calls ``query_service.execute_statements`` directly. It
  never imports ``asyncmy`` or ``app.core.database``, never opens a socket, and
  never calls ``POST /api/v1/query/execute``.
* **No auto-confirm.** ``confirm_destructive=False`` is hard-coded; a
  destructive statement can never be approved by a grant.
* **Bounded.** ``ASSISTANT_MAX_ROWS`` is passed as ``max_rows`` so the cap is
  applied at fetch time, not after the rows are in memory.
* **Redacted everywhere.** The SQL preview is redacted SQL; the model
  context receives columns + a bounded preview + a row count, with
  credential-shaped values redacted value-level before they enter it; a
  result-channel engine error is redacted with the same shared helper before it
  reaches either the audit row or the tool outcome; the audit row carries the
  redacted statement and never result rows.
"""

from __future__ import annotations

import json
import logging
import re
from typing import Any

from app.common.audit import write_audit_log
from app.common.sql_guard import redact_sql_credentials, strip_sql_comments
from app.core.security import session_can_connect
from app.modules.assistant.data_evidence import sql_evidence_kind
from app.modules.assistant.schemas import ToolClassification
from app.modules.assistant.tools import (
    ToolInvocation,
    ToolOutcome,
    policy,
    report_tool_progress,
)
from app.modules.assistant.tools.redaction import redact_rows
from app.sql_frontend.engine import current_engine

logger = logging.getLogger(__name__)

#: Result-row cap (spec §9). Below the API's 500 default, because rows are
#: context tokens. Applied at fetch time via ``max_rows``.
ASSISTANT_MAX_ROWS = 100

#: Characters of the preview handed to the model. The preview is bounded
#: independently of ``ASSISTANT_MAX_ROWS`` so a wide result cannot spend the
#: context window on one call; truncation is marked explicitly.
ASSISTANT_MAX_PREVIEW_CHARS = 4000

#: A conservative upper bound on a single cell, so one enormous cell cannot
#: dominate the preview. Truncated cells are marked.
ASSISTANT_MAX_CELL_CHARS = 500

#: The engine's privilege-denied error numbers. 5203 is "Access denied"; the
#: neighbouring 52xx family is StarRocks' authorization range. A privilege
#: error terminates the tool for that statement — no retry with elevated
#: credentials (spec §5.3).
_PRIVILEGE_ERROR_CODES = (5203,)

#: MySQLError carries ``args[0]`` as the numeric code; StarRocks' own messages
#: also embed ``(5203)`` in text. Both forms are checked.
_ENGINE_DENIED_MARKERS = ("access denied", "denied", "permission")

_TOOL_PARAMETERS = {
    "type": "object",
    "properties": {
        "sql": {
            "type": "string",
            "description": (
                "A single read-only SQL statement (SELECT, WITH … SELECT, SHOW, "
                "DESCRIBE, EXPLAIN), or a standalone USE ROLE/SET ROLE naming "
                "one role granted to the user."
            ),
        },
        "purpose": {
            "type": "string",
            "description": "One short sentence on why this query answers the question.",
        },
    },
    "required": ["sql"],
}


_STARROCKS_DESCRIPTION = (
    "Run one read-only StarRocks SELECT/SHOW/DESCRIBE/EXPLAIN on the user's "
    "connection for explicit SQL, schema inspection, or data outside a semantic "
    "model. Do not use for governed metrics defined by semantic_query. "
    "To list SQL views, SELECT TABLE_NAME FROM information_schema.views with "
    "TABLE_SCHEMA filtered to the requested database; SHOW VIEWS is unsupported. "
    "Use SHOW CREATE VIEW db.view_name to inspect a view definition. "
    "Queries run as the active role the user picked in LakeSpace. "
    "USE ROLE or SET ROLE switches the session to one granted role after approval. "
    "When access is denied and another of the user's assigned_roles may allow "
    "it, offer that switch, run it alone, then retry; never a role outside "
    "assigned_roles, and say which role is active now. "
    "Destructive and DDL statements are refused."
)

#: The same guidance on the LakeSpace engine, whose discovery is ``SHOW`` and
#: ``DESCRIBE`` and whose ``information_schema`` columns are lowercase
#: (grammar/ddl.md §7). The StarRocks spelling would fail there.
_LAKESPACE_DESCRIPTION = (
    "Run one read-only LakeSpace SELECT, SHOW, DESCRIBE or EXPLAIN on the user's "
    "own session for explicit SQL, schema inspection, or data outside a semantic "
    "model. Do not use for governed metrics defined by semantic_query. "
    "Name objects database.schema.object. To list views, SHOW VIEWS IN SCHEMA "
    "database.schema; for a table's or view's columns, DESCRIBE TABLE or DESCRIBE "
    "VIEW with its full name. information_schema views have lowercase columns "
    "(name, database_name, schema_name). Write DESCRIBE, not DESC. "
    "Queries run as the active role the user picked in LakeSpace and show only what "
    "that role may read. "
    "USE ROLE switches the session to one granted role after approval. "
    "When access is denied and another of the user's assigned_roles may allow "
    "it, offer that switch, run it alone, then retry; never a role outside "
    "assigned_roles, and say which role is active now. "
    "Destructive and DDL statements are refused."
)


def _is_show_views(statements: list[str]) -> bool:
    """One ``SHOW VIEWS`` statement, which the tool answers with a repair hint.

    A form the policy's lexical deny layer refuses (a leading comment, a second
    statement) is not this case and is refused as before.
    """
    return (
        len(statements) == 1
        and policy.lexically_allowed(statements[0])
        and re.match(r"SHOW\s+VIEWS\b", strip_sql_comments(statements[0]).strip(), re.IGNORECASE)
        is not None
    )


class QueryExecuteTool:
    """The ``query_execute`` assistant tool.

    ``classification`` is a *property* (not a stored attribute) because it is
    per-invocation: a payload containing a denied statement must not be
    pre-classified as read-only. The loop reads it once, before consent, which
    is exactly the point of the Stage B boundary.

    The property reads state written by the most recent :meth:`preview`. That
    is safe on the single-threaded event loop the loop runs on: ``service.py``
    calls ``tool.preview(invocation)`` and then ``tool.classification`` with no
    ``await`` between them, so no other task can interleave a different
    invocation. :meth:`run` re-classifies from the invocation it is given and
    never relies on the property, so a stale value could never change what is
    executed — only the card the user sees.
    """

    name = "query_execute"
    parameters = _TOOL_PARAMETERS
    #: Explicit: running SQL touches the user's data and always needs approval
    #: (unless a conversation grant covers it). Stated rather than relying on the
    #: default so the contract is visible next to the tool it governs.
    requires_consent = True

    @property
    def description(self) -> str:
        """The model's guidance in the SQL of the engine this process runs."""
        if current_engine().analyzes_statements:
            return _LAKESPACE_DESCRIPTION
        return _STARROCKS_DESCRIPTION

    def __init__(self, *, max_rows: int = ASSISTANT_MAX_ROWS) -> None:
        self.max_rows = max_rows
        self._classification: ToolClassification = "read_only"

    @property
    def classification(self) -> ToolClassification:
        return self._classification

    def preview(self, invocation: ToolInvocation) -> str:
        """Return the redacted SQL shown in the approval card.

        The preview is redacted with the shared helper; the statement never
        leaves this method in raw form. Classification is computed here so the
        loop can consult ``classification`` straight after ``preview``.
        """
        sql = _sql_from(invocation)
        self._classification = self.classification_for(invocation)
        return _safe_redact(sql)

    def classification_for(self, invocation: ToolInvocation) -> ToolClassification:
        sql = _sql_from(invocation)
        try:
            if _requested_role(sql) is not None:
                return "session_change"
        except ValueError:
            return "denied"
        if not sql:
            return "denied"
        from app.common.sql_guard import split_sql_statements

        if current_engine().analyzes_statements:
            # Only the engine classifies here (``classify``); until it has,
            # the payload is never read-only.
            return "destructive"
        if _is_show_views(split_sql_statements(sql)):
            # Answered with a repair hint; nothing reaches the engine.
            return "read_only"
        return policy.tool_classification(sql)

    async def classify(self, invocation: ToolInvocation, context: Any) -> ToolClassification:
        """The classification consent is decided on (W5 R11).

        On an engine that analyses statements, the engine classifies the
        payload on the caller's own session; elsewhere this is
        :meth:`classification_for`. ``run`` asks the engine again before
        anything executes, so a payload that changed between consent and run
        is classified as it runs.
        """
        classification = self.classification_for(invocation)
        if classification in ("session_change", "denied") or not (
            current_engine().analyzes_statements
        ):
            return classification
        classification, _ = await _classify_on_engine(_sql_from(invocation), context)
        self._classification = classification
        return classification

    async def run(self, invocation: ToolInvocation, context: Any) -> ToolOutcome:
        """Execute the payload on the requesting user's connection."""
        sql = _sql_from(invocation)
        if not sql or not sql.strip():
            return ToolOutcome(ok=False, summary="", error="No SQL was provided.")

        user = getattr(context, "user", None) or {}
        username = user.get("username")
        encrypted_password = str(user.get("encrypted_password") or "")
        if not username or not session_can_connect(encrypted_password):
            # Without the requesting user's credential there is no delegate-first
            # path. Refuse rather than fall back to a service identity.
            return ToolOutcome(
                ok=False,
                summary="",
                error="No user connection is available for this tool call.",
            )

        if getattr(context, "agent_id", None):
            detail = (
                "Free-form SQL is unavailable in Studio business agents. Use describe_agent "
                "for available data, a bound Semantic View for business metrics, or a "
                "configured business tool. Use Astro for database exploration."
            )
            await self._audit(
                context=context,
                username=username,
                sql=_safe_redact(sql),
                status="DENIED",
                decision="denied",
                error_message=detail,
                rows_affected=0,
            )
            return ToolOutcome(ok=False, summary="", error=detail, error_class="POLICY_VIOLATION")

        from app.common.sql_guard import split_sql_statements

        statements = split_sql_statements(sql)
        if not statements:
            return ToolOutcome(ok=False, summary="", error="No SQL was provided.")

        try:
            requested_role = _requested_role(sql)
        except ValueError:
            requested_role = None
        if requested_role is not None:
            return await self._switch_role(requested_role, sql, context)

        on_engine = current_engine().analyzes_statements
        # The engine has no SHOW VIEWS, so the grammar refuses it; answer with
        # the supported spelling instead of a bare refusal. Nothing executes.
        if not on_engine and _is_show_views(statements):
            detail = (
                "StarRocks does not support SHOW VIEWS. Query TABLE_NAME from "
                "information_schema.views, filtering TABLE_SCHEMA to the requested database. "
                "For one view's definition, use SHOW CREATE VIEW db.view_name."
            )
            await self._audit(
                context=context,
                username=username,
                sql=_safe_redact(sql),
                status="ERROR",
                decision="approved",
                error_message=detail,
                rows_affected=0,
            )
            return ToolOutcome(
                ok=False,
                summary="",
                error=detail,
                error_class="UNSUPPORTED_SQL",
                recoverable=True,
            )

        classification, decisions = (
            await _classify_on_engine(sql, context)
            if on_engine
            else policy.classify_statements(statements)
        )
        self._classification = classification

        safe_sql = _safe_redact(sql)
        report_tool_progress(
            context,
            stage="validating_sql",
            text="Validating the query",
            sql_preview=safe_sql,
        )

        if classification != "read_only":
            offending = next((d for d in decisions if not d.allowed), None)
            reason = offending.reason if offending else "The statement is not read-only."
            redacted_sql = safe_sql
            await self._audit(
                context=context,
                username=username,
                sql=redacted_sql,
                status="DENIED",
                decision="denied",
                error_message=reason,
                rows_affected=0,
            )
            return ToolOutcome(ok=False, summary="", error=reason)

        from app.modules.query.service import query_service

        report_tool_progress(
            context,
            stage="executing_sql",
            text="Running the query",
            sql_preview=safe_sql,
        )
        try:
            results = await query_service.execute_statements(
                tenant=user.get("tenant", "default"),
                security_context_version=user.get("security_context_version", 1),
                sql=sql,
                username=username,
                encrypted_password=encrypted_password,
                database=_context_value(context, "database"),
                schema=_context_value(context, "schema_name"),
                role=_active_role(context),
                max_rows=self.max_rows,
                session_id=_context_value(context, "audit_session_id"),
                confirm_destructive=False,
                file_id=_context_value(context, "workspace_file_id"),
            )
        except Exception as exc:  # noqa: BLE001 - surfaced as a tool failure
            # An engine privilege error terminates: no elevated retry (§5.3).
            await self._audit(
                context=context,
                username=username,
                sql=_safe_redact(sql),
                status="ERROR",
                decision="approved",
                error_message=_engine_error_text(exc),
                rows_affected=0,
            )
            return ToolOutcome(
                ok=False,
                summary="",
                error="The query failed before it could run.",
            )

        if not results:
            return ToolOutcome(ok=False, summary="", error="The query returned no result.")

        # Serialized per-thread: the loop sends one statement at a time, but a
        # payload may still be multi-statement. Feed the model a bounded summary
        # of every result, and fail if any statement errored.
        rendered: list[str] = []
        failed: str | None = None
        total_rows = 0
        for result in results:
            if result.error:
                failed = result.error
                break
            rendered.append(_render_result(result))
            total_rows += result.row_count or 0

        if failed is not None:
            # One redacted value feeds both sinks. The engine message can echo
            # the executed statement, which for an ``@stage`` query carries the
            # injected credentials, so it is redacted at the source — the audit
            # row and the SSE frame both read this variable and cannot drift.
            # Classification reads the raw message: redaction is value-only and
            # must not be able to flip ``_is_privilege_error`` (spec §5.3).
            privileged = _is_privilege_error(failed)
            redacted_error = _safe_redact(failed)
            await self._audit(
                context=context,
                username=username,
                sql=_safe_redact(sql),
                status="ERROR",
                decision="approved",
                error_message=redacted_error,
                rows_affected=0,
            )
            if privileged:
                from app.modules.assistant.access_denied import access_denied_detail

                refusal = await access_denied_detail(
                    user, failed, sql, _context_value(context, "database"),
                )
                return ToolOutcome(
                    ok=False,
                    summary="",
                    error="The database denied this query for your user.",
                    error_class="ACCESS_DENIED" if refusal else None,
                    metadata={"access_denied": refusal} if refusal else {},
                )
            return ToolOutcome(ok=False, summary="", error=redacted_error)

        await self._audit(
            context=context,
            username=username,
            sql=_safe_redact(sql),
            status="SUCCESS",
            decision="approved",
            error_message=None,
            rows_affected=total_rows,
        )

        summary = "\n".join(rendered)
        report_tool_progress(
            context,
            stage="query_completed",
            text=f"Retrieved {total_rows} row{'s' if total_rows != 1 else ''}",
            sql_preview=safe_sql,
        )
        # Expose the first tabular result to Agent Studio's ``data_to_chart`` in
        # the same turn. Redacted at the source, like everything else that can
        # leave this tool. A context without the slot is left untouched.
        _expose_last_result(context, results, sql=safe_sql)
        # The grid the user reads has to come from here too: without it a plain
        # assistant answer that ran SQL has no table at all, only prose.
        return ToolOutcome(
            ok=True,
            summary=summary,
            table=_table_from_results(results),
            metadata={"evidence_kind": sql_evidence_kind(sql)},
        )

    async def _switch_role(self, role: str, sql: str, context: Any) -> ToolOutcome:
        from app.modules.auth.service import auth_service

        user = getattr(context, "user", None) or {}
        session_id = user.get("session_id")
        target = user.get("default_role") if role.upper() == "DEFAULT" else role
        try:
            _active_role(context)
            if not session_id or not target:
                raise ValueError("Missing session or role")
            switched = await auth_service.switch_role(session_id, target)
        except Exception:
            await self._audit(
                context=context,
                username=user.get("username", ""),
                sql=_safe_redact(sql),
                status="DENIED",
                decision="denied",
                rows_affected=0,
                error_message="The requested role could not be activated for this user.",
            )
            return ToolOutcome(
                ok=False,
                summary="",
                error_class="ACCESS_DENIED",
                error="The requested role could not be activated for this user.",
            )
        context.user = {**user, **switched}
        context.role = switched["active_role"]
        context.last_result = None
        await self._audit(
            context=context,
            username=user["username"],
            sql=_safe_redact(sql),
            status="SUCCESS",
            decision="approved",
            rows_affected=0,
            error_message=None,
        )
        return ToolOutcome(
            ok=True,
            summary=f"Active role changed to {context.role}. Subsequent queries use this role.",
            metadata={"security_context_changed": True},
        )

    async def _audit(
        self,
        *,
        context: Any,
        username: str,
        sql: str,
        status: str,
        decision: str,
        error_message: str | None,
        rows_affected: int,
    ) -> None:
        """Write the optional ``assistant_tool`` audit row (spec §7).

        Best-effort: an audit outage must not change the tool's outcome. The SQL
        passed here is already redacted, and no result rows are ever written.
        The conversation id is the ``session_id``, so these rows correlate with
        the execution rows ``QueryService`` writes.
        """
        try:
            await write_audit_log(
                event_type="assistant_tool",
                user_name=username,
                action=decision,
                object_type="assistant_tool",
                object_name=self.name,
                status=status,
                sql_text=sql,
                rewritten_sql=None,
                error_message=error_message,
                rows_affected=rows_affected,
                session_id=_context_value(context, "audit_session_id"),
                database_name=_context_value(context, "database"),
                schema_name=_context_value(context, "schema_name"),
                active_role=_active_role(context),
            )
        except Exception:
            logger.exception("Could not write the assistant_tool audit row")


def _table_from_results(results: list[Any]) -> dict[str, Any] | None:
    """Build the ``table`` content block for a plain SQL answer.

    The rows are redacted with the shared value-level redactor, so a
    credential-shaped cell never reaches the grid. ``title`` is left empty on
    purpose: a redacted statement is not a title, and the panel falls back to a
    neutral header rather than printing a mangled query.
    """
    from app.modules.assistant.tools.redaction import redact_rows

    for result in results:
        columns = list(getattr(result, "columns", []) or [])
        rows = list(getattr(result, "rows", []) or [])
        if not columns:
            continue
        safe_rows = redact_rows(columns, rows)
        return {
            "title": "",
            "columns": columns,
            "rows": [list(r) for r in safe_rows[:200]],
        }
    return None


def _expose_last_result(context: Any, results: list[Any], *, sql: str = "") -> None:
    """Record the first tabular result on the turn context, value-redacted.

    Used by Agent Studio's ``data_to_chart`` (the viz core charts and persists
    from this slot). Best-effort: a context without the attribute is a no-op,
    so the plain assistant path is unaffected.
    """
    if not hasattr(context, "last_result"):
        return
    for result in results:
        columns = list(getattr(result, "columns", []) or [])
        rows = list(getattr(result, "rows", []) or [])
        if not columns:
            continue
        context.last_result = {
            "title": "",
            "columns": columns,
            "rows": redact_rows(columns, rows),
            "sql": sql,
        }
        return


def _render_result(result: Any) -> str:
    """Render one ``QueryResult`` as bounded, value-redacted text.

    Columns + a bounded preview + a row count — never an unbounded set. Values
    are passed through the value-level redactor first, so a credential-shaped
    cell never reaches the model. The engine **warning** carries the same egress
    risk as the error: on a statement without a result set it can echo the
    executed engine SQL, so it is redacted with the shared redactor too.
    """
    if not result.columns:
        # A statement with no result set (affected rows only).
        return json.dumps(
            {
                "affected_rows": result.affected_rows,
                "warning": _safe_redact((result.warnings or [None])[0]),
            },
            default=str,
        )

    columns = list(result.columns)
    safe_rows = redact_rows(columns, list(result.rows))

    preview_rows: list[list] = []
    used = 0
    truncated = False
    for row in safe_rows:
        bounded_row = [_bounded_cell(cell) for cell in row]
        serialized = json.dumps(bounded_row, default=str)
        if used + len(serialized) > ASSISTANT_MAX_PREVIEW_CHARS:
            truncated = True
            break
        used += len(serialized)
        preview_rows.append(bounded_row)

    if truncated or len(preview_rows) < len(safe_rows):
        truncated = True

    return json.dumps(
        {
            "columns": columns,
            "row_count": result.row_count,
            "rows_returned": len(preview_rows),
            "truncated": truncated,
            "rows": preview_rows,
            # The first warning carries the role the statement actually ran
            # under when LakeSpace auto-selected a different granted role. Redacted
            # like the error, because a warning can echo the executed SQL.
            "warning": _safe_redact((result.warnings or [None])[0]),
        },
        default=str,
    )


def _bounded_cell(cell: Any) -> Any:
    if not isinstance(cell, str):
        return cell
    if len(cell) <= ASSISTANT_MAX_CELL_CHARS:
        return cell
    return cell[:ASSISTANT_MAX_CELL_CHARS] + "…[truncated]"


def _sql_from(invocation: ToolInvocation) -> str:
    value = invocation.arguments.get("sql")
    return value if isinstance(value, str) else ""


async def _classify_on_engine(
    sql: str, context: Any
) -> tuple[ToolClassification, list[policy.StatementDecision]]:
    """The policy's verdict from the engine's analysis as the caller (W5 R11)."""
    analysis = await policy.analyze_as_caller(
        sql,
        user=getattr(context, "user", None) or {},
        database=_context_value(context, "database"),
        engine=current_engine(),
    )
    if analysis is None:
        return "denied", [
            policy.StatementDecision(
                statement=sql,
                allowed=False,
                reason="The engine could not check the statement; nothing ran.",
            )
        ]
    return policy.classify_analysis(sql, analysis)


def _context_value(context: Any, name: str) -> str | None:
    value = getattr(context, name, None)
    return value if isinstance(value, str) and value else None


def _requested_role(sql: str) -> str | None:
    from app.common.identifiers import is_identifier
    from app.common.sql_guard import split_sql_statements, strip_sql_comments
    from app.proxy.session import parse_role_statement

    statements = split_sql_statements(sql)
    if len(statements) != 1:
        if any(parse_role_statement(strip_sql_comments(stmt)) is not None for stmt in statements):
            raise ValueError("Role changes must be separate statements")
        return None
    role = parse_role_statement(strip_sql_comments(statements[0]))
    if role and role.startswith("`") and role.endswith("`"):
        role = role[1:-1]
    if role is not None and not is_identifier(role):
        raise ValueError("Exactly one role name is required")
    return role


def _active_role(context: Any) -> str:
    """Resolve execution identity exclusively from the authenticated session."""
    from app.modules.access_control.security_context import SecurityContext

    return SecurityContext.from_session(getattr(context, "user", None) or {}).active_role


def _safe_redact(sql: str) -> str:
    """Redact, falling back to a refusal marker when redaction cannot complete.

    ``redact_sql_credentials`` fails closed when a credential value would
    survive; the tool must not turn that into a leak, and must not raise out of
    a preview. The marker says "unavailable", never the raw SQL.
    """
    if not sql:
        return sql
    try:
        return redact_sql_credentials(sql)
    except Exception:
        logger.warning("Assistant SQL preview could not be redacted; withholding it")
        return "[statement withheld: it could not be redacted]"


def _engine_error_text(error: Exception) -> str:
    """A short, value-free error message.

    The exception type plus, when present, the engine's numeric code. The raw
    message is not forwarded: it can echo the statement.
    """
    code = error.args[0] if error.args and isinstance(error.args[0], int) else None
    if code is not None:
        return f"{type(error).__name__} ({code})"
    return type(error).__name__


def _is_privilege_error(message: str) -> bool:
    lowered = message.lower()
    return "5203" in lowered or any(marker in lowered for marker in _ENGINE_DENIED_MARKERS)


#: Process-wide instance, registered by ``app.modules.assistant.registry``.
query_execute_tool = QueryExecuteTool()
