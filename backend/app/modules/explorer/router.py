"""Database Explorer API router — real-time StarRocks metadata browsing.

Endpoints:
  GET /catalogs                          → list catalogs with databases
  GET /databases/{db}                    → all objects in a database
  GET /databases/{db}/tables/{table}     → table detail (columns, partitions, properties)
  GET /databases/{db}/views/{view}       → view detail (definition, definer)
  GET /databases/{db}/mvs/{mv}           → materialized view detail (refresh state)
  GET /databases/{db}/functions/{fn}     → function detail (definition)
  GET /databases/{db}/pipes/{pipe}       → pipe detail (state, target table)
"""

import logging
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Form, HTTPException, UploadFile

from app.common.audit import write_audit_log
from app.common.identifiers import InvalidIdentifierError, check_identifier
from app.core.deps import get_current_user, get_user_connection

from .repository import on_gateway
from .schemas import CreateDatabaseRequest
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
    gateway = on_gateway()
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
