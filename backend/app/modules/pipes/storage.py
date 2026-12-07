"""A pipe's stage, re-authorized for the acting principal and role."""

from __future__ import annotations

from typing import Any


def _actor(username: str, role: str):
    from app.modules.stages.service import caller_actor

    return caller_actor(username, role)



async def authorize_stage(username: str, role: str, stage_id: str) -> dict[str, Any] | None:
    """Re-authorize reading a known stage as ``username``; ``None`` when it is gone."""
    from app.modules.stages.service import stage_metadata

    async with stage_metadata(_actor(username, role)) as registrations:
        return await registrations.get_stage(stage_id, action="read")
