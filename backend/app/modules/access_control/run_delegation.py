"""Signed grants that let one scheduled run act as its owner on the gateway engine.

A scheduled run has no signed-in owner. On StarRocks the worker account
impersonates the owner, which the gateway allows per owner
(:mod:`app.modules.task_orchestration.delegation`). The gateway engine has no
impersonation: the app asserts every session's identity. A run grant is what
the app signs once per scheduled run, before the run's sandbox holds any data
token. It names the owner, the run's one role, the delegated session and the
run (its sandbox runtime), and it expires no later than the run's deadline.

The delegated session record carries the grant, and every resolution of that
session verifies it (``data_tokens.resolve_session``). The following are all
refused:

- a record written to the session store without the signing key;
- a grant for another owner, role, session or run;
- an expired grant;
- a grant signed under a key that is no longer the deployment's.

The gateway still checks, for every session it opens, that the owner is
enabled and holds the role.

The grant is a compact JWS (Ed25519) under the deployment's assertion key,
with its own ``typ`` so it can never be presented as an identity assertion.
"""

from __future__ import annotations

import base64
import binascii
import json
import time

from cryptography.exceptions import InvalidSignature

from app.core.config import settings
from app.sql_frontend.engine.assertion import AssertionKey, sign_jws

TYPE = "run-delegation+jwt"
CLAIMS = frozenset({"sub", "role", "sid", "run", "iat", "exp"})
#: How far ``iat`` may be ahead of this process's clock, in seconds.
CLOCK_SKEW = 5


class GrantRefused(ValueError):
    """The grant does not authorize this run; the message is safe to audit."""


def max_lifetime() -> int:
    """A grant lives at most as long as a Python task run may."""
    return settings.TASK_PYTHON_TIMEOUT_SECONDS + 600


def sign_grant(
    key: AssertionKey,
    *,
    owner: str,
    role: str,
    session: str,
    run: str,
    lifetime: int,
    now: int | None = None,
) -> str:
    """Sign a grant for exactly this owner, role, delegated session and run."""
    if not owner or not role or not session or not run:
        raise GrantRefused("A run grant names an owner, one role, a session and a run")
    if type(lifetime) is not int or not 1 <= lifetime <= max_lifetime():
        raise GrantRefused("A run grant lives at most as long as the run")
    issued = int(time.time()) if now is None else now
    claims = {
        "sub": owner,
        "role": role,
        "sid": session,
        "run": run,
        "iat": issued,
        "exp": issued + lifetime,
    }
    return sign_jws(key, {"alg": "EdDSA", "typ": TYPE, "kid": key.kid}, claims)


def _part(encoded: str) -> dict:
    try:
        value = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
    except (binascii.Error, ValueError):
        raise GrantRefused("The run grant is malformed") from None
    if not isinstance(value, dict):
        raise GrantRefused("The run grant is malformed")
    return value


def verify_grant(
    key: AssertionKey,
    grant: str,
    *,
    owner: str,
    role: str,
    session: str,
    run: str,
    now: int | None = None,
) -> None:
    """Raise :class:`GrantRefused` unless ``grant`` authorizes exactly this run now."""
    parts = (grant or "").split(".")
    if len(parts) != 3:
        raise GrantRefused("The run grant is malformed")
    header, claims = _part(parts[0]), _part(parts[1])
    if header != {"alg": "EdDSA", "typ": TYPE, "kid": key.kid}:
        raise GrantRefused("The run grant was not signed under this deployment's key")
    try:
        signature = base64.urlsafe_b64decode(parts[2] + "=" * (-len(parts[2]) % 4))
        key.private_key.public_key().verify(
            signature, f"{parts[0]}.{parts[1]}".encode("ascii")
        )
    except (binascii.Error, ValueError, InvalidSignature):
        raise GrantRefused("The run grant's signature does not verify") from None
    if set(claims) != CLAIMS:
        raise GrantRefused("The run grant is malformed")
    issued, expires = claims["iat"], claims["exp"]
    if type(issued) is not int or type(expires) is not int:
        raise GrantRefused("The run grant is malformed")
    if (claims["sub"], claims["role"], claims["sid"], claims["run"]) != (
        owner, role, session, run,
    ):
        raise GrantRefused("The run grant is for another run")
    current = int(time.time()) if now is None else now
    if not 0 < expires - issued <= max_lifetime():
        raise GrantRefused("The run grant outlives the run")
    if issued > current + CLOCK_SKEW:
        raise GrantRefused("The run grant is not valid yet")
    if expires <= current:
        raise GrantRefused("The run grant has expired")


__all__ = ["CLAIMS", "TYPE", "GrantRefused", "max_lifetime", "sign_grant", "verify_grant"]
