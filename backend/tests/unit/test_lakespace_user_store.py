"""LakeSpace's user store without PostgreSQL: the Argon2id policy and its cost,
the folded active role a sign-in opens, the identity assertion it signs, and
the sign-in flow's transactions, outcomes and audit. The store itself runs on
PG17 in tests/integration/test_metadata_lakespace_users.py."""

from __future__ import annotations

import base64
import json
import time
from contextlib import asynccontextmanager

import pytest
from argon2 import PasswordHasher
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from app.modules.access_control.security_context import SecurityContext
from app.modules.auth import passwords, user_store
from app.modules.auth.passwords import (
    MAX_PASSWORD_LENGTH,
    PasswordRefused,
    hash_password,
    verify_password,
)
from app.modules.auth.user_store import (
    SIGN_IN_ACTOR,
    LakeSpaceSignIn,
    LakeSpaceUserRepository,
    PasswordChangeRequired,
    RoleNotAssigned,
    SignInRefused,
    StoredUser,
    open_user_session,
)
from app.sql_frontend.engine.assertion import AssertionKey

PASSWORD = "correct horse battery 4"


def claims(assertion):
    payload = assertion.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))


# ── password hashing ──────────────────────────────────────────────────


def test_a_hash_is_argon2id_with_its_parameters_recorded():
    stored = hash_password(PASSWORD)
    assert stored.startswith("$argon2id$v=19$m=65536,t=3,p=4$")
    assert PASSWORD not in stored
    assert hash_password(PASSWORD) != stored  # salted
    assert verify_password(stored, PASSWORD) == (True, None)
    assert verify_password(stored, "wrong password") == (False, None)


def test_the_parameters_cost_what_the_store_relies_on():
    """ADR-003 D3.2: measure the chosen parameters on this machine.

    A hash must cost real work (a floor far above a fast hash, so a guess is
    expensive) and stay bounded (so sign-in stays responsive and one request
    cannot tie up a worker). Measured: about 70 ms on an Apple M-series core.
    """
    hasher_floor_ms, ceiling_ms = 5.0, 2000.0
    timings = []
    for _ in range(3):
        started = time.perf_counter()
        stored = hash_password(PASSWORD)
        hashed = (time.perf_counter() - started) * 1000
        started = time.perf_counter()
        assert verify_password(stored, PASSWORD)[0]
        verified = (time.perf_counter() - started) * 1000
        timings.append((hashed, verified))
    best_hash = min(hashed for hashed, _ in timings)
    best_verify = min(verified for _, verified in timings)
    assert hasher_floor_ms <= best_hash <= ceiling_ms, timings
    assert hasher_floor_ms <= best_verify <= ceiling_ms, timings
    assert passwords.MEMORY_COST_KIB >= 64 * 1024 and passwords.TIME_COST >= 3


def test_a_weaker_stored_hash_is_rehashed_on_a_match_only():
    weak = PasswordHasher(time_cost=1, memory_cost=8192, parallelism=1).hash(PASSWORD)
    matched, rehash = verify_password(weak, PASSWORD)
    assert matched and rehash is not None
    assert rehash.startswith("$argon2id$v=19$m=65536,t=3,p=4$")
    assert verify_password(rehash, PASSWORD) == (True, None)
    assert verify_password(weak, "wrong password") == (False, None)


@pytest.mark.parametrize("stored", [None, "", "not a hash", "$argon2id$v=19$m=1,t=1,p=1$x$y"])
def test_no_usable_hash_never_matches(stored):
    assert verify_password(stored, PASSWORD) == (False, None)


@pytest.mark.parametrize("password", ["", "x" * (MAX_PASSWORD_LENGTH + 1), "a\x00b", None, 7])
def test_an_unacceptable_password_never_matches(password):
    stored = hash_password(PASSWORD)
    assert verify_password(stored, password) == (False, None)


@pytest.mark.parametrize(
    "password",
    ["", "short", "x" * (MAX_PASSWORD_LENGTH + 1), "long\x00enough", "12345678901",
     "abcdefghijkl"],
)
def test_a_new_password_follows_the_rules(password):
    with pytest.raises(PasswordRefused):
        hash_password(password)


def test_existing_short_digitless_password_still_signs_in():
    old = PasswordHasher(time_cost=1, memory_cost=8192, parallelism=1).hash("old-pass")
    matched, renewed = verify_password(old, "old-pass")
    assert matched and renewed is not None
    assert verify_password(renewed, "old-pass") == (True, None)


def test_an_unknown_user_costs_one_hash_like_a_wrong_password(monkeypatch):
    calls = []
    real = passwords._HASHER

    class Counting:
        def hash(self, password):
            return real.hash(password)

        def verify(self, stored, password):
            calls.append(stored)
            return real.verify(stored, password)

    passwords._unknown_user_hash()  # made once per process, before counting
    monkeypatch.setattr(passwords, "_HASHER", Counting())
    assert verify_password(None, PASSWORD) == (False, None)
    assert len(calls) == 1 and calls[0].startswith("$argon2id$")


# ── the identity a sign-in opens ──────────────────────────────────────

USER = StoredUser("alice", frozenset({"analyst", "public"}), "analyst", must_change_password=False)
KEY = AssertionKey("k1", Ed25519PrivateKey.generate())


def test_the_default_role_unless_another_assigned_role_is_asked_for():
    assert USER.identity(session_id="s1").active_role == "analyst"
    identity = USER.identity(session_id="s1", role=" PUBLIC ", security_context_version=4)
    assert (identity.principal, identity.active_role, identity.session_id,
            identity.security_context_version) == ("alice", "public", "s1", 4)
    for role in ("sales", "ACCOUNTADMIN", ""):
        with pytest.raises((RoleNotAssigned, ValueError)):
            USER.identity(session_id="s1", role=role)


class Gateway:
    """Records the assertion a session is opened with."""

    def __init__(self):
        self.assertions = []

    def open_session(self, assertion):
        self.assertions.append(assertion)
        return object()


def test_the_session_is_opened_with_the_folded_stored_role():
    gateway = Gateway()
    identity = SecurityContext("alice", "Analyst", session_id="s1", security_context_version=2)
    session = open_user_session(gateway, KEY, USER, identity)
    assert (session.principal, session._role) == ("alice", "analyst")
    signed = claims(gateway.assertions[0])
    assert (signed["sub"], signed["role"], signed["scv"], signed["sid"], signed["kind"]) == (
        "alice", "analyst", 2, "s1", "user")
    assert PASSWORD not in gateway.assertions[0]


@pytest.mark.parametrize(("identity", "user", "error"), [
    (SecurityContext("bob", "analyst", session_id="s1"), USER, SignInRefused),
    (SecurityContext("alice", "analyst", session_id="s1", principal_type="SERVICE"), USER,
     SignInRefused),
    (SecurityContext("alice", "sales", session_id="s1"), USER, RoleNotAssigned),
    (SecurityContext("alice", "analyst", session_id="s1"),
     StoredUser("alice", frozenset({"analyst"}), "analyst", must_change_password=True),
     PasswordChangeRequired),
    (SecurityContext("alice", "analyst"), USER, ValueError),
])
def test_a_session_is_refused_for_anything_but_the_signed_in_user(identity, user, error):
    gateway = Gateway()
    with pytest.raises(error):
        open_user_session(gateway, KEY, user, identity)
    assert gateway.assertions == []  # nothing was signed


def test_refusals_never_say_why():
    assert str(SignInRefused()) == "The user name or password is not correct"


# ── the sign-in flow ──────────────────────────────────────────────────


class FakeDatabase:
    def __init__(self):
        self.transactions = []

    @asynccontextmanager
    async def transaction(self, actor, *, read_only=False, request_id=""):
        self.transactions.append((actor, read_only, request_id))
        yield object()


class FakeRepository:
    credential_row: dict | None = None
    outcome = "signed_in"
    recorded: list = []
    audited: list = []

    def __init__(self, connection, actor):
        assert actor is SIGN_IN_ACTOR

    async def credential(self, name):
        return self.credential_row

    async def record_sign_in(self, name, *, revision, succeeded, rehash):
        self.recorded.append((name, revision, succeeded, rehash))
        return self.outcome

    async def audit_sign_in(self, name, *, signed_in, reason):
        self.audited.append((name, signed_in, reason))


@pytest.fixture
def repository(monkeypatch):
    FakeRepository.credential_row = {
        "password_hash": hash_password(PASSWORD), "must_change_password": True,
        "locked": False, "default_role": "analyst", "roles": ["analyst", "public"],
        "revision": 7,
    }
    FakeRepository.outcome = "signed_in"
    FakeRepository.recorded, FakeRepository.audited = [], []
    monkeypatch.setattr(user_store, "LakeSpaceUserRepository", FakeRepository)
    return FakeRepository


async def test_sign_in_reads_verifies_outside_a_transaction_then_records(repository):
    database = FakeDatabase()
    user = await LakeSpaceSignIn(database).authenticate("alice", PASSWORD, request_id="r1")
    assert user == StoredUser("alice", frozenset({"analyst", "public"}), "analyst", True)
    assert database.transactions == [(SIGN_IN_ACTOR, True, "r1"), (SIGN_IN_ACTOR, False, "r1")]
    assert repository.recorded == [("alice", 7, True, None)]
    assert repository.audited == [("alice", True, "signed_in")]


@pytest.mark.parametrize("outcome", ["refused", "locked", "stale", "unknown"])
async def test_any_outcome_but_signed_in_is_refused_and_audited(repository, outcome):
    repository.outcome = outcome
    with pytest.raises(SignInRefused):
        await LakeSpaceSignIn(FakeDatabase()).authenticate("alice", PASSWORD)
    assert repository.audited == [("alice", False, outcome)]


async def test_a_wrong_password_is_recorded_as_a_failure(repository):
    repository.outcome = "refused"
    with pytest.raises(SignInRefused):
        await LakeSpaceSignIn(FakeDatabase()).authenticate("alice", "wrong password")
    assert repository.recorded == [("alice", 7, False, None)]


async def test_an_unknown_user_is_audited_without_recording_state(repository):
    repository.credential_row = None
    with pytest.raises(SignInRefused):
        await LakeSpaceSignIn(FakeDatabase()).authenticate("nobody", PASSWORD)
    assert repository.recorded == []
    assert repository.audited == [("nobody", False, "unknown")]


# ── the repository's own checks ───────────────────────────────────────


class Info:
    def __init__(self, status):
        self.transaction_status = status


class Connection:
    def __init__(self, status):
        self.info = Info(status)


async def test_the_repository_requires_an_active_metadata_transaction():
    from psycopg.pq import TransactionStatus

    repository = LakeSpaceUserRepository(Connection(TransactionStatus.IDLE), SIGN_IN_ACTOR)
    with pytest.raises(ValueError, match="active metadata transaction"):
        await repository.user("alice")


def test_roles_are_folded_named_and_deduplicated():
    assert user_store._folded_roles(["Analyst", "analyst ", "PUBLIC"]) == ["analyst", "public"]
    for roles in ([], [" "]):
        with pytest.raises(ValueError):
            user_store._folded_roles(roles)
