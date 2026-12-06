import logging
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query

from app.core.deps import get_current_user, get_starrocks_user_connection
from app.core.metadata_scope import actor_for
from app.modules.functions import gateway
from app.modules.functions.schemas import (
    BuiltInFunctionListResponse,
    UDFCreate,
    UDFListResponse,
)
from app.modules.functions.service import function_service

router = APIRouter()
logger = logging.getLogger(__name__)

#: ``Annotated`` dependency aliases (the convention used across the tree); a
#: ``Depends()`` in an argument default trips ruff B008. UDF DDL runs on the
#: caller's own connection so StarRocks RBAC is the decision point (NOVA-89).
CurrentUser = Annotated[dict, Depends(get_current_user)]


async def _starrocks_connection(user: CurrentUser):
    """The caller's StarRocks session; none on LakeSpace, where the gateway
    module opens the caller's gateway session itself."""
    if gateway.on_gateway():
        yield None
        return
    async for session in get_starrocks_user_connection(user):
        yield session


UserConnection = Annotated[Any, Depends(_starrocks_connection)]


@router.get("", response_model=BuiltInFunctionListResponse)
async def list_built_in_functions(
    _user: CurrentUser,
    category: str | None = None,
    search: str | None = None,
):
    """List built-in functions, optionally filtered by category or search term."""
    functions, categories = function_service.list_built_in(category=category, search=search)
    return BuiltInFunctionListResponse(
        functions=functions,
        categories=categories,
        count=len(functions),
    )


@router.get("/udf", response_model=UDFListResponse)
async def list_udfs(
    user: CurrentUser,
    database: str | None = None,
):
    """List user-defined functions: the caller's on LakeSpace, via SHOW FULL
    FUNCTIONS on StarRocks."""
    try:
        if gateway.on_gateway():
            functions, databases = await gateway.list_functions(actor_for(user), database)
        else:
            functions, databases = await function_service.list_udfs_with_databases(
                database=database
            )
    except gateway.GatewayFunctionError:
        raise
    except Exception as e:
        logger.warning("UDF listing failed: %s", type(e).__name__)
        raise HTTPException(
            status_code=503, detail="User-defined functions are unavailable right now",
        ) from e
    return UDFListResponse(
        functions=functions, count=len(functions), databases=databases
    )


@router.post("/udf", response_model=dict, status_code=201)
async def create_udf(
    data: UDFCreate,
    user: CurrentUser,
    conn: UserConnection,
):
    """Create a new user-defined function as the caller."""
    if gateway.on_gateway():
        sql = await gateway.create_function(data, actor_for(user))
        return {"message": "Function created", "sql": sql}
    try:
        sql = await function_service.create_udf(data, conn)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Failed to create UDF: {e}") from e
    return {"message": "Function created", "sql": sql}


@router.delete("/udf/{database}/{name}", response_model=dict)
async def drop_udf(
    database: str,
    name: str,
    user: CurrentUser,
    conn: UserConnection,
    schema: str | None = Query(None),
):
    """Drop a user-defined function as the caller."""
    try:
        if gateway.on_gateway():
            sql = await gateway.drop_function(database, schema, name, actor_for(user))
        else:
            sql = await function_service.drop_udf(database, name, conn)
    except gateway.GatewayFunctionError:
        raise
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except Exception as e:
        logger.warning("UDF drop failed: %s", type(e).__name__)
        raise HTTPException(status_code=500, detail="The function could not be dropped") from e
    return {"message": f"Function {database}.{name} dropped", "sql": sql}
