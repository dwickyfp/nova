"""The password history rule (USER_STORE.md, "Password history").

A new password may not be one of the account's last three. The comparison
verifies exactly three times whatever the history holds and wherever a match
is, refuses with one generic answer, and the repository checks the history
against the revision its change names before it hashes or writes anything.
"""

from __future__ import annotations

import pytest

from app.core.metadata_db import MetadataConflict
from app.modules.access_control.security_context import SecurityContext
from app.modules.auth import passwords
from app.modules.auth import user_store as store_module
from app.modules.auth.exceptions import WeakPasswordError
from app.modules.auth.passwords import (
    PASSWORD_HISTORY_DEPTH,
    PASSWORD_REUSED,
    PasswordRefused,
    PasswordReused,
    hash_password,
    in_password_history,
)
from app.modules.auth.service import AuthService
from app.modules.auth.user_store import LakeSpaceUserRepository

OLD = "an older passphrase 1"
NEW = "a brand new passphrase 2"


@pytest.fixture(scope="module")
def verifiers() -> list[str]:
    return [hash_password(OLD), hash_password("another passphrase 3"),
            hash_password("and one more phrase 4")]


def _counting(monkeypatch) -> list[str | None]:
    calls: list[str | None] = []
    real = passwords.verify_password

    def count(stored, password):
        calls.append(stored)
        return real(stored, password)

    monkeypatch.setattr(passwords, "verify_password", count)
    return calls


@pytest.mark.parametrize("held", [0, 1, 3])
def test_every_check_verifies_three_times(monkeypatch, verifiers, held) -> None:
    calls = _counting(monkeypatch)
    assert in_password_history(verifiers[:held], NEW) is False
    assert len(calls) == PASSWORD_HISTORY_DEPTH


@pytest.mark.parametrize("position", [0, 1, 2])
def test_a_match_anywhere_is_found_without_stopping_early(monkeypatch, verifiers, position):
    calls = _counting(monkeypatch)
    ordered = verifiers[position:] + verifiers[:position]
    assert in_password_history(ordered, OLD) is True
    assert len(calls) == PASSWORD_HISTORY_DEPTH


def test_only_the_last_three_count(verifiers) -> None:
    assert in_password_history([*verifiers[1:], hash_password(NEW), verifiers[0]], OLD) is False


def test_the_refusal_is_one_generic_answer() -> None:
    refused = PasswordReused()
    assert isinstance(refused, PasswordRefused) and str(refused) == PASSWORD_REUSED
    assert "argon2" not in PASSWORD_REUSED and "three" in PASSWORD_REUSED


class _Connection:
    def __init__(self, history: list[str], revision: int) -> None:
        self.history, self.revision, self.statements = history, revision, []

    async def execute(self, query, params=()):
        self.statements.append(query)
        rows = []
        if "user_password_history" in query:
            rows = [{"verifiers": self.history, "revision": self.revision}]
        elif query.startswith("UPDATE"):
            rows = [{"revision": self.revision + 1}]
        return _Cursor(rows)


class _Cursor:
    def __init__(self, rows):
        self.rows = rows

    async def fetchone(self):
        return self.rows[0] if self.rows else None


async def _repository(monkeypatch, connection) -> LakeSpaceUserRepository:
    repository = LakeSpaceUserRepository(connection, SecurityContext("admin", "ACCOUNTADMIN"))

    async def bound():
        return None

    monkeypatch.setattr(repository, "_bound", bound)
    return repository


async def test_a_reused_password_is_refused_before_anything_is_written(monkeypatch, verifiers):
    connection = _Connection(verifiers, 4)
    repository = await _repository(monkeypatch, connection)
    hashed = []
    monkeypatch.setattr(store_module, "hash_password", lambda value: hashed.append(value) or "x")
    with pytest.raises(PasswordReused):
        await repository.set_password("ana", OLD, expected_revision=4)
    assert hashed == [] and not any(s.startswith("UPDATE") for s in connection.statements)


async def test_a_history_at_another_revision_is_a_conflict(monkeypatch, verifiers):
    repository = await _repository(monkeypatch, _Connection(verifiers, 5))
    with pytest.raises(MetadataConflict):
        await repository.set_password("ana", NEW, expected_revision=4)


async def test_the_length_rule_is_checked_before_the_history(monkeypatch, verifiers):
    connection = _Connection(verifiers, 4)
    repository = await _repository(monkeypatch, connection)
    with pytest.raises(PasswordRefused) as refused:
        await repository.set_password("ana", "short", expected_revision=4)
    assert not isinstance(refused.value, PasswordReused) and connection.statements == []


async def test_a_new_password_is_written_against_the_checked_revision(monkeypatch, verifiers):
    connection = _Connection(verifiers, 4)
    repository = await _repository(monkeypatch, connection)
    assert await repository.set_password("ana", NEW, expected_revision=4) == 5
    [update] = [s for s in connection.statements if s.startswith("UPDATE")]
    assert "revision=%s" in update


async def test_a_reused_password_reads_as_the_rule_on_the_change_password_form(monkeypatch):
    class Transaction:
        async def __aenter__(self):
            return object()

        async def __aexit__(self, *exc):
            return False

    class Database:
        def transaction(self, actor):
            return Transaction()

    class Repository:
        def __init__(self, *args):
            pass

        async def change_own_password(self, current, new):
            raise PasswordReused()

    from app.modules.auth import service as service_module

    monkeypatch.setattr(service_module, "metadata_db", lambda: Database())
    monkeypatch.setattr(service_module, "LakeSpaceUserRepository", Repository)
    with pytest.raises(WeakPasswordError) as refused:
        await AuthService().change_password(
            "ana", OLD, NEW, NEW, actor=SecurityContext("ana", "analyst"))
    assert (refused.value.message, refused.value.status_code) == (PASSWORD_REUSED, 400)
