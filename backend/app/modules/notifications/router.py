"""Notifications API (``/api/v1/notifications``): the bell's feed.

GET  /      → the caller's recent notifications and how many are unread
POST /read  → mark items read, or all of them, and return the feed
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends

from app.common.responses import SanitizingJSONResponse
from app.core.deps import get_current_user

from . import service
from .schemas import MarkRead, NotificationsResponse

router = APIRouter()
CurrentUser = Annotated[dict, Depends(get_current_user)]


@router.get("", response_model=NotificationsResponse, response_class=SanitizingJSONResponse)
async def notifications(user: CurrentUser) -> NotificationsResponse:
    return await service.feed(user)


@router.post("/read", response_model=NotificationsResponse, response_class=SanitizingJSONResponse)
async def mark_read(body: MarkRead, user: CurrentUser) -> NotificationsResponse:
    return await service.mark_read(user, body)
