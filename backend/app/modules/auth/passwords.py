"""Password hashing for LakeSpace's user store (ADR-003 D3.2).

Argon2id with RFC 9106's second recommended parameter set (64 MiB, three
passes, four lanes), through argon2-cffi. The PHC string a hash produces
records its own parameters, so the parameters can be raised later: a stored
hash made with weaker ones is replaced at the next successful sign-in.

A password is never logged, stored or returned; neither is a hash.
"""

from __future__ import annotations

from collections.abc import Sequence
from functools import lru_cache

from argon2 import PasswordHasher, Type
from argon2.exceptions import InvalidHashError, VerificationError

TIME_COST = 3
MEMORY_COST_KIB = 64 * 1024
PARALLELISM = 4
HASH_LENGTH = 32
SALT_LENGTH = 16
MIN_PASSWORD_LENGTH = 12
PASSWORD_RULE = "Use 12 to 1024 characters, including a number"
#: How many of the user's passwords a new one may not repeat: the current one
#: and the two before it (``lakespace_user_password_history``, migration 0134).
PASSWORD_HISTORY_DEPTH = 3
#: The one answer to a repeated password; it never says which one matched.
PASSWORD_REUSED = "Choose a password that is not one of the last three for this account"
#: Bounds the work one unauthenticated request can ask for.
MAX_PASSWORD_LENGTH = 1024

_HASHER = PasswordHasher(
    time_cost=TIME_COST,
    memory_cost=MEMORY_COST_KIB,
    parallelism=PARALLELISM,
    hash_len=HASH_LENGTH,
    salt_len=SALT_LENGTH,
    type=Type.ID,
)


class PasswordRefused(ValueError):
    """A new password does not meet the store's rules; nothing was stored."""


class PasswordReused(PasswordRefused):
    """A new password is one of the account's last three; nothing was stored."""

    def __init__(self) -> None:
        super().__init__(PASSWORD_REUSED)


def _acceptable(password: object) -> bool:
    return (
        isinstance(password, str)
        and 0 < len(password) <= MAX_PASSWORD_LENGTH
        and "\x00" not in password
    )


def validate_new_password(password: str) -> None:
    if (not _acceptable(password) or len(password) < MIN_PASSWORD_LENGTH
            or not any("0" <= character <= "9" for character in password)):
        raise PasswordRefused(PASSWORD_RULE)


def hash_password(password: str) -> str:
    """A new Argon2id PHC string for a password a user or administrator chose."""
    validate_new_password(password)
    return _HASHER.hash(password)


@lru_cache(maxsize=1)
def _unknown_user_hash() -> str:
    # Verified against when there is no stored hash, so an unknown user or one
    # without a password costs the same time as a wrong password.
    return _HASHER.hash("lakespace-user-store-placeholder")


def verify_password(stored: str | None, password: str) -> tuple[bool, str | None]:
    """Whether ``password`` matches ``stored``, and a rehash when it is weaker.

    The second value is a new hash of the same password when the stored one
    was made with older parameters, else ``None``. Blocking (about one Argon2
    hash of CPU and 64 MiB); async callers use ``asyncio.to_thread``.
    """
    if not _acceptable(password):
        password = ""
    try:
        _HASHER.verify(stored or _unknown_user_hash(), password or "\x00")
    except (VerificationError, InvalidHashError):
        return False, None
    if stored is None or not password:
        return False, None
    return True, (_HASHER.hash(password) if _HASHER.check_needs_rehash(stored) else None)


def in_password_history(verifiers: Sequence[str], password: str) -> bool:
    """Whether ``password`` matches any of the stored ``verifiers``.

    Always verifies exactly ``PASSWORD_HISTORY_DEPTH`` times, padding a short
    history with the placeholder and never stopping at a match, so the time
    taken says neither how long the history is nor which entry matched.
    Blocking (about three Argon2 verifications); async callers use
    ``asyncio.to_thread``.
    """
    candidates: list[str | None] = list(verifiers[:PASSWORD_HISTORY_DEPTH])
    candidates += [None] * (PASSWORD_HISTORY_DEPTH - len(candidates))
    matched = False
    for stored in candidates:
        found, _ = verify_password(stored, password)
        matched = matched or found
    return matched
