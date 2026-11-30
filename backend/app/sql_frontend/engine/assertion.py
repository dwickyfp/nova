"""Identity assertions: how Nova opens a gateway session without a password.

The contract is docs/architecture/native-engine/IDENTITY_ASSERTION.md
(ADR-003 D3.4). The app signs a short-lived compact JWS (Ed25519) that names
one principal, its one active role, the Nova session's security context
version and the session; the Nova gateway verifies it before it opens a
session. Nothing in the product path calls this yet: StarRocks is the only
engine until the W5 cutover, and the Nova implementation of the Engine Port is
the one caller that will sign.

An assertion never carries a password or any other credential, and the
signing key never leaves Nova's app processes.
"""

from __future__ import annotations

import base64
import json
import secrets
import time
from dataclasses import dataclass
from typing import Literal

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from app.sql_frontend.engine.starrocks import SERVICE_PURPOSES

ISSUER = "nova-app"
AUDIENCE = "nova-gateway"
TYPE = "nova-assertion+jwt"
#: The gateway refuses a longer lifetime.
MAX_LIFETIME_SECONDS = 60

Kind = Literal["user", "service"]


class AssertionRefused(ValueError):
    """The identity cannot be asserted; nothing was signed."""


@dataclass(frozen=True)
class AssertionKey:
    """The deployment's signing key and the ``kid`` the gateway knows it by."""

    kid: str
    private_key: Ed25519PrivateKey

    def __repr__(self) -> str:  # never the key material
        return f"AssertionKey(kid={self.kid!r})"


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _json(value: dict) -> bytes:
    return json.dumps(value, separators=(",", ":"), sort_keys=True).encode("utf-8")


def sign_jws(key: AssertionKey, header: dict, claims: dict) -> str:
    """Sign ``claims`` under ``header`` as a compact JWS, with no claim checks.

    For ``sign_assertion`` and for building refusal test vectors only.
    """
    signing_input = f"{_b64url(_json(header))}.{_b64url(_json(claims))}"
    signature = key.private_key.sign(signing_input.encode("ascii"))
    return f"{signing_input}.{_b64url(signature)}"


def sign_assertion(
    key: AssertionKey,
    *,
    principal: str,
    role: str,
    security_context_version: int,
    session: str,
    kind: Kind = "user",
    purpose: str | None = None,
    lifetime_seconds: int = MAX_LIFETIME_SECONDS,
    now: int | None = None,
    jti: str | None = None,
) -> str:
    """A compact JWS asserting one principal with exactly one active role.

    Fails closed (``AssertionRefused``) on anything the gateway would refuse,
    so a bad identity is never put on the wire: an empty principal, role or
    session, a security context version below 1, a service principal without
    a known purpose, a user with one, or a lifetime over 60 seconds.
    """
    if not key.kid:
        raise AssertionRefused("the signing key has no kid")
    if not principal or not role or not session:
        raise AssertionRefused("an assertion names a principal, exactly one role and a session")
    if type(security_context_version) is not int or security_context_version < 1:
        raise AssertionRefused("the security context version must be a positive integer")
    if kind == "service":
        if purpose not in SERVICE_PURPOSES:
            raise AssertionRefused("a service assertion names a configured purpose")
    elif kind == "user":
        if purpose is not None:
            raise AssertionRefused("only a service assertion names a purpose")
    else:
        raise AssertionRefused("kind is user or service")
    if type(lifetime_seconds) is not int or not 1 <= lifetime_seconds <= MAX_LIFETIME_SECONDS:
        raise AssertionRefused("an assertion lives at most 60 seconds")

    issued = int(time.time()) if now is None else now
    claims: dict[str, object] = {
        "iss": ISSUER,
        "aud": AUDIENCE,
        "sub": principal,
        "kind": kind,
        "role": role,
        "scv": security_context_version,
        "sid": session,
        "iat": issued,
        "exp": issued + lifetime_seconds,
        "jti": jti if jti is not None else _b64url(secrets.token_bytes(16)),
    }
    if purpose is not None:
        claims["purpose"] = purpose
    return sign_jws(key, {"alg": "EdDSA", "typ": TYPE, "kid": key.kid}, claims)


def authorization_header(assertion: str) -> tuple[str, str]:
    """The Flight SQL handshake header that carries an assertion."""
    return ("authorization", f"Nova-Assertion {assertion}")
