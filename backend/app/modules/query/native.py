"""Statements on the LakeSpace engine (W5 R11): the gateway parses, the app does not.

On an engine whose ``analyzes_statements`` holds, ``QueryService`` hands a
statement to the caller's gateway session. ``AnalyzeStatements`` with binding
on that session gives its kind and effects, which decide the destructive
confirmation and fill the result and the audit; then the statement runs on the
same session as the caller's active role. The engine applies grants, row
filters and masks itself.

The app keeps only what it owns (coordinator decisions, 6 December 2026):

* ``CREATE``, ``ALTER`` and ``DROP USER``, from the analysis's ``user``
  detail, applied through the user store (``app.modules.auth.user_ddl``);
* tasks the app scheduler owns: a Python body, a graph after an app task, and
  ``ALTER``, ``DROP`` or ``EXECUTE TASK`` of an app task, from the analysis's
  ``task`` and ``task_alter`` details
  (``app.modules.task_orchestration.gateway_ddl``);
* ``CREATE MODEL ... AS query``, from the analysis's ``model`` detail: the
  app's ML engine trains it as the caller after the gateway's
  ``AuthorizeCreateModel`` (``app.modules.ml_engine.gateway_models``).
* ``CALL SYSTEM$...``, from the analysis's ``procedure`` detail: the app
  creates a semantic view from Ossie YAML after the gateway's
  ``AuthorizeCreateSemanticView``, or reads one back as Ossie YAML
  (``app.modules.intelligence.ossie_procedures``).

The gateway answers ``TABLE(FORECAST(...))`` and ``TABLE(PREDICT(...))`` itself,
asking the app's internal ML API as the caller
(``app.modules.ml_engine.engine_api``). The app's own ML syntax
(``CREATE ML_MODEL``, ``ML_PREDICT``, ``ML_FORECAST``, ``ML_MATERIALIZE``) is
refused before any analysis with ``ML_SYNTAX_REFUSED``, which names the
LakeSpace forms; it stays on StarRocks until step 11.
Everything else, AI functions included, runs on the gateway.
"""

from __future__ import annotations

import re
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import asdict
from typing import Any

from app.common.audit import write_audit_log
from app.core.exceptions import ForbiddenSQLError
from app.modules.access_control.security_context import SecurityContext
from app.modules.query.repository import QueryResult
from app.modules.query.sql_pipeline import redact_for_output
from app.sql_frontend.analysis.effects import PlanEffects, confirmation_policy
from app.sql_frontend.engine.analysis import AnalysisError, AnalyzedStatement
from app.sql_frontend.errors import ConfirmationRequiredError

#: The app's own ML syntax. On the LakeSpace engine it is refused with
#: ``ML_SYNTAX_REFUSED``; a lexical check is enough to recognise it.
_ML = re.compile(
    r"^\s*CREATE\s+ML_MODEL\b|\bML_(?:PREDICT|FORECAST|MATERIALIZE)\s*\(",
    re.IGNORECASE,
)
_TASK_KINDS = frozenset({"alter task", "drop task", "execute task"})


#: Why the app's ML syntax is refused on LakeSpace, with the forms that replace it.
ML_SYNTAX_REFUSED = (
    "CREATE ML_MODEL, ML_PREDICT, ML_FORECAST and ML_MATERIALIZE are not LakeSpace SQL. "
    "Train with CREATE MODEL name TYPE = ... AS query, score rows with "
    "SELECT * FROM TABLE(PREDICT(MODEL => name, INPUT => (query))) and forecast with "
    "SELECT * FROM TABLE(FORECAST(MODEL => name, HORIZON => n)); "
    "CREATE TABLE ... AS SELECT * FROM TABLE(PREDICT(...)) keeps the scores."
)


def is_ml_statement(sql: str) -> bool:
    """The app's own ML syntax (see ``ML_SYNTAX_REFUSED``)."""
    from app.common.sql_guard import _blank_string_literals, strip_sql_comments

    return bool(_ML.search(_blank_string_literals(strip_sql_comments(sql))))


def _failure(sql: str, message: str, code: str, item: AnalyzedStatement | None = None,
             ) -> QueryResult:
    result = QueryResult(
        original_sql=redact_for_output(sql),
        executed_sql=redact_for_output(sql),
        error=message,
        error_code=code,
    )
    if item is not None:
        result.statement_kind = item.kind
        result.effects = asdict(item.effects)
        result.destructive = confirmation_policy(item.effects)
    return result


async def answer_procedure(
    sql: str, item: AnalyzedStatement, *, security: SecurityContext, session_id: str | None,
) -> QueryResult:
    """A ``CALL SYSTEM$...`` answered by the app as the caller, from the
    analysis's ``procedure`` detail: its one row, or a ``procedure_refused``
    failure naming each problem. Used by statements and worksheet scripts."""
    from app.modules.intelligence.ossie_procedures import ProcedureRefused, run_procedure

    assert item.procedure is not None
    started = time.monotonic()
    try:
        columns, rows = await run_procedure(
            item.procedure, security=security, session_id=session_id,
        )
    except ProcedureRefused as exc:
        return _failure(sql, str(exc), "procedure_refused", item)
    result = QueryResult(
        columns=columns, rows=rows, row_count=len(rows),
        elapsed_ms=(time.monotonic() - started) * 1000,
        original_sql=redact_for_output(sql), executed_sql=redact_for_output(sql),
    )
    result.statement_kind = item.kind
    return result


#: Why the gateway refuses a routine load statement: pipes load files instead.
ROUTINE_LOAD_RETIRED = (
    "Routine load is retired on the LakeSpace engine. Load files from a stage "
    "with COPY INTO, or create a pipe to load new files as they arrive"
)


def retired_syntax(error: AnalysisError) -> str | None:
    """The app's message for syntax the gateway refuses because it is retired
    on LakeSpace (W5 R8: routine load), from the grammar words the gateway
    names; ``None`` for any other refusal."""
    command = error.worksheet_command or ""
    if "ROUTINE LOAD" in command:
        return ROUTINE_LOAD_RETIRED
    return None


def _engine_error(error: AnalysisError) -> tuple[str, str]:
    return retired_syntax(error) or error.message, error.code.lower()


async def app_owned_task(item: AnalyzedStatement, database: str | None,
                         schema: str | None) -> bool:
    """Whether the app scheduler owns this task statement (W5 R7, R11)."""
    from app.modules.task_orchestration.repository import task_orchestration_repository

    async def known(parts: tuple[str, ...]) -> bool:
        name = parts[-1]
        db = parts[0] if len(parts) == 3 else database
        sc = parts[1] if len(parts) == 3 else schema
        return await task_orchestration_repository.find_task(name, db, sc) is not None

    if item.task is not None:
        if item.task.language == "python":
            return True
        for after in item.task.after:
            if await known(tuple(p.strip('"').lower() for p in after.split("."))):
                return True
        return False
    if item.kind in _TASK_KINDS and item.target is not None:
        return await known(item.target.name)
    return False


def _task_user(security: SecurityContext, session_id: str | None) -> dict[str, Any]:
    """The caller as the task scheduler's APIs take it (the Tasks page's form)."""
    return {
        "username": security.principal,
        "active_role": security.active_role,
        "assigned_roles": [security.active_role],
        "session_id": session_id,
        "security_context_version": security.security_context_version,
    }


@asynccontextmanager
async def caller_session(
    username: str, security: SecurityContext, database: str | None, connection: Any,
) -> AsyncIterator[Any]:
    """The caller's gateway session: the one held for them, or a new one."""
    if connection is not None and hasattr(connection, "analyze"):
        yield connection
        return
    from app.sql_frontend.engine import current_engine

    async with current_engine().connect_as_caller(
        username, "", identity=security, database=database,
    ) as session:
        yield session


async def refuse_ml_syntax(
    sql: str, *, username: str, role: str | None, database: str | None,
    session_id: str | None, file_id: str | None,
) -> QueryResult:
    """The refusal of the app's ML syntax on LakeSpace, audited under the caller."""
    await write_audit_log(
        event_type="query", user_name=username, action="execute", object_type="sql",
        object_name=database or "workspace", status="ERROR",
        sql_text=redact_for_output(sql), rewritten_sql=redact_for_output(sql),
        error_message=ML_SYNTAX_REFUSED, session_id=session_id, file_id=file_id,
        database_name=database, active_role=role,
    )
    return _failure(sql, ML_SYNTAX_REFUSED, "feature_unsupported")


async def run_statement(
    sql: str,
    *,
    session: Any,
    security: SecurityContext,
    database: str | None,
    schema: str | None,
    role: str | None,
    max_rows: int | None,
    session_id: str | None,
    file_id: str | None,
    confirm_destructive: bool,
    allow_stage_export: bool,
    row_sink: Any = None,
    parameters: Any = None,
    transaction_active: bool = False,
    tenant: str = "default",
) -> QueryResult:
    """Analyse and run one statement on the caller's gateway session."""
    username = security.principal

    async def audit(status: str, *, text: str, error: str | None = None,
                    result: QueryResult | None = None) -> None:
        await write_audit_log(
            event_type="query", user_name=username, action="execute", object_type="sql",
            object_name=database or "workspace", status=status, sql_text=text,
            rewritten_sql=text, error_message=error, session_id=session_id,
            file_id=file_id, database_name=database, schema_name=schema, active_role=role,
            duration_ms=int(result.elapsed_ms) if result is not None else None,
            rows_affected=(result.affected_rows or result.row_count)
            if result is not None else None,
        )

    try:
        checked = await session.analyze(sql, bind=True)
    except Exception:
        await audit("ERROR", text=redact_for_output(sql), error="Statement analysis failed")
        raise
    if checked.error is not None:
        message, code = _engine_error(checked.error)
        await audit("ERROR", text=redact_for_output(sql), error=message)
        return _failure(sql, message, code)
    if len(checked.statements) != 1:
        message = "Run one statement at a time"
        await audit("ERROR", text=redact_for_output(sql), error=message)
        return _failure(sql, message, "syntax_error")
    item = checked.statements[0]
    # A credential-bearing statement is never written to the audit as text.
    text = "-- statement with a credential" if item.carries_secret else redact_for_output(sql)
    if item.error is not None:
        message, code = _engine_error(item.error)
        await audit("ERROR", text=text, error=message)
        return _failure(sql, message, code, item)
    try:
        if confirmation_policy(item.effects) and not confirm_destructive:
            raise ConfirmationRequiredError(item.effects, item.kind)
        if not allow_stage_export and any(
            o.kind == "stage" and o.access == "write" for o in item.objects
        ):
            raise ForbiddenSQLError("Writing to a stage is not allowed here.")
    except ForbiddenSQLError as exc:
        await audit(
            "CONFIRMATION_REQUIRED" if isinstance(exc, ConfirmationRequiredError) else "ERROR",
            text=text, error=str(exc),
        )
        raise
    if item.user is not None:
        from app.core.metadata_db import MetadataConflict, MetadataPermissionDenied
        from app.modules.auth.user_ddl import UserStatementRefused, apply_user_statement

        started = time.monotonic()
        try:
            summary = await apply_user_statement(item.user, security)
        except UserStatementRefused as exc:
            await audit("ERROR", text=text, error=str(exc))
            return _failure(sql, str(exc), exc.code, item)
        except MetadataPermissionDenied:
            message = "The user does not exist or the active role may not administer it"
            await audit("ERROR", text=text, error=message)
            return _failure(sql, message, "permission_denied", item)
        except MetadataConflict:
            message = "The user changed meanwhile; run the statement again"
            await audit("ERROR", text=text, error=message)
            return _failure(sql, message, "conflict", item)
        result = QueryResult(
            columns=["status"], rows=[[summary]], row_count=1,
            elapsed_ms=(time.monotonic() - started) * 1000,
            original_sql=redact_for_output(sql), executed_sql=redact_for_output(sql),
        )
        await write_audit_log(
            event_type="USER", user_name=username, action=item.user.action.upper(),
            object_type="USER", object_name=item.user.name, status="SUCCESS",
            session_id=session_id, active_role=role,
        )
    elif item.model is not None:
        from app.modules.ml_engine.gateway_models import (
            ModelStatementRefused,
            train_from_analysis,
        )

        started = time.monotonic()
        try:
            columns, rows, _ = await train_from_analysis(
                item.model, security=security, session_id=session_id, database=database,
                schema=schema, tenant=tenant,
            )
        except ValueError as exc:
            # ``ModelStatementRefused`` and the ML engine's own refusals.
            from app.modules.query.service import _redact_error_message

            message = _redact_error_message(str(exc))
            await audit("ERROR", text=text, error=message)
            code = "model_statement_refused" if isinstance(exc, ModelStatementRefused) else (
                "execution_error"
            )
            return _failure(sql, message, code, item)
        except Exception as exc:
            from app.modules.query.service import _redact_error_message

            await audit("ERROR", text=text, error=_redact_error_message(str(exc)))
            raise
        result = QueryResult(
            columns=columns, rows=rows, row_count=len(rows),
            elapsed_ms=(time.monotonic() - started) * 1000,
            original_sql=redact_for_output(sql), executed_sql=redact_for_output(sql),
        )
        await audit("SUCCESS", text=text, result=result)
    elif item.procedure is not None:
        result = await answer_procedure(sql, item, security=security, session_id=session_id)
        if result.error:
            await audit("ERROR", text=text, error=result.error)
            return result
        await audit("SUCCESS", text=text, result=result)
    elif await app_owned_task(item, database, schema):
        from app.modules.task_orchestration.ddl import TaskDDLError
        from app.modules.task_orchestration.gateway_ddl import apply_task_statement
        from app.modules.task_orchestration.lowering import TaskLoweringError

        started = time.monotonic()
        try:
            summary = await apply_task_statement(
                item, user=_task_user(security, session_id), session_id=session_id,
                database=database, schema=schema,
            )
        except (TaskDDLError, TaskLoweringError) as exc:
            await audit("ERROR", text=text, error=str(exc))
            return _failure(sql, str(exc), "task_statement_refused", item)
        result = QueryResult(
            columns=["status"], rows=[[summary]], row_count=1,
            elapsed_ms=(time.monotonic() - started) * 1000,
            original_sql=redact_for_output(sql), executed_sql=redact_for_output(sql),
        )
        await audit("SUCCESS", text=text, result=result)
    else:
        try:
            result = await session.execute(
                sql, role=role, database=database, max_rows=max_rows,
                row_sink=row_sink, parameters=parameters,
            )
        except Exception as exc:
            from app.modules.query.service import _redact_error_message

            await audit("ERROR", text=text, error=_redact_error_message(str(exc)))
            raise
        result.original_sql = redact_for_output(sql)
        result.executed_sql = redact_for_output(sql)
        await audit(
            "ERROR" if result.error else ("EXECUTED" if transaction_active else "SUCCESS"),
            text=text, error=result.error, result=result,
        )
    result.statement_kind = item.kind
    result.effects = asdict(item.effects)
    result.destructive = confirmation_policy(item.effects)
    if result.error and not result.error_code:
        result.error_code = "execution_error"
    return result


async def script_effects(
    statements: list[str], session: Any,
) -> tuple[PlanEffects, tuple[str, str] | None, tuple[str, AnalysisError | str] | None]:
    """Every statement's effects before any runs, without binding.

    Returns the script's effects, the first statement that needs confirmation
    with its kind, and the first refusal as ``(statement, error)``. Binding
    waits until each statement runs, after the ones before it.
    """
    effects = PlanEffects()
    confirmation: tuple[str, str] | None = None
    for statement in statements:
        if is_ml_statement(statement):
            return effects, confirmation, (statement, ML_SYNTAX_REFUSED)
        checked = await session.analyze(statement)
        if checked.error is not None:
            refused = retired_syntax(checked.error) or checked.error
            return effects, confirmation, (statement, refused)
        if len(checked.statements) != 1:
            return effects, confirmation, (statement, "Run one statement at a time")
        item = checked.statements[0]
        if item.error is not None:
            return effects, confirmation, (statement, item.error)
        effects |= item.effects
        if confirmation is None and confirmation_policy(item.effects):
            confirmation = (statement, item.kind)
    return effects, confirmation, None
