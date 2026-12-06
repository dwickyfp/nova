"""Password hashing for LakeSpace's user store (ADR-003 D3.2).

Argon2id with RFC 9106's second recommended parameter set (64 MiB, three
passes, four lanes), through argon2-cffi. The PHC string a hash produces
records its own parameters, so the parameters can be raised later: a stored
hash made with weaker ones is replaced at the next successful sign-in.

A password is never logged, stored or returned; neither is a hash.
"""

from __future__ import annotations

from functools import lru_cache

from argon2 import PasswordHasher, Type
from argon2.exceptions import InvalidHashError, VerificationError

TIME_COST = 3
MEMORY_COST_KIB = 64 * 1024
PARALLELISM = 4
HASH_LENGTH = 32
SALT_LENGTH = 16
#: NIST SP 800-63B's minimum for a chosen password.
MIN_PASSWORD_LENGTH = 8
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


def _acceptable(password: object) -> bool:
    return (
        isinstance(password, str)
        and 0 < len(password) <= MAX_PASSWORD_LENGTH
        and "\x00" not in password
    )


def hash_password(password: str) -> str:
    """A new Argon2id PHC string for a password a user or administrator chose."""
    if not _acceptable(password) or len(password) < MIN_PASSWORD_LENGTH:
        raise PasswordRefused(
            f"A password has {MIN_PASSWORD_LENGTH} to {MAX_PASSWORD_LENGTH} characters"
        )
    return _HASHER.hash(password)


@lru_cache(maxsize=1)
def _unknown_user_hash() -> str:
    # Verified against when there is no stored hash, so an unknown user or one
    # without a password costs the same time as a wrong password.
    return _HASHER.hash("nova-user-store-placeholder")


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
