from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query

from app.core.deps import get_current_user

from . import service
from .schemas import SearchResults, SuggestedQuestions
from .suggestions import suggested_questions

router = APIRouter()
CurrentUser = Annotated[dict, Depends(get_current_user)]


@router.get("", response_model=SearchResults)
async def search(user: CurrentUser, q: Annotated[str, Query(max_length=200)] = "") -> SearchResults:
    """Tables the caller's role can list and the caller's own files that match ``q``."""
    return await service.search(user, q)


@router.get("/suggested-questions", response_model=SuggestedQuestions)
async def suggestions(
    user: CurrentUser, agent_id: Annotated[str | None, Query(max_length=128)] = None
) -> SuggestedQuestions:
    """Verified questions from the Semantic Views the caller can read (LakeStudio welcome)."""
    return await suggested_questions(user, agent_id)
