from types import SimpleNamespace

import pytest

from app.modules.access_control import router as access_router
from app.modules.access_control.schemas import DataScopeRequest
from app.modules.access_control.security_context import SecurityContext, SecurityContextError
from app.modules.assistant.security import observation_context, secured_thread
from app.modules.assistant.state import AssistantMessage, AssistantThread
from app.modules.assistant.tools.query_execute import _active_role


def session(role="marketing", version=7):
    return {
        "username": "alice", "roles": ["marketing", "finance"],
        "active_role": role, "security_context_version": version, "session_id": "session-a",
    }


@pytest.mark.asyncio
async def test_per_person_data_scopes_are_refused():
    body = DataScopeRequest(
        principal="alice", role="marketing", database="analytics", table="sales",
        bindings=[{"dimension": "city", "column": "city", "values": ["Jakarta"]}],
    )
    admin = {**session(role="SECURITYADMIN"), "roles": ["SECURITYADMIN"]}
    with pytest.raises(access_router.HTTPException) as refused:
        await access_router.put_data_scope(body, admin)
    assert refused.value.status_code == 400
    assert "row condition for the role" in refused.value.detail


def test_body_role_and_assignment_order_cannot_select_tool_role():
    assert _active_role(SimpleNamespace(user=session(), role="finance")) == "marketing"
    for user in ({}, {"username": "alice", "roles": ["finance", "marketing"]}):
        with pytest.raises(SecurityContextError):
            _active_role(SimpleNamespace(user=user, role="finance"))
    user = session()
    user["active_role"] = "unassigned"
    with pytest.raises(SecurityContextError):
        _active_role(SimpleNamespace(user=user))


def test_observations_are_bound_to_principal_role_epoch_and_session():
    security = SecurityContext.from_session(session())
    stamp = observation_context(security)
    thread = AssistantThread(thread_id="t", user_name="alice", title="Conversation")
    thread.messages = [
        AssistantMessage("legacy", "assistant", "salary", steps=[{"kind": "table"}]),
        AssistantMessage("current", "assistant", "city", security_context=stamp),
    ]
    assert [m.message_id for m in secured_thread(thread, security).messages] == ["current"]
    for changed in (
        {**session(), "active_role": "finance"},
        {**session(), "security_context_version": 8},
        {**session(), "username": "bob"},
        {**session(), "session_id": "session-b"},
    ):
        assert secured_thread(thread, SecurityContext.from_session(changed)).messages == []
    assert len(thread.messages) == 2


@pytest.mark.parametrize("mode,roles", [
    ("none", []), ("all", []), ("explicit", []), ("explicit", ["marketing", "finance"]),
])
def test_ambiguous_default_roles_are_rejected(monkeypatch, mode, roles):
    from app.modules.users.schemas import UserCreate

    with pytest.raises(ValueError, match="Exactly one"):
        UserCreate(username="alice", password="test", default_role_mode=mode, default_roles=roles)


def test_ranger_accepts_one_explicit_default(monkeypatch):
    from app.modules.users.schemas import UserCreate

    user = UserCreate(
        username="alice", password="test", default_role_mode="explicit", default_roles=["marketing"]
    )
    assert user.default_roles == ["marketing"]


@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["health", "list_policies", "list_roles"])
async def test_access_control_reads_refuse_a_non_admin_role_with_403(route):
    """A non-admin active role is refused cleanly, not reported as a server error."""
    from fastapi import HTTPException

    with pytest.raises(HTTPException) as refused:
        await getattr(access_router, route)(session(role="marketing"))

    assert refused.value.status_code == 403
    assert "not authorized" in refused.value.detail
