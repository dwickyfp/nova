"""Database Explorer API router: catalog metadata as the caller's gateway session sees it.

Every ``/databases/{db}`` route takes ``?catalog=``, the tree catalog holding
the database; without it the one visible catalog holding a database of that
name is used.

Endpoints:
  GET /catalogs                          → list catalogs with databases
  POST /catalogs                         → create a LakeSpace (internal) catalog
  POST /catalogs/{catalog}/databases     → create a database in a catalog
  GET /databases/{db}                    → all objects in a database
  GET /databases/{db}/tables/{table}     → table detail (columns)
  GET /databases/{db}/views/{view}       → view detail (columns, owner)
  GET /databases/{db}/functions-usage    → statements per function over 30 days
  GET /databases/{db}/functions/{fn}     → function detail (definition)
  GET /databases/{db}/pipes/{pipe}       → pipe detail (state, target table)
  GET /databases/{db}/usage              → per-table statements, readers, owner, policy badges
  GET /databases/{db}/tables/{t}/usage   → top statements, roles, people, writes, changes
  GET /databases/{db}/tables/{t}/access  → role grants and mask/row-filter rules
  GET /databases/{db}/tables/{t}/history → commits from the Iceberg snapshot log
  GET /owner                             → the owner role of one object (object header)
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

from .ownership import ObjectKind, ObjectOwnerResponse
from .schemas import (
    CreateCatalogRequest,
    CreateDatabaseRequest,
    DatabaseUsageResponse,
    FunctionInsightsResponse,
    FunctionsUsageResponse,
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
    the creating role ``USAGE`` and ``CREATE SCHEMA`` on it; the engine's
    notice, when it could not, is returned as ``warning``.
    """
    name = body.name
    if not _CATALOG_NAME.fullmatch(name):
        raise HTTPException(status_code=400, detail=_CATALOG_NAME_HINT)
    try:
        warning = await conn.run_with_notice(f"CREATE DATABASE {_quoted(name)}")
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
    # The catalog exists either way; a warning says what the engine could not
    # do, such as grant the creating role its use.
    return {"success": True, "name": name, "warning": warning}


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
    needs no separate permission model). The tree's catalogs are gateway
    databases and their databases are schemas, so this is
    ``CREATE SCHEMA database.schema``, which needs ``CREATE SCHEMA`` on that
    database; a linked database refuses it.
    """
    try:
        name = check_identifier(body.name, field="database name")
        catalog = check_identifier(catalog, field="catalog")
    except InvalidIdentifierError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    ddl = f"CREATE SCHEMA {_quoted(catalog)}.{_quoted(name)}"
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

    The audit sink is the metadata store, a different connection from the one the
    DDL ran on; a failure to write it must not turn a successful create into an
    error the caller cannot explain.
    """
    try:
        await write_audit_log(
            event_type="DDL",
            user_name=user["username"],
            action="CREATE",
            object_type="SCHEMA",
            object_name=name,
            status=status,
            error_message=error_message,
            database_name=catalog,
            session_id=user.get("session_id"),
        )
    except Exception:  # noqa: BLE001 - audit is best-effort
        log.exception("Could not write create-database audit entry")


# ── Object owner (object header) ───────────────────────────────


@router.get("/owner", response_model=ObjectOwnerResponse)
async def get_object_owner(
    user: CurrentUser,
    kind: ObjectKind,
    catalog: str,
    name: str,
    database: str | None = None,
):
    """The role that owns one object the caller's role sees, for its header.

    ``catalog`` and ``database`` are the tree's (a gateway database and one
    of its schemas). An owner LakeSpace does not know, or an object the role
    cannot see, is an empty answer rather than an error.
    """
    from .ownership import object_owner
    from .service import _is_internal

    if kind not in ("catalog", "database") and not database:
        raise HTTPException(status_code=400, detail="A database is required for this kind")
    return await object_owner(
        user, kind, catalog, database, name, internal=await _is_internal(catalog)
    )


# ── Database objects ───────────────────────────────────────────


@router.get("/databases/{database}")
async def list_database_objects(
    database: str,
    user: CurrentUser,
    catalog: str | None = None,
):
    """List all objects in a database (tables, views, functions, pipes, stages, tasks)."""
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
    """A table or view with the columns the caller's role reads."""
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
    catalog: str | None = None,
):
    """A view with its columns and owner."""
    result = await explorer_service.get_view_detail(database, view, user=user, catalog=catalog)
    if not result:
        raise HTTPException(status_code=404, detail=f"View {database}.{view} not found")
    return result


# ── Function detail ────────────────────────────────────────────


@router.get("/databases/{database}/functions-usage", response_model=FunctionsUsageResponse)
async def get_functions_usage(
    database: str,
    user: CurrentUser,
    catalog: str | None = None,
    days: int = Query(30, ge=1, le=90),
):
    """Statements that called each function the caller lists (frame 07)."""
    return await explorer_service.functions_usage(
        database, user=user, catalog=catalog, days=days
    )


@router.get("/databases/{database}/functions/{fn}")
async def get_function_detail(
    database: str,
    fn: str,
    user: CurrentUser,
    catalog: str | None = None,
):
    """Get function detail with definition."""
    result = await explorer_service.get_function_detail(
        database, fn, user=user, catalog=catalog
    )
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
    catalog: str | None = None,
    days: int = Query(30, ge=1, le=90),
):
    """Statements that called the function, per day, and what calls it (frame 04p)."""
    result = await explorer_service.function_insights(
        database, fn, user=user, catalog=catalog, days=days
    )
    if result is None:
        raise HTTPException(status_code=404, detail=f"Function {database}.{fn} not found")
    return result


@router.get("/databases/{database}/functions/{fn}/access", response_model=TableAccessResponse)
async def get_function_access(
    database: str, fn: str, user: CurrentUser, catalog: str | None = None
):
    """Roles that may call the function, from Data Access rules."""
    result = await explorer_service.function_access(database, fn, user=user, catalog=catalog)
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
    catalog: str | None = None,
):
    """Get pipe detail with state and load status."""
    result = await explorer_service.get_pipe_detail(database, pipe, user=user, catalog=catalog)
    if not result:
        raise HTTPException(status_code=404, detail=f"Pipe {database}.{pipe} not found")
    return result


@router.get("/databases/{database}/pipes/{pipe}/insights")
async def get_pipe_insights(
    database: str,
    pipe: str,
    user: CurrentUser,
    catalog: str | None = None,
    days: int = Query(7, ge=1, le=31),
    tz: str | None = Query(None, max_length=64),
):
    """Files by state, files loaded per day, rows, load time and the last error (frame 04m)."""
    result = await explorer_service.pipe_insights(
        database, pipe, user=user, catalog=catalog, days=days, tz=tz
    )
    if result is None:
        raise HTTPException(status_code=404, detail=f"Pipe {database}.{pipe} not found")
    return result


# ── Stage files ───────────────────────────────────────────────
#
# A stage is the gateway's (``stages.gateway``): it is found by schema and
# name with ``SHOW STAGES`` in the caller's session, and its files are listed
# with ``LIST``, read with ``GET`` and removed with ``REMOVE``, each checked by
# the gateway under the active role. ``catalog`` is the stage's database.


def _stage_refusal(exc: Exception) -> HTTPException:
    """The gateway's refusal of a stage statement, with its own message."""
    from app.modules.stages.gateway import GatewayStageError

    if isinstance(exc, LookupError):
        return HTTPException(status_code=404, detail=exc.args[0] if exc.args else "Not found")
    status = exc.status_code if isinstance(exc, GatewayStageError) else 400
    return HTTPException(status_code=status, detail=str(exc))


async def _gateway_stage(
    database: str, stage: str, user: dict, catalog: str | None = None
) -> dict:
    """The stage ``stage`` of schema ``database`` the active role may see (404 otherwise)."""
    from app.core.metadata_scope import actor_for
    from app.modules.stages import gateway

    try:
        found = await gateway.find_by_name(actor_for(user), database, stage, catalog)
    except gateway.GatewayStageError as exc:
        raise _stage_refusal(exc) from exc
    if found is None:
        raise HTTPException(status_code=404, detail=f"Stage '{stage}' not found in {database}")
    return found


def _stage_relative(value: str, field: str) -> str:
    """``value`` as a path the gateway's ``@stage/path`` can name (400 otherwise)."""
    from app.modules.stages.gateway import GatewayStageError, stage_path

    try:
        return stage_path(value, field)
    except GatewayStageError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/databases/{database}/stages/{stage}/files")
async def get_stage_files(
    database: str,
    stage: str,
    user: CurrentUser,
    prefix: str = "",
    catalog: str | None = None,
):
    """The files and folders directly under ``prefix`` in a stage."""
    from app.core.metadata_scope import actor_for
    from app.modules.stages import gateway

    if prefix.strip("/"):
        _stage_relative(prefix, "prefix")
    found = await _gateway_stage(database, stage, user, catalog)
    try:
        files = await gateway.list_files(found, prefix, actor_for(user))
    except gateway.GatewayStageError as exc:
        raise _stage_refusal(exc) from exc
    return {"files": files, "prefix": prefix, "count": len(files)}


@router.post("/databases/{database}/stages/{stage}/files")
async def upload_stage_file(
    database: str,
    stage: str,
    file: UploadFile,
    user: CurrentUser,
    filename: str | None = Form(None),
    overwrite: bool = Form(False),
    catalog: str | None = None,
):
    """Upload a file with ``PUT``: ``filename`` is its path below the stage.

    The gateway checks the active role's ``WRITE`` on the stage, keeps a file
    of the same name unless ``overwrite``, and refuses a file over its limit
    (413), which is read from its ``Capabilities`` answer first.
    """
    from app.core.metadata_scope import actor_for
    from app.modules.stages import gateway
    from app.modules.stages.router import _stage_mutation_audit

    target = _stage_relative(filename or file.filename or "unnamed", "filename")
    found = await _gateway_stage(database, stage, user, catalog)
    try:
        async with _stage_mutation_audit(
            found, user, "UPLOAD_STAGE_FILE", f"{found['id']}/{target}"
        ):
            stored = await gateway.upload_file(
                found, target, file, actor_for(user), overwrite=overwrite
            )
    except gateway.GatewayStageError as exc:
        raise _stage_refusal(exc) from exc
    return {"success": True, "filename": stored["name"], "size": stored["size"]}


@router.delete("/databases/{database}/stages/{stage}/files/{filename:path}")
async def delete_stage_file(
    database: str,
    stage: str,
    filename: str,
    user: CurrentUser,
    catalog: str | None = None,
):
    """Remove a file (a folder: every file below it) with ``REMOVE``."""
    from app.core.metadata_scope import actor_for
    from app.modules.stages import gateway
    from app.modules.stages.router import _stage_mutation_audit

    _stage_relative(filename, "filename")
    found = await _gateway_stage(database, stage, user, catalog)
    try:
        async with _stage_mutation_audit(
            found, user, "DELETE_STAGE_FILE", f"{found['id']}/{filename}"
        ):
            await gateway.remove_file(found, filename, actor_for(user))
    except (gateway.GatewayStageError, LookupError) as exc:
        raise _stage_refusal(exc) from exc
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
    from .repository import caller_metadata

    scoped = await explorer_service.catalog_of(user, catalog, database)
    if scoped is None or database not in await visibility.visible_databases(
        user, scoped, caller_metadata
    ):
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


@router.get("/databases/{database}/stages/{stage}/insights")
async def get_stage_insights(
    database: str,
    stage: str,
    user: CurrentUser,
    days: Annotated[int, Query(ge=1, le=90)] = 30,
    catalog: str | None = None,
):
    """Files, most read paths, reading roles and loading pipes of a stage (frame 06)."""
    from app.modules.stages.gateway import GatewayStageError

    from .stage_insights import StageInsightsResponse, stage_insights

    found = await _gateway_stage(database, stage, user, catalog)
    try:
        result: StageInsightsResponse = await stage_insights(user, found, database, stage, days)
    except GatewayStageError as exc:
        raise _stage_refusal(exc) from exc
    return result


@router.get("/databases/{database}/stages/{stage}/access")
async def get_stage_access(
    database: str, stage: str, user: CurrentUser, catalog: str | None = None
):
    """Roles that may read or write the stage, from the policy store (frame 06)."""
    from .stage_insights import StageAccessResponse, stage_access

    found = await _gateway_stage(database, stage, user, catalog)
    try:
        result: StageAccessResponse = await stage_access(user, found)
    except AccessControlError as exc:
        raise HTTPException(status_code=503, detail="Data Access rules are unavailable") from exc
    return result


@router.get("/databases/{database}/stages/{stage}/inspect")
async def inspect_stage_file(
    database: str, stage: str, path: str, user: CurrentUser, catalog: str | None = None
):
    """Layout of one file: header, delimiter, rows, Iceberg snapshot (frame 06 inspector)."""
    from app.modules.stages.gateway import GatewayStageError

    from .stage_insights import StageFileInspection, inspect_file

    path = _stage_relative(path, "path")
    found = await _gateway_stage(database, stage, user, catalog)
    try:
        result: StageFileInspection = await inspect_file(user, found, database, stage, path)
    except (GatewayStageError, LookupError) as exc:
        raise _stage_refusal(exc) from exc
    return result
