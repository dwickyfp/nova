"""Query API router — execute SQL, explain, query history."""

import asyncio
import logging
import re
import weakref
from collections.abc import Awaitable, Callable
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, SecretStr

from app.common import roles
from app.common.audit import write_audit_log
from app.common.responses import SanitizingJSONResponse
from app.common.sql_guard import (
    split_sql_statements,
    strip_sql_comments,
)
from app.core.deps import get_current_user
from app.modules.access_control.security_context import SecurityContext, SecurityContextError
from app.modules.auth.exceptions import InvalidCredentialsError
from app.modules.auth.passwords import PasswordRefused, validate_new_password
from app.modules.auth.service import auth_service
from app.modules.query.admission import Admitted
from app.modules.query.column_types import display_types
from app.modules.query.service import _context_after, query_service
from app.modules.query.worksheet import WorksheetRoleChange, run_worksheet
from app.proxy.session import parse_role_statement

router = APIRouter()
logger = logging.getLogger(__name__)

#: ``Annotated`` dependency alias (the tree's convention; a ``Depends()`` in an
#: argument default trips ruff B008).
CurrentUser = Annotated[dict, Depends(get_current_user)]

#: Re-exported for the query-response contract described in AGENTS.md §2: the
#: class moved to ``app/common/responses`` so the global exception handler can
#: reuse it without closing an import cycle (``core.exceptions`` →
#: ``common.responses`` → ``common.sql_guard`` → ``core.exceptions``). The name
#: stays importable from here because both routers and tests read it from this
#: module.
__all__ = ["SanitizingJSONResponse", "router"]


def _resolve_active_role(user: dict) -> str:
    """Return the role the engine must activate for this request.

    The session's ``active_role`` (set at login and changed through
    ``POST /auth/switch-role``) is the single source of truth for the role a
    statement runs under. Request bodies do not get to choose it: a body
    ``role`` used to be forwarded to ``SET ROLE`` unvalidated, which let any
    caller attempt a role it had not been granted and let the UI show one role
    while executing under another (the bottom-left switcher versus the
    workspace tab picker).

    Every session requires an assigned active role.
    """
    try:
        return SecurityContext.from_session(user).active_role
    except SecurityContextError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc


#: One editor-group run at a time per session, so a switch to a group's role
#: and the switch back never interleave with another group's run in this API
#: process (frames 02s-02v).
_GROUP_ROLE_LOCKS: weakref.WeakValueDictionary[str, asyncio.Lock] = weakref.WeakValueDictionary()


async def _as_group_role(
    user: dict, group_role: str, run: Callable[[dict], Awaitable[Any]]
) -> Any:
    """Run ``run`` with the session switched to an editor group's role.

    The session role is switched through ``auth_service.switch_role``, which
    checks the role is still assigned and activates it in the engine, then
    switched back once the run ends. A role the user no longer holds fails
    closed with 403 and nothing runs.
    """
    original = _resolve_active_role(user)
    if group_role == original:
        return await run(user)
    session_id = user["session_id"]
    lock = _GROUP_ROLE_LOCKS.get(session_id)
    if lock is None:
        lock = asyncio.Lock()
        _GROUP_ROLE_LOCKS[session_id] = lock
    async with lock:
        try:
            switched = await auth_service.switch_role(session_id, group_role)
        except InvalidCredentialsError as exc:
            if exc.message == "Session expired":
                raise
            await write_audit_log(
                event_type="role",
                user_name=user["username"],
                action="group_role",
                object_type="role",
                object_name=group_role,
                status="denied",
                error_message=exc.message,
                session_id=session_id,
                active_role=original,
                security_context_version=user.get("security_context_version"),
                decision="deny",
            )
            raise HTTPException(status_code=403, detail=exc.message) from exc
        try:
            return await run(
                {
                    **user,
                    "active_role": switched["active_role"],
                    "security_context_version": switched["security_context_version"],
                }
            )
        finally:
            try:
                await auth_service.switch_role(session_id, original)
            except InvalidCredentialsError as exc:
                # The session keeps the group's role, which was just verified;
                # the next request reads it, so nothing runs as a stale role.
                logger.warning("Could not restore the session role after a group run: %s", exc)


def _requested_role(sql: str) -> str | None:
    """Return the role a ``USE ROLE``/``SET ROLE`` request names, or ``None``.

    A role change must be the whole request. Inside a script it would either be
    read as one long role name or reach the engine, where it changes nothing
    for the statements after it, so it is refused instead.
    """
    statements = split_sql_statements(sql)
    if len(statements) > 1:
        if any(parse_role_statement(strip_sql_comments(stmt)) is not None for stmt in statements):
            raise ValueError(
                "Run USE ROLE or SET ROLE on its own, then run the other statements"
            )
        return None
    return parse_role_statement(strip_sql_comments(statements[0])) if statements else None


def _history_subject(user: dict, requested_user: str | None) -> str:
    if not requested_user or requested_user == user["username"]:
        return user["username"]
    if not roles.is_account_admin(_resolve_active_role(user)):
        raise HTTPException(
            status_code=403,
            detail="ACCOUNTADMIN is required to view another user's history",
        )
    return requested_user


#: The most rows one statement returns to a client.
MAX_RESULT_ROWS = 10_000


class QueryRequest(BaseModel):
    sql: str = Field(..., min_length=1)
    database: str | None = None
    schema_name: str | None = Field(None, alias="schema")
    #: Accepted for backward compatibility but ignored — the active role comes
    #: from the session (:func:`_resolve_active_role`), never the request body.
    role: str | None = None
    #: An editor group's own role (02s): the session switches to it for this
    #: request only, after the same checks as ``POST /auth/switch-role``.
    group_role: str | None = Field(None, min_length=1, max_length=256)
    #: The editor's Row limit menu offers 100, 1,000 and 10,000 rows; "No limit"
    #: asks for this ceiling, so a result never grows past it in API memory.
    max_rows: int = Field(500, ge=1, le=MAX_RESULT_ROWS)
    file_id: str | None = None
    confirm_destructive: bool = False
    temporary_password: SecretStr | None = Field(None, exclude=True, repr=False)


def _bind_temporary_password(req: QueryRequest) -> str:
    placeholder = "'<temporary_password>'"
    if req.temporary_password is None:
        if placeholder in req.sql:
            raise HTTPException(
                status_code=400, detail="Enter a temporary password in protected input."
            )
        return req.sql
    secret = req.temporary_password.get_secret_value()
    try:
        validate_new_password(secret)
    except PasswordRefused as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    statements = split_sql_statements(req.sql)
    if req.sql.count(placeholder) != 1:
        raise HTTPException(
            status_code=400, detail="Protected input requires exactly one CREATE USER placeholder."
        )
    bound = []
    for statement in statements:
        if placeholder not in statement:
            bound.append(statement)
            continue
        match = re.fullmatch(
            r"CREATE\s+USER\s+(?P<identity>'(?:''|[^'])*'(?:\s*@\s*'(?:''|[^'])*')?)"
            r"\s+IDENTIFIED\s+BY\s+'<temporary_password>'",
            statement,
            re.I,
        )
        if not match:
            raise HTTPException(
                status_code=400,
                detail="Protected input is only supported for CREATE USER password placeholders.",
            )
        escaped = secret.replace("\\", "\\\\").replace("'", "\\'")
        bound.append(statement.replace(placeholder, f"'{escaped}'"))
        requirement = f"ALTER USER {match.group('identity')} REQUIRE PASSWORD CHANGE"
        if not any(s.casefold() == requirement.casefold() for s in statements):
            bound.append(requirement)
    return ";\n".join(bound)


class QueryStatistics(BaseModel):
    rows_scanned: int | None = None
    bytes_read: int | None = None
    estimated_rows: int | None = None
    peak_memory_bytes: int | None = None
    pool: str | None = None
    kind: str | None = None
    state: str | None = None
    started_at: str | None = None
    finished_at: str | None = None
    #: Evaluations per user-defined function (``database.function``), when the
    #: engine reports them; None means not reported, not zero calls.
    function_calls: dict[str, int] | None = None


class EngineError(BaseModel):
    """The LakeSpace engine's own error for a statement it refused or failed."""

    code: str
    sqlstate: str | None = None
    message: str
    hint: str | None = None
    line: int | None = None
    column: int | None = None


class QueryResponse(BaseModel):
    success: bool
    columns: list[str] = []
    rows: list[list] = []
    row_count: int = 0
    affected_rows: int = 0
    elapsed_ms: float = 0.0
    original_sql: str = ""
    executed_sql: str = ""
    warnings: list[str] = []
    destructive: bool = False
    needs_confirmation: bool = False
    error: str | None = None
    error_code: str | None = None
    #: The engine's code, SQLSTATE, message, hint and position, when the
    #: LakeSpace engine refused or failed the statement.
    engine_error: EngineError | None = None
    statement_kind: str | None = None
    effects: dict[str, bool] | None = None
    execution_failure: dict | None = None
    lakespace_execution_id: str | None = None
    engine_query_ids: list[str] = []
    correlation_status: str = "unavailable"
    truncated: bool = False
    total_ms: float | None = None
    engine_ms: float | None = None
    #: Time from sending the statement to the last row, and the part of it
    #: spent reading rows; the rest of ``total_ms`` is LakeSpace's own work (parse,
    #: bind, policy and rewrite), reported as ``lakespace_ms``.
    engine_roundtrip_ms: float | None = None
    fetch_ms: float | None = None
    #: The SQL type of each column (``BIGINT``, ``DECIMAL(18,2)``); empty when unknown.
    column_types: list[str] = []
    # The database context once this statement ran: a ``USE`` moves it, and
    # the editor follows it so the next run starts where the script left off.
    context_database: str | None = None
    context_schema: str | None = None
    lakespace_ms: float | None = None
    #: The statement ended with ``\G``: show one record per block.
    vertical: bool = False
    #: The engine's record of the statement (``DESCRIBE QUERY``): rows scanned,
    #: bytes read, estimated rows, peak memory, pool, kind, state and times.
    #: Only on the LakeSpace engine, and None whenever the record cannot be read.
    statistics: QueryStatistics | None = None


class CompletionItem(BaseModel):
    label: str
    type: str
    insert_text: str | None = None
    detail: str | None = None
    size: int | None = None
    last_modified: datetime | str | None = None


class CompletionResponse(BaseModel):
    items: list[CompletionItem]


@router.post(
    "/execute",
    response_model=list[QueryResponse],
    response_class=SanitizingJSONResponse,
    dependencies=[Admitted],
)
async def execute_query(
    req: QueryRequest,
    user: CurrentUser,
):
    """Execute one or more SQL statements (split by `;`).

    Each statement runs through the full pipeline (guard → parse → translate → execute → audit).
    Stops on first error — returns results collected so far plus an error result.
    Always returns a list (single statement → list with one element).
    """
    native = True
    if native:
        if req.temporary_password is not None:
            raise HTTPException(
                status_code=400, detail="CREATE USER requires its protected account interface"
            )
        # The worksheet runner recognises USE ROLE itself and reports it.
        sql, requested_role = req.sql, None
    else:
        sql = _bind_temporary_password(req)
        try:
            requested_role = _requested_role(req.sql)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
    if requested_role is not None:
        return await _switch_role(req, user, requested_role)

    if req.group_role:
        return await _as_group_role(
            user, req.group_role, lambda run_user: _execute_statements(req, sql, run_user, native)
        )
    return await _execute_statements(req, sql, user, native)


async def _switch_role(req: QueryRequest, user: dict, requested_role: str) -> list[QueryResponse]:
    """Answer a worksheet's USE ROLE or SET ROLE by switching the session's role."""
    if req.group_role:
        raise HTTPException(status_code=400, detail="Run USE ROLE or SET ROLE without a group role")
    target = user.get("default_role") if requested_role.upper() == "DEFAULT" else requested_role
    if not target:
        raise HTTPException(status_code=403, detail="No explicit default role is configured")
    try:
        switched = await auth_service.switch_role(user["session_id"], target)
    except InvalidCredentialsError as exc:
        # A refused role is a 403, not a 401: the session is still valid,
        # and a 401 makes the console sign the user out.
        if exc.message == "Session expired":
            raise
        raise HTTPException(status_code=403, detail=exc.message) from exc
    return [
        QueryResponse(
            success=True,
            columns=["CURRENT_ROLE()", "SECURITY_CONTEXT_VERSION"],
            rows=[[switched["active_role"], switched["security_context_version"]]],
            row_count=1,
            original_sql=req.sql,
            executed_sql="",
        )
    ]


async def _statement_statistics(user: dict, results: list) -> dict[str, dict]:
    """The engine records of the statements that ran, on the LakeSpace engine only.

    Read after execution as the caller; never fails the request.
    """
    from app.modules.monitoring import gateway

    if not gateway.on_lakespace():
        return {}
    query_ids = [query_id for result in results for query_id in result.engine_query_ids[-1:]]
    if not query_ids:
        return {}
    try:
        actor = SecurityContext.from_session(user)
    except (SecurityContextError, TypeError, ValueError):
        return {}
    return await gateway.statement_statistics(actor, query_ids)


def _engine_error_of(result: Any) -> EngineError | None:
    error = getattr(result, "engine_error", None)
    return EngineError(**error) if error else None


def _statistics_of(result: Any, statistics: dict[str, dict]) -> QueryStatistics | None:
    record = statistics.get(result.engine_query_ids[-1]) if result.engine_query_ids else None
    return QueryStatistics(**record) if record else None


async def _execute_statements(req: QueryRequest, sql: str, user: dict, native: bool):
    """Run the request's statements as ``user``'s active role and shape the responses."""
    worksheet = None
    if native:
        worksheet = await run_worksheet(
            req.sql, SecurityContext.from_session(user), database=req.database,
            schema=req.schema_name, max_rows=req.max_rows, confirm=req.confirm_destructive,
            allow_stage_export=True,
        )
        if isinstance(worksheet, WorksheetRoleChange):
            return await _switch_role(req, user, worksheet.role)
        results = [entry.result for entry in worksheet]
        for entry in worksheet:
            result = entry.result
            await write_audit_log(
                event_type="query",
                user_name=user["username"],
                active_role=_resolve_active_role(user),
                action="execute",
                object_type="sql",
                object_name=entry.database or "workspace",
                status="SUCCESS" if result.success else "ERROR",
                sql_text=result.original_sql or None,
                rewritten_sql=None,
                error_message=result.error,
                duration_ms=int(result.elapsed_ms),
                rows_affected=result.affected_rows,
                database_name=entry.database,
                schema_name=entry.schema,
                session_id=user["session_id"],
                file_id=req.file_id,
                security_context_version=int(user.get("security_context_version") or 1),
                lakespace_execution_id=result.lakespace_execution_id,
                engine_query_ids=result.engine_query_ids,
            )
    else:
        if req.temporary_password is not None and _resolve_active_role(user) not in {
            "ACCOUNTADMIN",
            "SECURITYADMIN",
            "user_admin",
            "security_admin",
        }:
            raise HTTPException(
                status_code=403,
                detail=(
                    "Activate a security-admin role before creating a temporary-password account."
                ),
            )
        results = await query_service.execute_statements(
            source="web",
            tenant=user.get("tenant", "default"),
            security_context_version=user.get("security_context_version", 1),
            sql=sql,
            username=user["username"],
            encrypted_password=user["encrypted_password"],
            database=req.database,
            schema=req.schema_name,
            role=_resolve_active_role(user),
            max_rows=req.max_rows,
            session_id=user["session_id"],
            confirm_destructive=req.confirm_destructive,
            file_id=req.file_id,
            # The worksheet may unload to a stage the active role can write to,
            # after confirmation; storage URLs and inline credentials stay refused.
            allow_stage_export=True,
        )

    statistics = await _statement_statistics(user, results)
    responses = []
    context_database, context_schema = req.database, req.schema_name
    for index, result in enumerate(results):
        if isinstance(worksheet, list):
            context_database, context_schema = worksheet[index].database, worksheet[index].schema
        elif result.success:
            context_database, context_schema = _context_after(
                result.original_sql, context_database, context_schema
            )
        # ``success`` is the statement's own verdict, carried explicitly on the
        # result (``QueryResult.error``) rather than inferred from the shape of
        # what came back. The shape heuristic that used to live here —
        # ``bool(warnings) and not columns and row_count == 0`` — read a
        # successful ``@stage`` DML statement as a failure: ``COPY INTO`` has no
        # ``description`` so it returns no columns and no rows, while
        # ``translate_stage_query`` appends a warning on its success path.
        # ``warnings`` remains informational only.
        responses.append(
            QueryResponse(
                success=result.success,
                columns=result.columns,
                rows=result.rows,
                row_count=result.row_count,
                affected_rows=result.affected_rows,
                elapsed_ms=result.elapsed_ms,
                original_sql=result.original_sql,
                executed_sql=result.executed_sql,
                warnings=result.warnings,
                destructive=bool(result.destructive),
                needs_confirmation=result.needs_confirmation,
                error=result.error,
                error_code=result.error_code,
                engine_error=_engine_error_of(result),
                statement_kind=result.statement_kind,
                effects=result.effects,
                execution_failure=result.execution_failure,
                lakespace_execution_id=result.lakespace_execution_id,
                engine_query_ids=result.engine_query_ids,
                correlation_status=result.correlation_status,
                truncated=result.truncated,
                total_ms=result.total_ms,
                engine_ms=result.engine_ms,
                lakespace_ms=result.lakespace_ms,
                engine_roundtrip_ms=result.engine_roundtrip_ms,
                fetch_ms=result.fetch_ms,
                column_types=display_types(result.column_types),
                vertical=result.vertical,
                context_database=context_database,
                context_schema=context_schema,
                statistics=_statistics_of(result, statistics),
            )
        )
    if any(result.error_code == "security_rejection" for result in results):
        return SanitizingJSONResponse(
            status_code=403, content=[response.model_dump() for response in responses]
        )
    return responses


@router.post(
    "/explain",
    response_model=QueryResponse,
    response_class=SanitizingJSONResponse,
    dependencies=[Admitted],
)
async def explain_query(
    req: QueryRequest,
    user: CurrentUser,
):
    """Get the EXPLAIN plan for a SQL statement.

    Translates @stage references first, then returns the execution plan.
    """
    worksheet = await run_worksheet(
        req.sql, SecurityContext.from_session(user), database=req.database,
        schema=req.schema_name, max_rows=req.max_rows, confirm=False,
        allow_stage_export=False, explain=True,
    )
    assert isinstance(worksheet, list)
    result = worksheet[0].result
    return QueryResponse(
        success=result.success,
        columns=result.columns,
        rows=result.rows,
        row_count=result.row_count,
        affected_rows=result.affected_rows,
        elapsed_ms=result.elapsed_ms,
        original_sql=result.original_sql,
        executed_sql=result.executed_sql,
        warnings=result.warnings,
        error=result.error,
        error_code=result.error_code,
        engine_error=_engine_error_of(result),
    )


@router.get("/context")
async def get_query_context(user: CurrentUser):
    return await query_service.get_context(
        username=user["username"],
        encrypted_password=user["encrypted_password"],
        active_role=_resolve_active_role(user),
        roles=list(user.get("assigned_roles") or user.get("roles") or []),
        session_id=user.get("session_id"),
        security_context_version=int(user.get("security_context_version") or 1),
    )


@router.get("/completions", response_model=CompletionResponse)
async def get_query_completions(
    kind: str,
    user: CurrentUser,
    prefix: str = "",
    database: str | None = None,
    schema: str | None = None,
    role: str | None = None,
    table: str | None = None,
    stage: str | None = None,
    folder: str | None = None,
):
    result = await query_service.get_completions(
        username=user["username"],
        encrypted_password=user["encrypted_password"],
        kind=kind,
        prefix=prefix,
        database=database,
        schema=schema,
        role=_resolve_active_role(user),
        roles=list(user.get("assigned_roles") or user.get("roles") or []),
        table=table,
        stage=stage,
        folder=folder,
    )
    return CompletionResponse(**result)


class HistoryItem(BaseModel):
    log_id: str
    query_id: str
    event_time: str
    user_name: str
    object_name: str
    action: str
    sql_text: str
    status: str
    duration_ms: int | None = None
    rows_affected: int | None = None
    error_message: str | None = None
    file_id: str | None = None
    database_name: str | None = None
    schema_name: str | None = None
    session_id: str | None = None
    #: The role the statement ran as.
    active_role: str | None = None


class HistoryResponse(BaseModel):
    items: list[HistoryItem]
    total: int


@router.get("/history", response_model=HistoryResponse)
async def get_query_history(
    user: CurrentUser,
    file_id: str | None = None,
    status: str | None = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 50,
    offset: Annotated[int, Query(ge=0, le=100000)] = 0,
    search: str | None = None,
    database_name: str | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
    min_duration_ms: int | None = None,
    user_name: str | None = None,
    files_only: bool = False,
):
    """Get query execution history for the current user.

    Filter by file_id to get history for a specific workspace file,
    or omit to get all history. Admin users can pass user_name to
    view another user's history.
    """
    effective_user = _history_subject(user, user_name)
    result = await query_service.get_history(
        username=effective_user,
        file_id=file_id,
        status=status,
        limit=limit,
        offset=offset,
        search=search,
        database_name=database_name,
        date_from=date_from,
        date_to=date_to,
        min_duration_ms=min_duration_ms,
        files_only=files_only,
    )
    return HistoryResponse(**result)


class HistoryStatsResponse(BaseModel):
    total: int
    avg_duration_ms: float | None = None
    error_count: int
    success_count: int
    error_rate: float


@router.get("/history/stats", response_model=HistoryStatsResponse)
async def get_query_history_stats(
    user: CurrentUser,
    file_id: str | None = None,
    status: str | None = None,
    search: str | None = None,
    database_name: str | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
    min_duration_ms: int | None = None,
    user_name: str | None = None,
):
    """Get aggregate statistics for query execution history.

    Uses the same filter parameters as the history endpoint.
    """
    effective_user = _history_subject(user, user_name)
    result = await query_service.get_history_stats(
        username=effective_user,
        file_id=file_id,
        status=status,
        search=search,
        database_name=database_name,
        date_from=date_from,
        date_to=date_to,
        min_duration_ms=min_duration_ms,
    )
    return HistoryStatsResponse(**result)
