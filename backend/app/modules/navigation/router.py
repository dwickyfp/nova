"""Sidebar API (``/api/v1/navigation``).

GET /sidebar → the caller's layout and the sections their active role may use
PUT /sidebar → save the caller's layout (Customize sidebar)
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends

from app.common.responses import SanitizingJSONResponse
from app.core.deps import get_current_user

from . import service
from .schemas import Sidebar, SidebarLayout

router = APIRouter()
CurrentUser = Annotated[dict, Depends(get_current_user)]


@router.get("/sidebar", response_model=Sidebar, response_class=SanitizingJSONResponse)
async def read_sidebar(user: CurrentUser) -> Sidebar:
    return await service.get(user)


@router.put("/sidebar", response_model=Sidebar, response_class=SanitizingJSONResponse)
async def write_sidebar(body: SidebarLayout, user: CurrentUser) -> Sidebar:
    return await service.put(user, body)
