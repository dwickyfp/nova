"""Signing in to the MySQL proxy on the gateway engine (ADR-003 D3).

On StarRocks the proxy relays the engine's own challenge and never sees a
password (``app/proxy/auth.py``). On the gateway engine passwords live in the user store as
Argon2id hashes, so the proxy verifies them itself, through the same
``LakeSpaceSignIn`` the HTTP sign-in uses: lockout, audit and timing stay the same
whichever door a user comes through.

The exchange is ``caching_sha2_password`` with full authentication every time.
Its fast path compares a SHA-256 scramble against a cache of unsalted password
digests, which an Argon2id store cannot answer without keeping a second,
weaker copy of every password, so the proxy always asks for the password
itself. A client sends it in clear, which is why TLS is mandatory: a client
that does not upgrade is refused before it sends a credential, and neither the
RSA public-key exchange nor ``mysql_clear_password`` is offered.

The password is held only for the one verification and never logged.
"""

from __future__ import annotations

import contextlib
import logging
import ssl
from typing import TYPE_CHECKING

from app.core.config import settings
from app.core.exceptions import StarRocksError
from app.core.metadata_db import MetadataOutcomeUnknown, MetadataUnavailable
from app.core.metadata_runtime import metadata_db
from app.modules.access_control.role_activation import RoleActivationError
from app.modules.access_control.security_context import SecurityContext, SecurityContextError
from app.modules.auth.user_store import LakeSpaceSignIn, RoleNotAssigned, SignInRefused, StoredUser
from app.proxy.protocol import CLIENT_SSL, SERVER_CAPABILITIES
from app.sql_frontend.engine import current_engine
from app.sql_frontend.engine.lakespace import EngineIdentityRefused

if TYPE_CHECKING:
    from app.modules.access_control.data_tokens import TokenBinding
    from app.sql_frontend.engine.port import EngineSession

logger = logging.getLogger(__name__)

CACHING_SHA2_PASSWORD = b"caching_sha2_password"
#: ``AuthMoreData`` asking the client for its password (``perform_full_authentication``).
PERFORM_FULL_AUTHENTICATION = b"\x01\x04"
#: The capabilities of this login: the relay's, plus the TLS upgrade.
TLS_CAPABILITIES = SERVER_CAPABILITIES | CLIENT_SSL
#: An ``SSLRequest`` is the first 32 bytes of a handshake response.
SSL_REQUEST_LENGTH = 32
MAX_PASSWORD_BYTES = 1024

ER_ACCESS_DENIED_ERROR = 1045
ER_MUST_CHANGE_PASSWORD_LOGIN = 1862
ER_SECURE_TRANSPORT_REQUIRED = 3159

TLS_REQUIRED = "Connections require TLS; connect with SSL enabled"
UNAVAILABLE = "Authentication service unavailable"


class ProxyTLSError(RuntimeError):
    """The proxy's TLS certificate or key is missing or unusable."""


class LoginRefused(Exception):
    """A refused login: the MySQL error number and a client-safe message."""

    def __init__(self, code: int, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def tls_context(cert_file: str | None = None, key_file: str | None = None) -> ssl.SSLContext:
    """The server TLS context from the configured certificate and key files.

    Raises ``ProxyTLSError`` naming the settings, never a path or key material.
    """
    cert = settings.PROXY_TLS_CERT_FILE if cert_file is None else cert_file
    key = settings.PROXY_TLS_KEY_FILE if key_file is None else key_file
    if not cert.strip() or not key.strip():
        raise ProxyTLSError(
            "PROXY_TLS_CERT_FILE and PROXY_TLS_KEY_FILE are required on the gateway engine"
        )
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    try:
        context.load_cert_chain(certfile=cert, keyfile=key)
    except (OSError, ssl.SSLError):
        raise ProxyTLSError(
            "The certificate or key in PROXY_TLS_CERT_FILE/PROXY_TLS_KEY_FILE cannot be loaded"
        ) from None
    return context


def is_ssl_request(payload: bytes) -> bool:
    """Whether a client's first packet asks to upgrade to TLS."""
    if len(payload) != SSL_REQUEST_LENGTH:
        return False
    return bool(int.from_bytes(payload[:4], "little") & CLIENT_SSL)


def password_from_full_authentication(payload: bytes) -> str:
    """The password a client sent in answer to ``perform_full_authentication``.

    Over TLS a client sends it NUL-terminated. Anything else, such as the
    request for the server's RSA public key that a client sends on a plaintext
    connection, is refused.
    """
    if not payload.endswith(b"\x00") or len(payload) > MAX_PASSWORD_BYTES + 1:
        raise LoginRefused(ER_ACCESS_DENIED_ERROR, "Access denied: unsupported password exchange")
    raw = payload[:-1]
    if b"\x00" in raw:
        raise LoginRefused(ER_ACCESS_DENIED_ERROR, "Access denied: unsupported password exchange")
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        raise LoginRefused(
            ER_ACCESS_DENIED_ERROR, "Access denied: unsupported password exchange"
        ) from None


async def sign_in(username: str, password: str) -> StoredUser:
    """The user store's verdict on a password, as a client-safe refusal on failure."""
    try:
        user = await LakeSpaceSignIn(metadata_db()).authenticate(username, password)
    except SignInRefused:
        raise LoginRefused(ER_ACCESS_DENIED_ERROR, f"Access denied for user '{username}'") from None
    except (MetadataUnavailable, MetadataOutcomeUnknown):
        logger.warning("Proxy sign-in check failed: user store unavailable")
        raise LoginRefused(ER_ACCESS_DENIED_ERROR, UNAVAILABLE) from None
    if user.must_change_password:
        raise LoginRefused(
            ER_MUST_CHANGE_PASSWORD_LOGIN,
            "Your password must be changed in the web app before you can connect",
        )
    return user


async def open_engine_session(
    sessions: contextlib.AsyncExitStack,
    user: StoredUser,
    *,
    requested_role: str | None,
    session_id: str,
) -> tuple[EngineSession, SecurityContext]:
    """Open the signed-in user's gateway session, owned by ``sessions``.

    The role is the one the client requested at connect time, or the user's
    default role. The gateway checks the assertion and the role grant itself.
    """
    try:
        identity = user.identity(session_id=session_id, role=requested_role)
    except RoleNotAssigned:
        raise LoginRefused(
            ER_ACCESS_DENIED_ERROR, f"Requested role is not assigned to '{user.name}'"
        ) from None
    try:
        session = await sessions.enter_async_context(
            current_engine().connect_as_caller(user.name, "", identity=identity)
        )
        await session.activate_role(identity.active_role)
    except (EngineIdentityRefused, RoleActivationError):
        raise LoginRefused(
            ER_ACCESS_DENIED_ERROR, "The data engine did not accept this role for this user"
        ) from None
    except StarRocksError:
        logger.warning("Proxy sign-in failed: engine unavailable")
        raise LoginRefused(ER_ACCESS_DENIED_ERROR, UNAVAILABLE) from None
    # The client's open transaction lives in this session: never renew it under
    # the client, as a web request's session may be.
    session.pin_to_client()
    return session, identity


async def open_token_session(
    sessions: contextlib.AsyncExitStack, binding: TokenBinding
) -> EngineSession:
    """Open the gateway session a sandbox's data token stands for.

    The identity is the token's own: its principal, the active role and the
    security context version of the web session it was minted for. The
    gateway checks the assertion and the role grant as for any other login.
    """
    try:
        identity = SecurityContext(
            principal=binding.username,
            active_role=binding.active_role,
            session_id=binding.session_id,
            security_context_version=binding.security_context_version,
        )
    except SecurityContextError:
        raise LoginRefused(
            ER_ACCESS_DENIED_ERROR, f"Access denied for user '{binding.username}'"
        ) from None
    try:
        session = await sessions.enter_async_context(
            current_engine().connect_as_caller(binding.username, "", identity=identity)
        )
        await session.activate_role(identity.active_role)
    except (EngineIdentityRefused, RoleActivationError):
        raise LoginRefused(
            ER_ACCESS_DENIED_ERROR, "The data engine did not accept this role for this user"
        ) from None
    except StarRocksError:
        logger.warning("Proxy token login failed: engine unavailable")
        raise LoginRefused(ER_ACCESS_DENIED_ERROR, UNAVAILABLE) from None
    session.pin_to_client()
    return session


__all__ = [
    "CACHING_SHA2_PASSWORD",
    "TLS_CAPABILITIES",
    "PERFORM_FULL_AUTHENTICATION",
    "LoginRefused",
    "ProxyTLSError",
    "is_ssl_request",
    "open_engine_session",
    "open_token_session",
    "password_from_full_authentication",
    "sign_in",
    "tls_context",
]
