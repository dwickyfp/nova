"""Home API (``/api/v1/home``): the caller's figures, activity, pins and layout.

GET /summary?period=&tz=   → headline figures and their comparison window
GET /activity              → recent grants, runs and model changes the caller may see
GET /pins, PUT /pins       → the caller's pinned files, dashboards, agents, semantic views
GET /layout, PUT /layout   → which Home sections show, their order and the figure period
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query

from app.common.responses import SanitizingJSONResponse
from app.core.deps import get_current_user

from . import service
from .schemas import ActivityResponse, Compare, HomeLayout, HomeSummary, Period, Pins

router = APIRouter()
CurrentUser = Annotated[dict, Depends(get_current_user)]


@router.get("/summary", response_model=HomeSummary, response_class=SanitizingJSONResponse)
async def home_summary(
    user: CurrentUser,
    period: Period = "today",
    tz: Annotated[str | None, Query(max_length=64)] = None,
    compare: Compare = "previous",
) -> HomeSummary:
    return await service.summary(user, period, tz, compare=compare)


@router.get("/activity", response_model=ActivityResponse, response_class=SanitizingJSONResponse)
async def home_activity(
    user: CurrentUser, limit: Annotated[int, Query(ge=1, le=20)] = 6
) -> ActivityResponse:
    return await service.activity(user, limit)


@router.get("/pins", response_model=Pins)
async def read_pins(user: CurrentUser) -> Pins:
    return await service.get_pins(user)


@router.put("/pins", response_model=Pins)
async def write_pins(body: Pins, user: CurrentUser) -> Pins:
    return await service.put_pins(user, body)


@router.get("/layout", response_model=HomeLayout)
async def read_layout(user: CurrentUser) -> HomeLayout:
    return await service.get_layout(user)


@router.put("/layout", response_model=HomeLayout)
async def write_layout(body: HomeLayout, user: CurrentUser) -> HomeLayout:
    return await service.put_layout(user, body)
