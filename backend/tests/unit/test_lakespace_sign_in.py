"""Sign-in, role switch and password change on the LakeSpace engine (ADR-003 D3).

With ``LAKESPACE_ENGINE=lakespace`` the PostgreSQL user store checks passwords and holds
roles, and the gateway confirms each identity by assertion before the session
is used. StarRocks is never asked. Every refusal fails closed and leaves no
session behind.
"""

from __future__ import annotations

from contextlib import asynccontextmanager

import pytest

from app.core.exceptions import StarRocksError
from app.core.metadata_db import MetadataUnavailable
from app.modules.access_control.security_context import SecurityContext
from app.modules.auth import service as service_module
from app.modules.auth.exceptions import (
    InvalidCredentialsError,
    SignInUnavailableError,
    WeakPasswordError,
)
from app.modules.auth.passwords import PasswordRefused
from app.modules.auth.service import AuthService
from app.modules.auth.user_store import SignInRefused, StoredUser
from app.sql_frontend.engine.lakespace import EngineIdentityRefused

PASSWORD = "correct horse battery"


class Gateway:
    """The LakeSpace engine as sign-in sees it: one probe session per identity."""

    name = "lakespace"
    signs_in_by_identity = True

    def __init__(self) -> None:
        self.opened: list[SecurityContext] = []
        self.failure: Exception | None = None

    def connect_as_caller(self, username, password, *, database=None, identity=None):
        assert password == ""  # LakeSpace never receives the login password
        assert identity is not None and identity.principal == username

        @asynccontextmanager
        async def session():
            self.opened.append(identity)
            if self.failure is not None:
                raise self.failure

            class Probe:
                async def activate_role(self, role, *, known_default_role=None):
                    assert role == identity.active_role
                    return role, None

            yield Probe()

        return session()

    def admin(self, purpose):  # StarRocks administration must never run here
        raise AssertionError(f"engine administration on the LakeSpace sign-in path: {purpose}")


class Sessions:
    def __init__(self) -> None:
        self.created: list[dict] = []
        self.deleted: list[str] = []
        self.switched: list[tuple[str, str]] = []
        self.stored_passwords: list[str] = []

    async def credential_epoch(self, username):
        return "current"

    async def role_epoch(self, username):
        return "roles-seen"

    async def create(
        self,
        username,
        encrypted,
        roles,
        *,
        default_role=None,
        active_role=None,
        credential_epoch=None,
        role_epoch=None,
    ):
        assert credential_epoch == "current"
        # Read before the store, so a role change during sign-in is noticed.
        assert role_epoch == "roles-seen"
        self.created.append({"username": username, "roles": roles,
                             "default_role": default_role, "active_role": active_role})
        self.stored_passwords.append(encrypted)
        return f"sess-{len(self.created)}"

    async def delete(self, session_id):
        self.deleted.append(session_id)

    async def set_active_role(self, session_id, role):
        self.switched.append((session_id, role))
        return 4


@pytest.fixture
def gateway(monkeypatch) -> Gateway:
    engine = Gateway()
    monkeypatch.setattr(service_module, "current_engine", lambda: engine)
    return engine


@pytest.fixture
def sessions(monkeypatch) -> Sessions:
    store = Sessions()
    for name in ("create", "delete", "set_active_role", "credential_epoch", "role_epoch"):
        monkeypatch.setattr(service_module.session_store, name, getattr(store, name),
                            raising=False)
    # Sign-in never encrypts a password for a session: there is none to keep.
    assert not hasattr(service_module, "encrypt_password")
    monkeypatch.setattr(service_module, "create_access_token", lambda user, sid: "tok-" + sid)

    async def no_audit(**_):
        return None

    monkeypatch.setattr(service_module, "write_audit_log", no_audit)
    monkeypatch.setattr(AuthService, "_warm_news", lambda *a, **k: _done())
    return store


async def _done() -> None:
    return None


def _user(*, must_change: bool = False) -> StoredUser:
    return StoredUser("alice", frozenset({"analyst", "public"}), "analyst", must_change)


@pytest.fixture
def signs_in(monkeypatch):
    """The store's sign-in: ``outcome`` is a user or the exception it raises."""
    calls: list[tuple[str, str]] = []
    state = {"outcome": _user()}

    class FakeSignIn:
        def __init__(self, database) -> None:
            pass

        async def authenticate(self, name, password, *, request_id=""):
            calls.append((name, password))
            outcome = state["outcome"]
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

    monkeypatch.setattr(service_module, "LakeSpaceSignIn", FakeSignIn)
    monkeypatch.setattr(service_module, "metadata_db", lambda: object())
    return state, calls


async def test_sign_in_uses_the_user_store_and_the_gateway(gateway, sessions, signs_in) -> None:
    _, calls = signs_in
    result = await AuthService().login("alice", PASSWORD)

    assert calls == [("alice", PASSWORD)]
    assert result["status"] == "AUTHENTICATED" and result["access_token"] == "tok-sess-1"
    assert result["roles"] == ["analyst", "public"]
    assert result["active_role"] == result["default_role"] == "analyst"
    assert sessions.created == [{"username": "alice", "roles": ["analyst", "public"],
                                 "default_role": "analyst", "active_role": "analyst"}]
    # The gateway confirmed this session's identity before the token was issued.
    [probe] = gateway.opened
    assert (probe.principal, probe.active_role, probe.session_id,
            probe.security_context_version) == ("alice", "analyst", "sess-1", 1)
    assert sessions.deleted == []
    assert sessions.stored_passwords == [""]  # the session holds no password (D3.3)


async def test_an_administrator_session_carries_the_application_role_name(
    gateway, sessions, signs_in
) -> None:
    """The store keeps ``accountadmin`` folded; the session names it
    ``ACCOUNTADMIN`` so role gates and metadata grants match, and the gateway
    still receives the folded name."""
    state, _ = signs_in
    state["outcome"] = StoredUser("ada", frozenset({"accountadmin", "public"}), "accountadmin",
                                  False)
    result = await AuthService().login("ada", PASSWORD)

    assert result["roles"] == ["ACCOUNTADMIN", "public"]
    assert result["active_role"] == result["default_role"] == "ACCOUNTADMIN"
    assert sessions.created[0]["active_role"] == "ACCOUNTADMIN"
    [probe] = gateway.opened
    assert probe.active_role == "accountadmin"


def test_only_built_in_roles_change_their_session_name() -> None:
    from app.modules.auth.user_store import session_role

    assert session_role("accountadmin") == "ACCOUNTADMIN"
    assert session_role("securityadmin") == "SECURITYADMIN"
    assert session_role("analyst") == "analyst"
    assert session_role("security_admin") == "security_admin"


async def test_a_refused_password_creates_no_session(gateway, sessions, signs_in) -> None:
    signs_in[0]["outcome"] = SignInRefused()
    with pytest.raises(InvalidCredentialsError) as refused:
        await AuthService().login("alice", "wrong")
    assert str(refused.value) == "Invalid username or password"
    assert sessions.created == [] and gateway.opened == []


async def test_a_user_store_outage_is_not_a_wrong_password(gateway, sessions, signs_in) -> None:
    signs_in[0]["outcome"] = MetadataUnavailable()
    with pytest.raises(SignInUnavailableError):
        await AuthService().login("alice", PASSWORD)
    assert sessions.created == []


@pytest.mark.parametrize(
    ("failure", "expected"),
    [
        (EngineIdentityRefused(), InvalidCredentialsError),
        (StarRocksError("SQL error: gateway unreachable"), SignInUnavailableError),
    ],
)
async def test_a_gateway_refusal_or_outage_removes_the_new_session(
    gateway, sessions, signs_in, failure, expected
) -> None:
    gateway.failure = failure
    with pytest.raises(expected):
        await AuthService().login("alice", PASSWORD)
    assert sessions.deleted == ["sess-1"]  # no token, and no session left behind


async def test_a_forced_password_change_signs_in_without_data_access(
    gateway, sessions, signs_in
) -> None:
    signs_in[0]["outcome"] = _user(must_change=True)
    result = await AuthService().login("alice", PASSWORD)
    assert result["status"] == "PASSWORD_CHANGE_REQUIRED"
    assert gateway.opened == []  # no gateway session before the password changes


SESSION = {
    "username": "alice",
    "encrypted_password": "",
    "roles": ["analyst", "public"],
    "assigned_roles": ["analyst", "public"],
    "default_role": "analyst",
    "active_role": "analyst",
    "security_context_version": "3",
}


@pytest.fixture
def session_read(monkeypatch):
    async def get(session_id):
        return dict(SESSION, session_id=session_id)

    monkeypatch.setattr(service_module.session_store, "get", get, raising=False)


async def test_a_role_switch_is_confirmed_by_the_gateway_first(
    gateway, sessions, session_read
) -> None:
    result = await AuthService().switch_role("sess-1", "PUBLIC")
    [probe] = gateway.opened
    assert (probe.active_role, probe.session_id, probe.security_context_version) == (
        "public", "sess-1", 3
    )
    assert sessions.switched == [("sess-1", "public")]
    assert result["active_role"] == "public" and result["security_context_version"] == 4


async def test_a_role_switch_the_gateway_refuses_changes_nothing(
    gateway, sessions, session_read
) -> None:
    gateway.failure = EngineIdentityRefused()
    with pytest.raises(InvalidCredentialsError):
        await AuthService().switch_role("sess-1", "public")
    assert sessions.switched == []


async def test_an_unassigned_role_never_reaches_the_gateway(
    gateway, sessions, session_read
) -> None:
    with pytest.raises(InvalidCredentialsError):
        await AuthService().switch_role("sess-1", "sales")
    assert gateway.opened == [] and sessions.switched == []


@pytest.fixture
def own_password(monkeypatch):
    changes: list[tuple[str, str, str]] = []
    state: dict[str, Exception | None] = {"failure": None}

    class Database:
        @asynccontextmanager
        async def transaction(self, actor):
            yield actor

    class Repository:
        def __init__(self, connection, actor) -> None:
            self.actor = actor

        async def change_own_password(self, current, new):
            if state["failure"] is not None:
                raise state["failure"]
            changes.append((self.actor.principal, current, new))
            return 2

    monkeypatch.setattr(service_module, "metadata_db", Database)
    monkeypatch.setattr(service_module, "LakeSpaceUserRepository", Repository)

    # The store ends a forced change with the password; no separate flag.
    assert not hasattr(service_module, "clear_must_change_password")
    return changes, state


ACTOR = SecurityContext("alice", "analyst", session_id="sess-1")


async def test_a_password_change_goes_to_the_user_store(gateway, own_password) -> None:
    changes, _ = own_password
    result = await AuthService().change_password(
        "alice", PASSWORD, "a new long password 2", "a new long password 2", actor=ACTOR
    )
    assert result["status"] == "PASSWORD_CHANGED"
    assert changes == [("alice", PASSWORD, "a new long password 2")]


@pytest.mark.parametrize(
    ("failure", "expected"),
    [(SignInRefused(), InvalidCredentialsError), (PasswordRefused("too long"), WeakPasswordError),
     (MetadataUnavailable(), SignInUnavailableError)],
)
async def test_a_refused_password_change_maps_to_the_api_error(
    gateway, own_password, failure, expected
) -> None:
    own_password[1]["failure"] = failure
    with pytest.raises(expected):
        await AuthService().change_password(
            "alice", "wrong current", "a new long password 2", "a new long password 2", actor=ACTOR
        )


async def test_a_password_change_for_another_user_is_refused(gateway, own_password) -> None:
    with pytest.raises(InvalidCredentialsError):
        await AuthService().change_password(
            "bob", PASSWORD, "a new long password 2", "a new long password 2", actor=ACTOR
        )
    assert own_password[0] == []


# ── Role lists (Studio's role picker and completions) ────────────────────


@pytest.fixture
def stored_roles(monkeypatch, gateway):
    """The user store at its repository boundary: who read which row."""
    reads: list[tuple[str, str]] = []

    class Transaction:
        def __init__(self, actor) -> None:
            self.actor = actor

        async def __aenter__(self):
            return self.actor

        async def __aexit__(self, *exc):
            return False

    class Database:
        def transaction(self, actor, *, read_only=False):
            assert read_only
            return Transaction(actor)

    class Repository:
        def __init__(self, connection, actor) -> None:
            self.actor = actor

        async def user(self, name):
            reads.append((self.actor.principal, name))
            if name != "alice":
                return None
            return {"user_name": name, "roles": ["public", "analyst", "accountadmin"]}

    monkeypatch.setattr(service_module, "metadata_db", lambda: Database())
    monkeypatch.setattr(service_module, "LakeSpaceUserRepository", Repository)
    return reads


async def test_role_lists_come_from_the_user_store_as_the_user(stored_roles) -> None:
    from app.core.metadata_scope import acting_as_sync

    with acting_as_sync(SecurityContext("alice", "analyst", session_id="s1")):
        # Session names: the built-in role keeps its application name, so the
        # list holds a session's active role.
        assert await AuthService().get_user_roles("alice") == [
            "ACCOUNTADMIN", "analyst", "public"
        ]
    assert stored_roles == [("alice", "alice")]


@pytest.mark.parametrize(
    "actor",
    [None, SecurityContext("bob", "analyst", session_id="s2")],
)
async def test_role_lists_are_never_read_for_another_identity(stored_roles, actor) -> None:
    from contextlib import nullcontext

    from app.core.metadata_db import MetadataPermissionDenied
    from app.core.metadata_scope import acting_as_sync

    with acting_as_sync(actor) if actor else nullcontext(), pytest.raises(
        MetadataPermissionDenied
    ):
        await AuthService().get_user_roles("alice")
    assert stored_roles == []


# ── Setup on the gateway engine: the session holds no password ───────────


@pytest.fixture
def admin_setup(monkeypatch, own_password):
    admin = {**SESSION, "username": "lakespace_admin", "roles": ["accountadmin"],
             "assigned_roles": ["accountadmin"], "default_role": "accountadmin",
             "active_role": "accountadmin"}

    async def get(_session_id):
        return dict(admin)

    async def not_complete():
        return False

    marked: list[str] = []

    async def mark(actor):
        marked.append(actor.principal)

    monkeypatch.setattr(service_module.session_store, "get", get, raising=False)
    monkeypatch.setattr(service_module, "is_setup_complete", not_complete)
    monkeypatch.setattr(service_module, "mark_setup_complete", mark)
    return marked


async def test_setup_checks_the_current_password_with_the_user_store(
    gateway, own_password, admin_setup
) -> None:
    result = await AuthService().setup(
        "lakespace_admin", "sess-1", "a new long password 2", "a new long password 2",
        current_password=PASSWORD,
    )
    assert result["status"] == "SETUP_COMPLETE"
    assert own_password[0] == [("lakespace_admin", PASSWORD, "a new long password 2")]
    assert admin_setup == ["lakespace_admin"]


async def test_setup_without_the_current_password_changes_nothing(
    gateway, own_password, admin_setup
) -> None:
    with pytest.raises(InvalidCredentialsError):
        await AuthService().setup(
            "lakespace_admin", "sess-1", "a new long password 2", "a new long password 2"
        )
    assert own_password[0] == [] and admin_setup == []


# ── session_password: what a session without a password opens with ──────


class _Engine:
    def __init__(self, by_identity: bool) -> None:
        self.signs_in_by_identity = by_identity


def test_a_session_without_a_password_opens_with_none_on_the_gateway(monkeypatch) -> None:
    from app.core.security import session_password

    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: _Engine(True))
    assert session_password("") == "" and session_password(None) == ""


def test_a_stored_password_still_decrypts(monkeypatch) -> None:
    from cryptography.fernet import InvalidToken

    from app.core.security import encrypt_password, session_password

    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: _Engine(True))
    assert session_password(encrypt_password("pw")) == "pw"
    with pytest.raises(InvalidToken):
        session_password("not a fernet token")


async def test_a_signed_in_session_holds_its_active_role_among_its_roles(
    gateway, signs_in, monkeypatch
) -> None:
    """Sign-in, the stored session and every request's security context agree:
    the session's roles are the user's granted roles, default included."""
    from fakeredis.aioredis import FakeRedis

    from app.core.redis import session_store

    state, _ = signs_in
    state["outcome"] = StoredUser("ada", frozenset({"accountadmin", "analyst"}), "accountadmin",
                                  False)
    monkeypatch.setattr(service_module, "create_access_token", lambda user, sid: sid)
    monkeypatch.setattr(service_module, "write_audit_log", lambda **_: _done())
    monkeypatch.setattr(AuthService, "_warm_news", lambda *a, **k: _done())
    async with FakeRedis(decode_responses=True) as redis:
        monkeypatch.setattr(session_store, "_redis", redis)
        result = await AuthService().login("ada", PASSWORD)
        session = await session_store.get(result["access_token"])
    assert session["assigned_roles"] == ["ACCOUNTADMIN", "analyst"]
    assert session["active_role"] == session["default_role"] == "ACCOUNTADMIN"
    identity = SecurityContext.from_session({**session, "session_id": result["access_token"]})
    assert (identity.principal, identity.active_role) == ("ada", "ACCOUNTADMIN")
