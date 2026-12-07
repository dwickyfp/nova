"""Read-only Streams API: what the caller's active role may see, never journal rows."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException

from app.core.deps import get_current_user
from app.core.metadata_scope import actor_for
from app.modules.streams import gateway
from app.modules.streams.namespace import StreamName
from app.modules.streams.schemas import StreamError
from app.modules.streams.service import StreamCaller, stream_service

router = APIRouter()
current_user = Depends(get_current_user)

_NOT_FOUND = {"STREAM_NOT_FOUND"}
_GONE = {"STREAM_STALE"}


def _caller(user: dict[str, Any]) -> StreamCaller:
    return StreamCaller(
        user["username"], user.get("active_role"), int(user.get("security_context_version") or 1)
    )


def _http(exc: StreamError) -> HTTPException:
    status = (
        404 if exc.code in _NOT_FOUND
        else 410 if exc.code in _GONE
        else 403 if exc.code == "STREAM_ACCESS_DENIED"
        else 501 if exc.code == "STREAM_NOT_SERVED"
        else 502 if exc.code == "STREAM_ENGINE_REFUSED"
        else 409
    )
    return HTTPException(status_code=status, detail={"code": exc.code, "message": str(exc)})


@router.get("")
async def list_streams(database: str, user: dict = current_user) -> dict[str, Any]:
    try:
        if gateway.on_gateway():
            streams = await gateway.list_streams(database, actor_for(user))
        else:
            streams = await stream_service.list_streams(database, _caller(user))
    except StreamError as exc:
        raise _http(exc) from None
    return {"streams": streams, "count": len(streams)}


@router.get("/{database}/{name}")
async def stream_status(database: str, name: str, user: dict = current_user) -> dict[str, Any]:
    try:
        if gateway.on_gateway():
            return await gateway.status(database, name, actor_for(user))
        return await stream_service.status(StreamName(database, name), _caller(user))
    except StreamError as exc:
        raise _http(exc) from None


@router.get("/{database}/{name}/backlog")
async def stream_backlog(database: str, name: str, user: dict = current_user) -> dict[str, Any]:
    try:
        if gateway.on_gateway():
            return await gateway.backlog(database, name, actor_for(user))
        return await stream_service.backlog(StreamName(database, name), _caller(user))
    except StreamError as exc:
        raise _http(exc) from None


@router.get("/{database}/{name}/insights")
async def stream_insights(
    database: str, name: str, tz: str | None = None, user: dict = current_user
) -> dict[str, Any]:
    """Waiting changes by kind, changes per hour and rows applied today. Counts only."""
    from app.core.timezones import zone_name_or_utc

    try:
        return await stream_service.insights(
            StreamName(database, name), _caller(user), zone=zone_name_or_utc(tz)
        )
    except StreamError as exc:
        raise _http(exc) from None


@router.get("/{database}/{name}/consumptions")
async def stream_consumptions(
    database: str, name: str, limit: int = 50, user: dict = current_user
) -> dict[str, Any]:
    """Recent consumptions: offsets moved, target, state. Never SQL or rows."""
    try:
        if gateway.on_gateway():
            raise StreamError("STREAM_NOT_SERVED", gateway.NO_CONSUMPTION_HISTORY)
        items = await stream_service.consumptions(StreamName(database, name), _caller(user), limit)
    except StreamError as exc:
        raise _http(exc) from None
    return {"consumptions": items, "count": len(items)}
