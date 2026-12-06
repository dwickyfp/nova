"""Session-bound data tokens: short-lived MySQL proxy passwords for a LakeSpace session.

A data token lets a trusted sandbox client (a notebook runtime or a Python
task run) open MySQL
proxy connections *as a signed-in user* without ever holding that user's
password. It is not a second identity: every check resolves the LakeSpace session
again and compares the principal, the active role and the security-context
version captured when the token was issued, so a role switch, a logout or an
expired session invalidates it without any extra revocation step.

Tokens are scoped by **purpose**. Each purpose has its own Redis namespace,
its own cap and its own peer networks (checked by the proxy):

* ``notebook`` — one notebook runtime's token. It is bound to the runtime as
  well: it stops working when the runtime stops, and the proxy runs every
  statement on its connections read-only.
* ``task`` — one ``LANGUAGE PYTHON`` task run's token, bound to that run's
  sandbox exactly like a notebook runtime's. The proxy treats its connections
  as notebook connections.

Redis layout per purpose (all keys expire on their own):

* ``<prefix>token:<token id>`` → hash of the binding plus the Fernet-encrypted
  token. The token is encrypted, not hashed, because the proxy verifies a
  ``mysql_native_password`` response, which needs the token value itself.
* ``<prefix>tokens:<principal>`` → sorted set of token ids by expiry, bounded.
* ``<prefix>bind:<subject>`` → the subject's current token id (the runtime),
  so many connections reuse one token.
"""

from __future__ import annotations

import hmac
import ipaddress
import logging
import secrets
import time
import uuid
from collections.abc import AsyncIterator
from dataclasses import dataclass
from functools import lru_cache
from typing import Any

from cryptography.fernet import InvalidToken

from app.core import legacy_redis_keys
from app.core.config import settings
from app.core.redis import session_store
from app.core.security import decrypt_password, encrypt_password, session_password

logger = logging.getLogger(__name__)

#: A delegated (background) session: owner + role, no password. See
#: :mod:`app.modules.task_orchestration.delegation`. The key prefix is kept so
#: sessions recorded before an upgrade still resolve.
DELEGATED_PREFIX = "lakespace:bi:delegated:"
DELEGATED = "delegated:"


class DataTokenError(Exception):
    """A data token or handle no longer maps to a usable LakeSpace session."""


@dataclass(frozen=True)
class TokenPurpose:
    name: str
    #: Redis key prefix of this purpose, e.g. ``lakespace:bi:``.
    prefix: str
    #: When set, the token holds only while ``<subject_key_prefix><subject>``
    #: exists (the notebook runtime's live state).
    subject_key_prefix: str | None = None

    @property
    def token_prefix(self) -> str:
        return f"{self.prefix}token:"

    @property
    def index_prefix(self) -> str:
        return f"{self.prefix}tokens:"

    @property
    def bind_prefix(self) -> str:
        return f"{self.prefix}bind:"


NOTEBOOK = TokenPurpose(
    name="notebook", prefix="lakespace:nb:", subject_key_prefix="lakespace:nb:rt:"
)
TASK = TokenPurpose(name="task", prefix="lakespace:task:", subject_key_prefix="lakespace:task:rt:")
PURPOSES = {NOTEBOOK.name: NOTEBOOK, TASK.name: TASK}
#: Purposes whose connections come from a sandbox runtime (DuckDB's scanner).
SANDBOX_PURPOSES = frozenset({NOTEBOOK.name, TASK.name})


@dataclass(frozen=True)
class TokenSession:
    """The LakeSpace session a credential resolves to, as of this check."""

    session_id: str
    username: str
    active_role: str
    security_context_version: int
    encrypted_password: str
    #: A background run's session: the owner under the run's role, with no
    #: password. StarRocks reaches it through the worker account's
    #: impersonation; the gateway engine through a signed run grant.
    delegated: bool = False
    #: The run a delegated session belongs to (its sandbox runtime), if named.
    run: str = ""


@dataclass(frozen=True)
class DataToken:
    """A data token as handed to the client that will connect with it."""

    username: str
    token: str
    expires_in: int


@dataclass(frozen=True)
class TokenBinding:
    """What a verified data token is bound to, for the proxy."""

    token_id: str
    session_id: str
    username: str
    active_role: str
    security_context_version: int
    purpose: str = NOTEBOOK.name
    #: The sandbox runtime the token belongs to.
    subject: str = ""

    @property
    def notebook(self) -> bool:
        """A sandbox runtime's connection: a notebook, or a Python task run."""
        return self.purpose in SANDBOX_PURPOSES


def _redis():
    redis = session_store._redis
    if redis is None:
        raise DataTokenError("Session store is not initialized")
    return redis


def _text(value: object) -> str:
    return value.decode() if isinstance(value, bytes) else str(value or "")


async def resolve_session(session_id: str) -> TokenSession:
    """Return the session's current security state, or raise.

    A session without an explicit active role, or whose stored password no
    longer decrypts (key rotation), is not usable.
    """
    if session_id.startswith(DELEGATED):
        return await _delegated_session(session_id)
    session = await session_store.get(session_id)
    if not session:
        raise DataTokenError("LakeSpace session has ended")
    username = session.get("username") or ""
    active_role = session.get("active_role") or ""
    if not username or not active_role:
        raise DataTokenError("LakeSpace session has no active role")
    encrypted_password = session.get("encrypted_password") or ""
    try:
        session_password(encrypted_password)
    except (InvalidToken, TypeError, ValueError) as exc:
        raise DataTokenError("LakeSpace session is no longer readable") from exc
    return TokenSession(
        session_id=session_id,
        username=username,
        active_role=active_role,
        security_context_version=int(session.get("security_context_version") or 1),
        encrypted_password=encrypted_password,
    )


def _grants_required() -> bool:
    """On the gateway engine a delegated session holds only with a run grant."""
    from app.sql_frontend.engine import current_engine

    return current_engine().signs_in_by_identity


def _grant_key():
    from app.common.secret_keys import MissingSecretError
    from app.sql_frontend.engine.assertion import configured_assertion_key

    try:
        return configured_assertion_key()
    except MissingSecretError:
        raise DataTokenError("Background runs cannot be authorized on this deployment") from None


async def _delegated_session(session_id: str) -> TokenSession:
    from app.modules.access_control.run_delegation import GrantRefused, verify_grant

    key = DELEGATED_PREFIX + session_id[len(DELEGATED) :]
    stored = await _redis().hgetall(key)
    if not stored:
        await legacy_redis_keys.adopt(_redis(), key)
        stored = await _redis().hgetall(key)
    fields = {_text(k): _text(v) for k, v in stored.items()}
    if not fields.get("username") or not fields.get("active_role"):
        raise DataTokenError("The delegated session has ended")
    if _grants_required():
        try:
            verify_grant(
                _grant_key(),
                fields.get("grant", ""),
                owner=fields["username"],
                role=fields["active_role"],
                session=session_id,
                run=fields.get("run", ""),
            )
        except GrantRefused as exc:
            raise DataTokenError(str(exc)) from None
    return TokenSession(
        session_id=session_id,
        username=fields["username"],
        active_role=fields["active_role"],
        security_context_version=int(fields.get("version") or 1),
        encrypted_password="",
        delegated=True,
        run=fields.get("run", ""),
    )


async def create_delegated_session(
    username: str, active_role: str, ttl: int, *, run: str = ""
) -> str:
    """Record a background run's session as ``username`` under ``active_role``.

    Returns its session id (``delegated:<id>``). The proxy opens such a session
    without a password: on StarRocks through the worker account's
    impersonation, on the gateway engine through a run grant signed here for
    ``run`` (the run's sandbox runtime), which expires after ``ttl``. The
    caller has already established that the run may act as this principal.
    """
    from app.modules.access_control.run_delegation import GrantRefused, sign_grant

    delegated_id = uuid.uuid4().hex
    key = DELEGATED_PREFIX + delegated_id
    mapping = {"username": username, "active_role": active_role, "version": "1"}
    if run:
        mapping["run"] = run
    if _grants_required():
        try:
            mapping["grant"] = sign_grant(
                _grant_key(), owner=username, role=active_role,
                session=DELEGATED + delegated_id, run=run, lifetime=ttl,
            )
        except GrantRefused as exc:
            raise DataTokenError(str(exc)) from None
    await _redis().hset(key, mapping=mapping)
    await _redis().expire(key, ttl)
    return DELEGATED + delegated_id


async def end_delegated_session(session_id: str) -> None:
    """Forget a delegated session; tokens minted for it stop verifying."""
    if session_id.startswith(DELEGATED):
        await _redis().delete(
            *legacy_redis_keys.with_legacy(DELEGATED_PREFIX + session_id[len(DELEGATED) :])
        )


async def mint(
    session: TokenSession,
    *,
    purpose: TokenPurpose,
    ttl: int,
    max_per_principal: int,
    subject: str = "",
) -> DataToken:
    """Return a token for ``session`` (and ``subject``), reusing a fresh one.

    A token is reused only while it is bound to the same role and context
    version and has more than half its lifetime left, so a connection opened
    with it cannot outlive the binding by more than one TTL.
    """
    redis = _redis()
    now = time.time()
    bind_key = purpose.bind_prefix + (subject or session.session_id)

    current_id = await _bound_token(redis, bind_key)
    if current_id:
        stored = await _token_fields(redis, purpose.token_prefix + current_id)
        fields = {_text(k): _text(v) for k, v in stored.items()}
        remaining = float(fields.get("expires_at") or 0) - now
        if (
            fields
            and fields.get("session_id") == session.session_id
            and fields.get("active_role") == session.active_role
            and int(fields.get("version") or 0) == session.security_context_version
            and remaining > ttl / 2
        ):
            try:
                token = decrypt_password(fields["token"])
            except (InvalidToken, KeyError, TypeError, ValueError):
                token = ""
            if token:
                return DataToken(session.username, token, int(remaining))

    token = secrets.token_urlsafe(32)
    token_id = uuid.uuid4().hex
    expires_at = now + ttl
    index = purpose.index_prefix + session.username
    # Keep the principal's tokens minted before the upgrade in the index.
    await legacy_redis_keys.adopt(redis, index)
    mapping = {
        "session_id": session.session_id,
        "username": session.username,
        "active_role": session.active_role,
        "version": str(session.security_context_version),
        "expires_at": f"{expires_at:.3f}",
        "token": encrypt_password(token),
    }
    if subject:
        mapping["subject"] = subject
    await redis.hset(purpose.token_prefix + token_id, mapping=mapping)
    await redis.expire(purpose.token_prefix + token_id, ttl)
    await redis.set(bind_key, token_id, ex=ttl)
    await redis.zadd(index, {token_id: expires_at})
    await redis.zremrangebyscore(index, "-inf", now)
    excess = await redis.zcard(index) - max_per_principal
    if excess > 0:
        for evicted, _score in await redis.zpopmin(index, excess):
            evicted_key = purpose.token_prefix + _text(evicted)
            await redis.delete(*legacy_redis_keys.with_legacy(evicted_key))
    await redis.expire(index, ttl)
    return DataToken(session.username, token, ttl)


async def _bound_token(redis: Any, bind_key: str) -> str:
    token_id = _text(await redis.get(bind_key))
    if not token_id:
        await legacy_redis_keys.adopt(redis, bind_key)
        token_id = _text(await redis.get(bind_key))
    return token_id


async def _token_fields(redis: Any, key: str) -> dict:
    stored = await redis.hgetall(key)
    if not stored:
        await legacy_redis_keys.adopt(redis, key)
        stored = await redis.hgetall(key)
    return stored


async def revoke_subject(purpose: TokenPurpose, subject: str) -> None:
    """Forget the subject's current token (the runtime stopped)."""
    redis = _redis()
    bind_key = purpose.bind_prefix + subject
    token_id = await _bound_token(redis, bind_key)
    if token_id:
        await redis.delete(*legacy_redis_keys.with_legacy(purpose.token_prefix + token_id))
    await redis.delete(*legacy_redis_keys.with_legacy(bind_key))


async def _live_tokens(
    username: str, purpose: TokenPurpose
) -> AsyncIterator[tuple[TokenBinding, str]]:
    """Each unexpired token of ``username`` for this purpose, with its binding."""
    redis = _redis()
    index = purpose.index_prefix + username
    await legacy_redis_keys.adopt(redis, index)
    now = time.time()
    for raw_id in await redis.zrangebyscore(index, now, "+inf"):
        token_id = _text(raw_id)
        stored = await _token_fields(redis, purpose.token_prefix + token_id)
        if not stored:
            await redis.zrem(index, token_id)
            continue
        fields = {_text(k): _text(v) for k, v in stored.items()}
        if fields.get("username") != username:
            continue
        try:
            token = decrypt_password(fields["token"])
        except (InvalidToken, KeyError, TypeError, ValueError):
            continue
        yield TokenBinding(
            token_id=token_id,
            session_id=fields.get("session_id", ""),
            username=username,
            active_role=fields.get("active_role", ""),
            security_context_version=int(fields.get("version") or 0),
            purpose=purpose.name,
            subject=fields.get("subject", ""),
        ), token


async def match(
    username: str, scramble: bytes, auth_response: bytes, *, purpose: TokenPurpose
) -> TokenBinding | None:
    """Return the binding whose token produced ``auth_response``, if any.

    ``auth_response`` is a ``mysql_native_password`` response to ``scramble``;
    it is recomputed from each live token of ``username`` for this purpose and
    compared in constant time. Only bounded, unexpired tokens are tried. The
    binding is returned as stored; :func:`verify_binding` decides whether it
    still holds.
    """
    # Imported here: ``app.proxy`` imports the proxy server, which imports this
    # module.
    from app.proxy.protocol import scramble_native_password

    if len(auth_response) != 20 or not username:
        return None
    async for binding, token in _live_tokens(username, purpose):
        if hmac.compare_digest(scramble_native_password(token, scramble), auth_response):
            return binding
    return None


async def match_password(
    username: str, password: str, *, purpose: TokenPurpose
) -> TokenBinding | None:
    """Return the binding of the token ``password`` is, if any.

    For a login that receives the password itself (TLS on the gateway engine).
    Compared in constant time against each live token of ``username``; the
    binding is returned as stored, for :func:`verify_binding` to decide.
    """
    if not username or not password:
        return None
    presented = password.encode()
    async for binding, token in _live_tokens(username, purpose):
        if hmac.compare_digest(token.encode(), presented):
            return binding
    return None


async def verify_binding(binding: TokenBinding) -> TokenSession:
    """Return the bound session if the binding still holds, else raise.

    Holds only while the session exists for the same principal, with the same
    active role and the same security-context version as at issue time, and —
    for a purpose bound to a subject — while that subject is still live.
    """
    purpose = PURPOSES.get(binding.purpose)
    if purpose is None:
        raise DataTokenError("Unknown data token purpose")
    if purpose.subject_key_prefix is not None:
        key = purpose.subject_key_prefix + str(binding.subject or "")
        if binding.subject and purpose == TASK:
            await legacy_redis_keys.adopt(_redis(), key)
        if not binding.subject or not await _redis().exists(key):
            raise DataTokenError("The notebook runtime this connection belonged to has stopped")
    session = await resolve_session(binding.session_id)
    if session.delegated and session.run and session.run != binding.subject:
        raise DataTokenError("This token belongs to another run")
    if (
        session.username != binding.username
        or session.active_role != binding.active_role
        or session.security_context_version != binding.security_context_version
    ):
        raise DataTokenError("LakeSpace session changed since this connection was opened")
    return session


@lru_cache(maxsize=8)
def _networks(raw: str) -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    parsed = []
    for entry in raw.split(","):
        entry = entry.strip()
        if not entry:
            continue
        try:
            parsed.append(ipaddress.ip_network(entry, strict=False))
        except ValueError:
            logger.error("Ignoring invalid network entry %r", entry)
    return tuple(parsed)


def peer_in(host: str, networks: str) -> bool:
    """True when ``host`` is inside the comma-separated CIDRs. Fail closed."""
    try:
        address = ipaddress.ip_address(host.strip("[]"))
    except ValueError:
        return False
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    return any(address in network for network in _networks(networks))


def sandbox_peer_allowed(host: str) -> bool:
    """True when ``host`` is inside ``NOTEBOOK_SANDBOX_NETWORKS``. Fail closed."""
    return peer_in(host, settings.NOTEBOOK_SANDBOX_NETWORKS)


__all__ = [
    "DELEGATED",
    "DELEGATED_PREFIX",
    "NOTEBOOK",
    "PURPOSES",
    "SANDBOX_PURPOSES",
    "TASK",
    "DataTokenError",
    "TokenSession",
    "DataToken",
    "TokenBinding",
    "TokenPurpose",
    "match",
    "mint",
    "resolve_session",
    "revoke_subject",
    "verify_binding",
    "peer_in",
    "sandbox_peer_allowed",
    "create_delegated_session",
    "end_delegated_session",
]
