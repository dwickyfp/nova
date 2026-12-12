"""HTTP sign-in on the LakeSpace engine, end to end (ADR-003 D3, Lane C).

LakeSpace's user store on a disposable PostgreSQL 17 deployment (migration 0065)
checks the password; the ``lakespace-gateway`` binary on loopback confirms the
identity by assertion and then serves the caller's queries under its policy.
``AuthService`` drives the same calls the sign-in, role switch and password
change endpoints make.

Only the Redis session store is held in memory here; it stores what the real one
stores, and its own contract is tested elsewhere. No StarRocks.
"""

from __future__ import annotations

import itertools

import pytest

from app.modules.access_control.security_context import SecurityContext
from app.modules.auth import service as service_module
from app.modules.auth.exceptions import InvalidCredentialsError
from app.modules.auth.service import AuthService
from tests.integration.test_lakespace_gateway_e2e import (  # noqa: F401
    _run,
    audited,
    gateway,
    gateway_audit,
    gateway_extra,
    gateway_ttl,
    lakespace,
    session_key,
)
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_lakespace_users import store  # noqa: F401

pytestmark = [pytest.mark.gateway, pytest.mark.metadata_pg]

FIRST = "a generated first password 1"
CHOSEN = "alice chose this password 2"


class Sessions:
    """The Redis session store's contract, in memory."""

    def __init__(self) -> None:
        self.rows: dict[str, dict] = {}
        self._ids = itertools.count(1)

    async def create(self, username, encrypted, roles, *, default_role=None, active_role=None,
                     credential_epoch=None, role_epoch=None):
        assert default_role in roles and active_role in roles
        session_id = f"lakespace-session-{next(self._ids)}"
        self.rows[session_id] = {
            "username": username, "encrypted_password": encrypted,
            "roles": list(roles), "assigned_roles": list(roles),
            "default_role": default_role, "active_role": active_role,
            "security_context_version": 1, "session_id": session_id,
            "credential_epoch": credential_epoch or "0",
            "role_epoch": role_epoch or "0",
        }
        return session_id

    async def credential_epoch(self, username):
        return "0"  # no password reset is pending in these runs

    async def role_epoch(self, username):
        return "0"  # no role change is pending in these runs

    async def owned_by(self, session_id, username):
        row = self.rows.get(session_id)
        return bool(row) and row["username"] == username

    async def console_work_revoked(self, session_id):
        return False

    async def get(self, session_id):
        row = self.rows.get(session_id)
        return dict(row) if row else None

    async def delete(self, session_id):
        self.rows.pop(session_id, None)

    async def set_active_role(self, session_id, role):
        row = self.rows[session_id]
        if role not in row["assigned_roles"]:
            raise ValueError("Role is not assigned to this session")
        row["active_role"] = role
        row["security_context_version"] += 1
        return row["security_context_version"]


@pytest.fixture
def sessions(monkeypatch, store) -> Sessions:  # noqa: F811
    import secrets

    from app.core.config import settings

    monkeypatch.setattr(settings, "SECRET_KEY", secrets.token_urlsafe(32))  # this run only
    held = Sessions()
    for name in ("create", "get", "delete", "set_active_role", "credential_epoch",
                 "role_epoch", "owned_by", "console_work_revoked"):
        monkeypatch.setattr(service_module.session_store, name, getattr(held, name),
                            raising=False)
    monkeypatch.setattr(service_module, "metadata_db", lambda: store.web)

    async def no_news(*_args, **_kwargs) -> None:
        return None

    monkeypatch.setattr(AuthService, "_warm_news", no_news)
    return held


def _session_id(result: dict) -> str:
    from app.core.security import decode_token

    return decode_token(result["access_token"])["sid"]


async def test_a_new_user_changes_their_password_then_reads_through_the_gateway(
    store, lakespace, sessions, audited  # noqa: F811
) -> None:
    await store.create("alice", ["Analyst"], "analyst", password=FIRST)
    auth = AuthService()

    forced = await auth.login("alice", FIRST)
    assert forced["status"] == "PASSWORD_CHANGE_REQUIRED"
    assert lakespace.opened == []  # no gateway session before the password changes
    session = sessions.rows[_session_id(forced)]
    changed = await auth.change_password(
        "alice", FIRST, CHOSEN, CHOSEN, actor=SecurityContext.from_session(session)
    )
    assert changed["status"] == "PASSWORD_CHANGED"
    with pytest.raises(InvalidCredentialsError):
        await auth.login("alice", FIRST)

    signed_in = await auth.login("alice", CHOSEN)
    assert signed_in["status"] == "AUTHENTICATED"
    assert (signed_in["roles"], signed_in["active_role"]) == (["analyst"], "analyst")
    session_id = _session_id(signed_in)
    assert lakespace.opened == [("alice", "analyst", 1)]  # the gateway confirmed it
    user = sessions.rows[session_id]
    assert user["encrypted_password"] == ""  # the session holds no password (D3.3)

    result = await _run(user, "SELECT name, salary FROM lakespace.public.emp ORDER BY name")
    assert result.error is None, result.error
    assert result.rows == [["ana", None], ["bo", None]]  # eng rows only, salary masked


async def test_a_role_the_gateway_does_not_grant_is_refused_at_switch(
    store, lakespace, sessions, audited  # noqa: F811
) -> None:
    # The store assigns alice a role the gateway's policy never granted her.
    await store.create("alice", ["analyst", "reader"], "analyst", password=CHOSEN,
                       must_change_password=False)
    session_id = _session_id(await AuthService().login("alice", CHOSEN))
    with pytest.raises(InvalidCredentialsError):
        await AuthService().switch_role(session_id, "READER")
    row = sessions.rows[session_id]
    assert (row["active_role"], row["security_context_version"]) == ("analyst", 1)


async def test_a_granted_switch_moves_reads_to_the_new_role_and_back(
    store, lakespace, sessions, audited  # noqa: F811
) -> None:
    await store.create("dana", ["analyst", "reader"], "analyst", password=CHOSEN,
                       must_change_password=False)
    auth = AuthService()
    session_id = _session_id(await auth.login("dana", CHOSEN))

    switched = await auth.switch_role(session_id, "READER")
    assert (switched["active_role"], switched["security_context_version"]) == ("reader", 2)
    row = sessions.rows[session_id]
    assert (row["active_role"], row["security_context_version"]) == ("reader", 2)
    # The reader role has no grant on emp: the gateway's bound analysis refuses
    # the read as reader before it runs, worded as a missing table (W5 R11).
    refused = await _run(row, "SELECT name FROM lakespace.public.emp")
    assert refused.error_code == "lakespace_object_not_found", refused.error
    assert "the active role may not use it" in (refused.error or "")
    assert (refused.columns, refused.rows) == ([], [])

    back = await auth.switch_role(session_id, "analyst")
    assert (back["active_role"], back["security_context_version"]) == ("analyst", 3)
    result = await _run(sessions.rows[session_id],
                        "SELECT name FROM lakespace.public.emp ORDER BY name")
    assert result.error is None and result.rows == [["ana"], ["bo"]]
    # Each read opened a session for its own role and version; none was reused.
    assert ("dana", "reader", 2) in lakespace.opened and ("dana", "analyst", 3) in lakespace.opened


async def test_a_user_the_gateway_does_not_know_gets_no_session(
    store, lakespace, sessions  # noqa: F811
) -> None:
    await store.create("carol", ["analyst"], "analyst", password=CHOSEN,
                       must_change_password=False)
    with pytest.raises(InvalidCredentialsError):
        await AuthService().login("carol", CHOSEN)
    assert lakespace.opened == [("carol", "analyst", 1)]
    assert sessions.rows == {}  # the refused sign-in left nothing behind


async def test_a_wrong_password_never_reaches_the_gateway(
    store, lakespace, sessions  # noqa: F811
) -> None:
    await store.create("alice", ["analyst"], "analyst", password=CHOSEN,
                       must_change_password=False)
    with pytest.raises(InvalidCredentialsError):
        await AuthService().login("alice", "not the password")
    assert lakespace.opened == [] and sessions.rows == {}


async def test_role_lists_are_the_users_own_stored_roles(
    store, lakespace, sessions, audited  # noqa: F811
) -> None:
    from app.core.metadata_db import MetadataPermissionDenied
    from app.core.metadata_scope import acting_as_sync

    await store.create("alice", ["Analyst", "reader"], "analyst", password=CHOSEN,
                       must_change_password=False)
    await store.create("bob", ["analyst"], "analyst", password=CHOSEN,
                       must_change_password=False)
    alice = sessions.rows[_session_id(await AuthService().login("alice", CHOSEN))]
    with acting_as_sync(SecurityContext.from_session(alice)):
        assert await AuthService().get_user_roles("alice") == ["analyst", "reader"]
        with pytest.raises(MetadataPermissionDenied):
            await AuthService().get_user_roles("bob")
