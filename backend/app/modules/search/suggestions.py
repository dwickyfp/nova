"""Suggested questions for LakeStudio's welcome page (frames L1 and M1).

Each suggestion is a verified query of a published Semantic View that the
caller can read under their active role: the view's sources and entities are
checked as the caller by the Semantic View service, the same check that lets
an agent answer from it. A view the caller cannot read gives no suggestion.
"""

from __future__ import annotations

import logging
from typing import Any

from app.modules.intelligence.semantic_views import semantic_view_service

from .schemas import SuggestedQuestion, SuggestedQuestions

log = logging.getLogger(__name__)

LIMIT = 8


def _metric(item: dict[str, Any]) -> str:
    plan = item.get("semantic_plan")
    metrics = plan.get("metrics") if isinstance(plan, dict) else None
    return str(metrics[0]) if isinstance(metrics, list) and metrics else ""


async def suggested_questions(user: dict, agent_id: str | None = None) -> SuggestedQuestions:
    """Up to ``LIMIT`` questions, taking one view at a time so several views show."""
    try:
        views = await semantic_view_service.list_active_for_agent(user, agent_id=agent_id)
    except Exception:  # noqa: BLE001 - the welcome page falls back to the agent's own questions
        log.warning("Suggested questions could not load", exc_info=True)
        return SuggestedQuestions(questions=[])
    per_view: list[list[SuggestedQuestion]] = []
    for view in views:
        found = []
        for item in (view.get("definition") or {}).get("verified_queries") or []:
            if not isinstance(item, dict):
                continue
            question = str(item.get("question") or "").strip()
            if question:
                found.append(
                    SuggestedQuestion(
                        question=question, view=str(view["name"]), metric=_metric(item)
                    )
                )
        if found:
            per_view.append(found)
    # Round-robin across views, so the first rows come from different subjects.
    picked: list[SuggestedQuestion] = []
    seen: set[str] = set()
    for depth in range(max((len(items) for items in per_view), default=0)):
        for items in per_view:
            if depth < len(items) and items[depth].question.casefold() not in seen:
                seen.add(items[depth].question.casefold())
                picked.append(items[depth])
    return SuggestedQuestions(questions=picked[:LIMIT])
