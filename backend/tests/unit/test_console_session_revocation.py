import asyncio
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.core import console_query_session as watcher
from app.core.exceptions import SessionExpiredError
from app.modules.auth import console_sessions as sessions


@pytest.mark.asyncio
async def test_session_references_are_scoped_to_owner_and_current_login_is_preserved(monkeypatch):
    user = {"username": "alice", "session_id": "this", "active_role": "ANALYST"}
    monkeypatch.setattr(sessions.session_store, "console_sessions", AsyncMock(return_value=[
        ("this", {"device": "Console session"}), ("other", {"device": "Edge on Windows"}),
    ]))
    revoke = AsyncMock(return_value=1)
    monkeypatch.setattr(sessions.session_store, "revoke_other", revoke)
    audit = AsyncMock()
    monkeypatch.setattr(sessions, "write_audit_log", audit)
    listing = await sessions.list_sessions(user)
    assert listing["sessions"][0]["current"] and not listing["sessions"][1]["current"]
    target = sessions.session_ref("other")
    assert target != "other"
    for invalid in ["someone-elses-ref", sessions.session_ref("this")]:
        with pytest.raises(HTTPException):
            await sessions.revoke_sessions(user, [target, invalid])
    revoke.assert_not_awaited()
    assert await sessions.revoke_sessions(user, [target]) == {"signed_out": 1}
    revoke.assert_awaited_once_with("alice", "this", "other")
    assert audit.await_args.kwargs["active_role"] == "ANALYST"


@pytest.mark.asyncio
async def test_revoked_engine_work_is_stopped_under_its_own_role(monkeypatch):
    check = AsyncMock(return_value=True)
    monkeypatch.setattr(watcher.session_store, "console_work_revoked", AsyncMock(return_value=True))
    monkeypatch.setattr(watcher.session_store, "owned_by", check)
    stop = AsyncMock()
    identity = watcher.console_identity.set(("alice", "other", "FINANCE"))
    try:
        with pytest.raises(SessionExpiredError):
            async with watcher.while_signed_in("alice", stop):
                await asyncio.wait_for(asyncio.Event().wait(), timeout=4)
    finally:
        watcher.console_identity.reset(identity)
    stop.assert_awaited_once_with("FINANCE")
    assert all(call.args == ("other", "alice") for call in check.await_args_list)


def test_session_labels_only_include_recognized_device_fields():
    assert sessions.device_label("Windows Chrome/101 Edg/101") == "Edge on Windows"
    assert sessions.device_label("arbitrary-private-agent") == "Console"
