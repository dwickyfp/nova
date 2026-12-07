"""Console sign-in inventory and revocation. Public references cannot authenticate."""

from __future__ import annotations

import hashlib
import hmac

from fastapi import HTTPException

from app.common.audit import write_audit_log
from app.core.config import settings
from app.core.redis import session_store


def session_ref(sid: str) -> str:
    return hmac.new(settings.SECRET_KEY.encode(), ("console-session:" + sid).encode(),
                    hashlib.sha256).hexdigest()


def device_label(agent: str) -> str:
    browser = next((name for marker, name in (
        ("Edg/", "Edge"), ("Firefox/", "Firefox"), ("Chrome/", "Chrome"), ("Safari/", "Safari"),
    ) if marker in agent), "Console")
    platform = next((name for marker, name in (
        ("Android", "Android"), ("iPhone", "iOS"), ("iPad", "iPadOS"), ("Windows", "Windows"),
        ("Mac OS", "macOS"), ("Linux", "Linux"),
    ) if marker in agent), "")
    return f"{browser} on {platform}" if platform else browser


async def list_sessions(user: dict) -> dict:
    rows = await session_store.console_sessions(user["username"])
    return {"sessions": [
        {"reference": session_ref(sid), "current": sid == user["session_id"], **fields}
        for sid, fields in rows
    ]}


async def revoke_sessions(user: dict, references: list[str]) -> dict:
    targets = set(references)
    rows = await session_store.console_sessions(user["username"])
    owned = {session_ref(sid): sid for sid, _ in rows}
    if session_ref(user["session_id"]) in targets or targets - owned.keys():
        raise HTTPException(status_code=409, detail="Refresh the session list and retry.")
    count = 0
    for reference in targets:
        count += await session_store.revoke_other(user["username"], user["session_id"],
                                                  owned[reference])
    await write_audit_log(event_type="session", user_name=user["username"], action="revoke_other",
                          object_type="console_session", object_name=user["username"],
                          active_role=user["active_role"], status="success", rows_affected=count)
    return {"signed_out": count}
