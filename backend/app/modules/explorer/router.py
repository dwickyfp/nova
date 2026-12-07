"""Database Explorer API router — real-time StarRocks metadata browsing.

Endpoints:
  GET /catalogs                          → list catalogs with databases
  POST /catalogs                         → create a LakeSpace (internal) catalog
  POST /catalogs/{catalog}/databases     → create a database in a catalog
  GET /databases/{db}                    → all objects in a database
  GET /databases/{db}/tables/{table}     → table detail (columns, partitions, properties)
  GET /databases/{db}/views/{view}       → view detail (definition, definer)
  GET /databases/{db}/mvs/{mv}           → materialized view detail (refresh state)
  GET /databases/{db}/functions-usage    → statements per function over 30 days
  GET /databases/{db}/functions/{fn}     → function detail (definition)
  GET /databases/{db}/pipes/{pipe}       → pipe detail (state, target table)
  GET /databases/{db}/usage              → per-table statements, readers, owner, policy badges
  GET /databases/{db}/tables/{t}/usage   → top statements, roles, people, writes, changes
  GET /databases/{db}/tables/{t}/access  → role grants and mask/row-filter rules
  GET /databases/{db}/tables/{t}/history → commits from the Iceberg snapshot log
  GET /databases/{db}/routine-loads/{n}  → routine load state, counters and partition lag
  GET /databases/{db}/routine-loads/{n}/load-progress → pipe load history into its table
"""

import logging
import re
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Form, HTTPException, Query, UploadFile

from app.common.audit import write_audit_log
from app.common.identifiers import InvalidIdentifierError, check_identifier
from app.core.deps import get_current_user, get_user_connection
from app.modules.access_control.service import AccessControlError
from app.modules.catalog import visibility as catalog_visibility

from .schemas import (
    CreateCatalogRequest,
    CreateDatabaseRequest,
    DatabaseUsageResponse,
    FunctionInsightsResponse,
    FunctionsUsageResponse,
    RoutineLoadDetailResponse,
    SemanticViewInsightsResponse,
    TableAccessResponse,
    TableHistoryResponse,
    TableUsageResponse,
)
from .service import explorer_service

router = APIRouter()
log = logging.getLogger(__name__)

CurrentUser = Annotated[dict, Depends(get_current_user)]
UserConnection = Annotated[Any, Depends(get_user_connection)]

#: The only catalog LakeSpace creates databases in. StarRocks' ``default_catalog`` is
#: the internal, writable catalog; every other catalog is external (Hive,
#: Iceberg, …) and its databases are managed by that system, not by LakeSpace.
INTERNAL_CATALOG = "default_catalog"


# ── Catalogs ───────────────────────────────────────────────────


@router.get("/catalogs")
async def list_catalogs(
    user: CurrentUser,
):
    """List the catalogs and databases the caller's active role can see."""
    return await explorer_service.get_catalogs(user)


#: A name the engine gives its own catalog and lake folder as written.
_CATALOG_NAME = re.compile(r"[a-z][a-z0-9_]{0,62}")
_CATALOG_NAME_HINT = (
    "Use lower-case letters, digits and underscores, starting with a letter "
    "(at most 63 characters)."
)

#: What the engine says when the deployment has no internal catalog, and
#: what the person creating one is told instead.
_NO_INTERNAL_CATALOG = "no internal catalog configured"
_NO_INTERNAL_CATALOG_DETAIL = (
    "This deployment has no internal catalog set up, so LakeSpace (internal) "
    "catalogs cannot be created. Ask an administrator to set it up."
)


@router.post("/catalogs", status_code=201)
async def create_catalog(
    body: CreateCatalogRequest,
    user: CurrentUser,
    conn: UserConnection,
):
    """Create a LakeSpace (internal) catalog on the caller's own session.

    The catalog is a database of the engine (``CREATE DATABASE``) that the
    deployment's own Iceberg catalog and lake storage serve: the request
    carries a name only, and nothing about storage or credentials. The
    engine decides who may (``CREATE DATABASE`` on the account) and grants
    the creating role ``USAGE`` and ``CREATE SCHEMA`` on it.
    """
    name = body.name
    if not _CATALOG_NAME.fullmatch(name):
        raise HTTPException(status_code=400, detail=_CATALOG_NAME_HINT)
    try:
        async with conn.cursor() as cur:
            await cur.execute(f"CREATE DATABASE {_quoted(name)}")
    except Exception as exc:  # noqa: BLE001 - surfaced as a 400 with the engine message
        await _audit_create_catalog(
            user=user, name=name, status="ERROR", error_message=str(exc)
        )
        detail = (
            _NO_INTERNAL_CATALOG_DETAIL if _NO_INTERNAL_CATALOG in str(exc) else str(exc)
        )
        raise HTTPException(status_code=400, detail=detail) from exc
    await _audit_create_catalog(user=user, name=name, status="SUCCESS")
    # Cached tree listings predate the catalog.
    await catalog_visibility.bump()
    return {"success": True, "name": name}


async def _audit_create_catalog(
    *, user: dict, name: str, status: str, error_message: str | None = None
) -> None:
    """Audit one create-catalog attempt. Best-effort: never fail the request."""
    try:
        await write_audit_log(
            event_type="DDL",
            user_name=user["username"],
            action="CREATE",
            object_type="CATALOG",
            object_name=name,
            status=status,
            error_message=error_message,
            database_name=name,
            session_id=user.get("session_id"),
        )
    except Exception:  # noqa: BLE001 - audit is best-effort
        log.exception("Could not write create-catalog audit entry")


@router.post("/catalogs/{catalog}/databases")
async def create_database(
    catalog: str,
    body: CreateDatabaseRequest,
    user: CurrentUser,
    conn: UserConnection,
):
    """Create a database in the tree's catalog, on the caller's own session.

    DDL runs as the caller, so the engine decides who may create it (LakeSpace
    needs no separate permission model). On StarRocks the catalog is the
    internal ``default_catalog``: an external catalog's databases are
    provisioned by that system. On the gateway engine the tree's catalogs are
    gateway databases and their databases are schemas, so this is
    ``CREATE SCHEMA database.schema``, which needs ``CREATE SCHEMA`` on that
    database; a linked database refuses it.
    """
    gateway = True
    if catalog != INTERNAL_CATALOG and not gateway:
        raise HTTPException(
            status_code=400,
            detail=f"cannot create a database in external catalog '{catalog}'",
        )

    try:
        name = check_identifier(body.name, field="database name")
        if gateway:
            catalog = check_identifier(catalog, field="catalog")
    except InvalidIdentifierError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    ddl = (
        f"CREATE SCHEMA {_quoted(catalog)}.{_quoted(name)}"
        if gateway
        else f"CREATE DATABASE `{name}`"
    )
    try:
        async with conn.cursor() as cur:
            await cur.execute(ddl)
    except Exception as exc:  # noqa: BLE001 - surfaced as a 400 with the engine message
        await _audit_create_database(
            user=user,
            name=name,
            catalog=catalog,
            status="ERROR",
            error_message=str(exc),
        )
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    await _audit_create_database(
        user=user,
        name=name,
        catalog=catalog,
        status="SUCCESS",
    )
    # Cached tree listings predate the database.
    await catalog_visibility.bump()
    return {"success": True, "name": name}


def _quoted(part: str) -> str:
    return '"' + part.replace('"', '""') + '"'


async def _audit_create_database(
    *,
    user: dict,
    name: str,
    catalog: str,
    status: str,
    error_message: str | None = None,
) -> None:
    """Audit one create-database attempt. Best-effort: never fail the request.

    The audit sink is the system pool, a different connection from the one the
    DDL ran on; a failure to write it must not turn a successful create into an
    error the caller cannot explain.
    """
    try:
        await write_audit_log(
            event_type="DDL",
            user_name=user["username"],
            action="CREATE",
            object_type="DATABASE" if catalog == INTERNAL_CATALOG else "SCHEMA",
            object_name=name,
            status=status,
            error_message=error_message,
            database_name=name if catalog == INTERNAL_CATALOG else catalog,
            session_id=user.get("session_id"),
        )
    except Exception:  # noqa: BLE001 - audit is best-effort
        log.exception("Could not write create-database audit entry")


# ── Database objects ───────────────────────────────────────────


@router.get("/databases/{database}")
async def list_database_objects(
    database: str,
    user: CurrentUser,
    catalog: str | None = None,
):
    """List all objects in a database (tables, views, MVs, functions, pipes, stages).

    ``catalog`` selects an external catalog so its external tables surface in the
    tree; it defaults to ``default_catalog`` for every self-managed database.
    """
    result = await explorer_service.get_database_objects(database, catalog=catalog, user=user)
    if result is None:
        raise HTTPException(status_code=404, detail=f"Database {database} not found")
    return result


# ── Table detail ───────────────────────────────────────────────


@router.get("/databases/{database}/tables/{table}")
async def get_table_detail(
    database: str,
    table: str,
    user: CurrentUser,
    catalog: str | None = None,
):
    """Get table detail with columns, partitions, and properties.

    ``catalog`` selects an external catalog; its columns come from the LakeSpace
    Catalog store. It defaults to ``default_catalog``.
    """
    try:
        result = await explorer_service.get_table_detail(
            database, table, user=user, catalog=catalog
        )
    except Exception as e:
        log.error("Table detail error for %s.%s: %s", database, table, e, exc_info=True)
        raise HTTPException(status_code=500, detail=str(e)) from e
    if not result:
        raise HTTPException(status_code=404, detail=f"Table {database}.{table} not found")
    return result


# ── View detail ────────────────────────────────────────────────


@router.get("/databases/{database}/views/{view}")
async def get_view_detail(
    database: str,
    view: str,
    user: CurrentUser,
):
    """Get view detail with definition."""
    result = await explorer_service.get_view_detail(database, view, user=user)
    if not result:
        raise HTTPException(status_code=404, detail=f"View {database}.{view} not found")
    return result


# ── Materialized View detail ───────────────────────────────────


@router.get("/databases/{database}/mvs/{mv}")
async def get_mv_detail(
    database: str,
    mv: str,
    user: CurrentUser,
):
    """Get materialized view detail with refresh state."""
    result = await explorer_service.get_mv_detail(database, mv, user=user)
    if not result:
        raise HTTPException(status_code=404, detail=f"Materialized view {database}.{mv} not found")
    return result


# ── Function detail ────────────────────────────────────────────


@router.get("/databases/{database}/functions-usage", response_model=FunctionsUsageResponse)
async def get_functions_usage(
    database: str,
    user: CurrentUser,
    days: int = Query(30, ge=1, le=90),
):
    """Statements that called each function the caller lists (frame 07)."""
    return await explorer_service.functions_usage(database, user=user, days=days)


@router.get("/databases/{database}/functions/{fn}")
async def get_function_detail(
    database: str,
    fn: str,
    user: CurrentUser,
):
    """Get function detail with definition."""
    result = await explorer_service.get_function_detail(database, fn, user=user)
    if not result:
        raise HTTPException(status_code=404, detail=f"Function {database}.{fn} not found")
    return result


@router.get(
    "/databases/{database}/functions/{fn}/insights", response_model=FunctionInsightsResponse
)
async def get_function_insights(
    database: str,
    fn: str,
    user: CurrentUser,
    days: int = Query(30, ge=1, le=90),
):
    """Statements that called the function, per day, and what calls it (frame 04p)."""
    result = await explorer_service.function_insights(database, fn, user=user, days=days)
    if result is None:
        raise HTTPException(status_code=404, detail=f"Function {database}.{fn} not found")
    return result


@router.get("/databases/{database}/functions/{fn}/access", response_model=TableAccessResponse)
async def get_function_access(database: str, fn: str, user: CurrentUser):
    """Roles that may call the function, from Data Access rules."""
    result = await explorer_service.function_access(database, fn, user=user)
    if result is None:
        raise HTTPException(status_code=404, detail=f"Function {database}.{fn} not found")
    return result


@router.get(
    "/databases/{database}/semantic-views/{view_id}/insights",
    response_model=SemanticViewInsightsResponse,
)
async def get_semantic_view_insights(
    database: str,
    view_id: str,
    user: CurrentUser,
    days: int = Query(30, ge=1, le=90),
):
    """A Semantic View the caller may describe, with their most used metrics (frame 04q)."""
    from .semantic_insights import semantic_view_insights

    result = await semantic_view_insights(user, database, view_id, days=days)
    if result is None:
        raise HTTPException(status_code=404, detail="Semantic view not found")
    return result


# ── Pipe detail ────────────────────────────────────────────────


@router.get("/databases/{database}/pipes/{pipe}")
async def get_pipe_detail(
    database: str,
    pipe: str,
    user: CurrentUser,
):
    """Get pipe detail with state and load status."""
    result = await explorer_service.get_pipe_detail(database, pipe, user=user)
    if not result:
        raise HTTPException(status_code=404, detail=f"Pipe {database}.{pipe} not found")
    return result


@router.get("/databases/{database}/pipes/{pipe}/insights")
async def get_pipe_insights(
    database: str,
    pipe: str,
    user: CurrentUser,
    days: int = Query(7, ge=1, le=31),
    tz: str | None = Query(None, max_length=64),
):
    """Files by state, files loaded per day, rows, load time and the last error (frame 04m)."""
    result = await explorer_service.pipe_insights(database, pipe, user=user, days=days, tz=tz)
    if result is None:
        raise HTTPException(status_code=404, detail=f"Pipe {database}.{pipe} not found")
    return result


# ── Stage files ───────────────────────────────────────────────


@router.get("/databases/{database}/stages/{stage}/files")
async def get_stage_files(
    database: str,
    stage: str,
    user: CurrentUser,
    prefix: str = "",
):
    """List files in a stage by name + database."""
    from app.modules.stages.router import _authorized_stage
    from app.modules.stages.service import StagePathError, stage_service

    # Lookup stage ID by name + database
    stage_id = await explorer_service.get_stage_id(database, stage, user)
    if not stage_id:
        raise HTTPException(
            status_code=404,
            detail=f"Stage '{stage}' not found in {database}",
        )
    try:
        if prefix:
            stage_service._safe_relative_path(prefix, field="prefix")
    except StagePathError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    stage_row = await _authorized_stage(stage_id, user, "read")
    try:
        files = await stage_service.list_files(stage_row, prefix=prefix)
    except StagePathError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e
    return {"files": files, "prefix": prefix, "count": len(files)}


@router.post("/databases/{database}/stages/{stage}/files")
async def upload_stage_file(
    database: str,
    stage: str,
    file: UploadFile,
    user: CurrentUser,
    filename: str | None = Form(None),
):
    """Upload a file to a stage by name + database."""
    from app.modules.stages.router import _authorized_stage, _stage_mutation_audit
    from app.modules.stages.service import StagePathError, stage_service

    stage_id = await explorer_service.get_stage_id(database, stage, user)
    if not stage_id:
        raise HTTPException(
            status_code=404,
            detail=f"Stage '{stage}' not found in {database}",
        )
    # Use custom filename (with folder prefix) if provided, else original filename
    target_name = filename or file.filename or "unnamed"
    try:
        stage_service._safe_relative_path(target_name)
    except StagePathError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    stage_row = await _authorized_stage(stage_id, user, "write")
    try:
        async with _stage_mutation_audit(
            stage_row, user, "UPLOAD_STAGE_FILE", f"{stage_id}/{target_name}"
        ):
            result = await stage_service.upload_stream(stage_row, target_name, file.file)
    except StagePathError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return {"success": True, "filename": target_name, "size": result["size"]}


@router.delete("/databases/{database}/stages/{stage}/files/{filename:path}")
async def delete_stage_file(
    database: str,
    stage: str,
    filename: str,
    user: CurrentUser,
):
    """Delete a file from a stage by name + database."""
    from app.modules.stages.router import _authorized_stage, _stage_mutation_audit
    from app.modules.stages.service import StagePathError, stage_service

    stage_id = await explorer_service.get_stage_id(database, stage, user)
    if not stage_id:
        raise HTTPException(
            status_code=404,
            detail=f"Stage '{stage}' not found in {database}",
        )
    try:
        stage_service._safe_relative_path(filename)
    except StagePathError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    stage_row = await _authorized_stage(stage_id, user, "delete")
    try:
        async with _stage_mutation_audit(
            stage_row, user, "DELETE_STAGE_FILE", f"{stage_id}/{filename}"
        ):
            await stage_service.delete_file(stage_row, filename)
    except StagePathError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return {"success": True, "filename": filename}


# ── Usage, access and loads (frames 04, 04d, 04n, 04r) ─────────


@router.get("/databases/{database}/usage", response_model=DatabaseUsageResponse)
async def get_database_usage(
    database: str,
    user: CurrentUser,
    catalog: str | None = None,
    days: Annotated[int, Query(ge=1, le=90)] = 30,
):
    """Per-table statement counts, readers, owners and policy badges (frame 04r)."""
    result = await explorer_service.database_usage(database, user=user, catalog=catalog, days=days)
    if result is None:
        raise HTTPException(status_code=404, detail=f"Database {database} not found")
    return result


@router.get("/databases/{database}/access", response_model=TableAccessResponse)
async def get_database_access(database: str, user: CurrentUser, catalog: str | None = None):
    """Roles that Data Access rules let use one schema (frame 04h, Access)."""
    from app.modules.catalog import visibility

    from .catalog_insights import catalog_access
    from .repository import INTERNAL_CATALOG, caller_metadata

    scoped = catalog or INTERNAL_CATALOG
    if database not in await visibility.visible_databases(user, scoped, caller_metadata):
        raise HTTPException(status_code=404, detail=f"Database {database} not found")
    try:
        return await catalog_access(user, scoped, database)
    except AccessControlError as exc:
        raise HTTPException(status_code=503, detail="Data Access rules are unavailable") from exc


@router.get("/databases/{database}/tables/{table}/usage", response_model=TableUsageResponse)
async def get_table_usage(
    database: str,
    table: str,
    user: CurrentUser,
    catalog: str | None = None,
    days: Annotated[int, Query(ge=1, le=90)] = 30,
):
    """Top statements, roles, people, writes and changes for one relation (frame 04)."""
    result = await explorer_service.table_usage(
        database, table, user=user, catalog=catalog, days=days
    )
    if result is None:
        raise HTTPException(status_code=404, detail=f"Table {database}.{table} not found")
    return result


@router.get("/databases/{database}/tables/{table}/access", response_model=TableAccessResponse)
async def get_table_access(
    database: str,
    table: str,
    user: CurrentUser,
    catalog: str | None = None,
):
    """Role grants and mask/row-filter rules covering one relation (frame 04d)."""
    try:
        result = await explorer_service.table_access(database, table, user=user, catalog=catalog)
    except AccessControlError as exc:
        raise HTTPException(status_code=503, detail="Data Access rules are unavailable") from exc
    if result is None:
        raise HTTPException(status_code=404, detail=f"Table {database}.{table} not found")
    return result


@router.get("/databases/{database}/tables/{table}/history", response_model=TableHistoryResponse)
async def get_table_history(
    database: str, table: str, user: CurrentUser, catalog: str | None = None
):
    """Load history and row growth from the table's snapshot log (frame 04)."""
    try:
        result = await explorer_service.table_history(database, table, user=user, catalog=catalog)
    except InvalidIdentifierError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if result is None:
        raise HTTPException(status_code=404, detail=f"Table {database}.{table} not found")
    return result


@router.get("/databases/{database}/routine-loads/{name}/load-progress")
async def get_routine_load_progress(
    database: str, name: str, user: CurrentUser, tz: str | None = Query(None, max_length=64),
):
    """Rows per second, rows today and waiting files for the routine load's table.

    Routine load is retired at W5: the history comes from the pipes that load
    the same table (frame 04n).
    """
    result = await explorer_service.routine_load_progress(database, name, user=user, tz=tz)
    if result is None:
        raise HTTPException(status_code=404, detail=f"Routine load {database}.{name} not found")
    return result


@router.get(
    "/databases/{database}/routine-loads/{name}", response_model=RoutineLoadDetailResponse
)
async def get_routine_load_detail(database: str, name: str, user: CurrentUser):
    """A routine load into a table the caller can see, with the engine's counters (frame 04n)."""
    result = await explorer_service.get_routine_load_detail(database, name, user=user)
    if result is None:
        raise HTTPException(status_code=404, detail=f"Routine load {database}.{name} not found")
    return result


# ── External catalog and stage insights (frames 04i, 06) ───────


@router.get("/catalogs/{catalog}/insights")
async def get_catalog_insights(
    catalog: str,
    user: CurrentUser,
    days: Annotated[int, Query(ge=1, le=90)] = 30,
):
    """Most queried relations of a catalog the caller lists, and whether the
    caller may refresh its metadata (frame 04i)."""
    from .catalog_insights import CatalogInsightsResponse, catalog_insights, visible_inventory

    inventory = await visible_inventory(user, catalog)
    if inventory is None:
        raise HTTPException(status_code=404, detail=f"Catalog {catalog} not found")
    result: CatalogInsightsResponse = await catalog_insights(user, catalog, inventory, days)
    from app.modules.access_control.security_context import (
        SecurityContext,
        SecurityContextError,
    )
    from app.modules.catalog import refresh_access

    try:
        security = SecurityContext.from_session(user)
    except SecurityContextError:
        return result  # refresh stays unavailable; the refresh route refuses too
    result.can_refresh = await refresh_access.may_refresh(security, catalog)
    return result


@router.get("/catalogs/{catalog}/access", response_model=TableAccessResponse)
async def get_catalog_access(catalog: str, user: CurrentUser):
    """Roles that Data Access rules let use the catalog (frame 04i, Access)."""
    from app.modules.catalog import visibility

    from .catalog_insights import catalog_access
    from .repository import caller_metadata

    if catalog not in {item["name"] for item in await visibility.visible_catalogs(
            user, caller_metadata)}:
        raise HTTPException(status_code=404, detail=f"Catalog {catalog} not found")
    try:
        return await catalog_access(user, catalog)
    except AccessControlError as exc:
        raise HTTPException(status_code=503, detail="Data Access rules are unavailable") from exc


async def _readable_stage(database: str, stage: str, user: dict) -> dict:
    """The stage registration after the stage gate allowed the caller to read it."""
    from app.modules.stages.router import _authorized_stage

    stage_id = await explorer_service.get_stage_id(database, stage, user)
    if not stage_id:
        raise HTTPException(status_code=404, detail=f"Stage '{stage}' not found in {database}")
    return await _authorized_stage(stage_id, user, "read")


@router.get("/databases/{database}/stages/{stage}/insights")
async def get_stage_insights(
    database: str,
    stage: str,
    user: CurrentUser,
    days: Annotated[int, Query(ge=1, le=90)] = 30,
):
    """Files, most read paths, reading roles and loading pipes of a stage (frame 06)."""
    from .stage_insights import StageInsightsResponse, stage_insights

    stage_row = await _readable_stage(database, stage, user)
    result: StageInsightsResponse = await stage_insights(user, stage_row, database, stage, days)
    return result


@router.get("/databases/{database}/stages/{stage}/access")
async def get_stage_access(database: str, stage: str, user: CurrentUser):
    """Roles that may read or write the stage, from Data Access rules (frame 06)."""
    from .stage_insights import StageAccessResponse, stage_access

    stage_row = await _readable_stage(database, stage, user)
    try:
        result: StageAccessResponse = await stage_access(user, stage_row)
    except AccessControlError as exc:
        raise HTTPException(status_code=503, detail="Data Access rules are unavailable") from exc
    return result


@router.get("/databases/{database}/stages/{stage}/inspect")
async def inspect_stage_file(database: str, stage: str, path: str, user: CurrentUser):
    """Layout of one file: header, delimiter, rows, Iceberg snapshot (frame 06 inspector)."""
    from app.modules.stages.service import StagePathError, stage_service

    from .stage_insights import StageFileInspection, inspect_file

    try:
        path = stage_service._safe_relative_path(path, field="path")
    except StagePathError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    stage_row = await _readable_stage(database, stage, user)
    try:
        result: StageFileInspection = await inspect_file(user, stage_row, database, stage, path)
    except StagePathError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:  # noqa: BLE001 - a missing or unreadable object
        raise HTTPException(status_code=404, detail=f"File '{path}' not found") from exc
    return result
