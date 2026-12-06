"""Per-person OAuth sign-in for MCP servers (0093).

An administrator chooses how each MCP server is signed in to: no sign-in, one
shared token (encrypted auth headers) or OAuth. With OAuth every person signs
in once, and a tool call carries the token of the person it runs as.

The flow is OAuth 2.1 for a public or confidential client:

* **Discovery.** The server's protected-resource metadata (RFC 9728) names its
  authorization server; without it, the server's own origin is the issuer (MCP
  authorization fallback). The issuer's metadata (RFC 8414, or OpenID
  discovery) gives the endpoints. Its ``issuer`` must equal the one asked for,
  and it must support PKCE with S256.
* **Client.** With a registration endpoint the client registers itself
  (RFC 7591), as a public client. Otherwise the administrator enters the
  client ID and, for a confidential client, its secret, stored encrypted.
* **Sign-in.** A random ``state``, a PKCE verifier (S256 challenge) and a
  ``nonce`` are kept server-side for ten minutes, bound to the person, and
  used once. The callback must come back to the same person with the same
  state; a returned ``iss`` (RFC 9207) must match; an ID token, when one comes
  back, must carry the nonce.
* **Tokens.** Each person's access and refresh tokens are encrypted in PG and
  refreshed shortly before they expire. Signing out or removing the person
  deletes them.

No token, code, verifier or secret is ever logged, put in an error or returned
by the API. Errors carry fixed text and, at most, the server's OAuth error code.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import re
import secrets
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlencode, urlsplit, urlunsplit

import httpx

from app.common.crypto import EncryptionError, decrypt, encrypt
from app.common.ssrf_guard import BlockedEndpointError, guarded_async_client
from app.core.config import settings

logger = logging.getLogger(__name__)

_TIMEOUT = httpx.Timeout(15.0)
_MAX_BODY = 256_000
#: Refresh a token this long before it expires.
_REFRESH_MARGIN = timedelta(seconds=60)
#: The path the frontend serves the sign-in callback on.
CALLBACK_PATH = "/agents/tools/oauth/callback"
_ERROR_CODE = re.compile(r"[a-z_]{1,64}")
_SCOPE = re.compile(r"[\x21\x23-\x5B\x5D-\x7E]{1,128}")


class OAuthError(RuntimeError):
    """A sign-in step failed. The message is safe to show and to log."""


class SignInRequired(OAuthError):
    """The person has not signed in to this server, or must sign in again."""

    def __init__(self, server: dict[str, Any]) -> None:
        name = str(server.get("name") or "this server")[:80]
        super().__init__(f"Sign in to {name} to use its tools.")


# ── Small helpers ─────────────────────────────────────────────────────────


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def pkce_pair() -> tuple[str, str]:
    """A PKCE verifier (RFC 7636: 43-128 unreserved characters) and its S256 challenge."""
    verifier = secrets.token_urlsafe(64)
    return verifier, _b64url(hashlib.sha256(verifier.encode()).digest())


def _client() -> httpx.AsyncClient:
    return guarded_async_client(
        timeout=_TIMEOUT,
        allow_private_network=True,
        loopback_host=settings.AI_PROVIDER_LOOPBACK_HOST,
    )


def _https_or_local(url: str) -> bool:
    parts = urlsplit(url)
    if parts.scheme == "https":
        return bool(parts.netloc)
    # Plain http only for a server on this machine (a local mock or tool).
    return parts.scheme == "http" and (parts.hostname or "") in {"localhost", "127.0.0.1", "::1"}


def _endpoint(value: Any, name: str) -> str:
    url = str(value or "").strip()
    if not url or len(url) > 1024 or not _https_or_local(url) or "#" in url:
        raise OAuthError(f"The authorization server's {name} is not a usable https address.")
    return url


def _server_error(response: httpx.Response, step: str) -> OAuthError:
    """A failure from the authorization server: its error code only, never its text."""
    code = ""
    try:
        body = response.json()
        candidate = str(body.get("error") or "") if isinstance(body, dict) else ""
        code = candidate if _ERROR_CODE.fullmatch(candidate) else ""
    except ValueError:
        pass
    detail = f" ({code})" if code else f" (HTTP {response.status_code})"
    return OAuthError(f"The authorization server refused the {step}{detail}.")


async def _get_json(client: httpx.AsyncClient, url: str) -> dict[str, Any] | None:
    try:
        response = await client.get(url, headers={"Accept": "application/json"},
                                     follow_redirects=False)
    except BlockedEndpointError as exc:
        raise OAuthError("The authorization server's address is not allowed.") from exc
    except httpx.HTTPError:
        return None
    if response.status_code != 200 or len(response.content) > _MAX_BODY:
        return None
    try:
        body = response.json()
    except ValueError:
        return None
    return body if isinstance(body, dict) else None


def _well_known(base: str, suffix: str) -> list[str]:
    """RFC 8414 §3.1 / RFC 9728 §3.1 locations: inserted before the path, then appended."""
    parts = urlsplit(base)
    path = parts.path.rstrip("/")
    inserted = urlunsplit((parts.scheme, parts.netloc, f"/.well-known/{suffix}{path}", "", ""))
    root = urlunsplit((parts.scheme, parts.netloc, f"/.well-known/{suffix}", "", ""))
    appended = urlunsplit((parts.scheme, parts.netloc, f"{path}/.well-known/{suffix}", "", ""))
    return list(dict.fromkeys([inserted, root, appended]))


# ── Discovery and client registration (administrator) ─────────────────────


async def discover(endpoint: str) -> dict[str, Any]:
    """The authorization server metadata for an MCP server endpoint."""
    if not _https_or_local(endpoint):
        raise OAuthError("OAuth needs the server at an https address.")
    origin = urlunsplit((*urlsplit(endpoint)[:2], "", "", ""))
    async with _client() as client:
        issuer = origin
        for url in _well_known(endpoint, "oauth-protected-resource"):
            resource = await _get_json(client, url)
            servers = (resource or {}).get("authorization_servers")
            if isinstance(servers, list) and servers and isinstance(servers[0], str):
                issuer = servers[0].rstrip("/")
                break
        if not _https_or_local(issuer):
            raise OAuthError("The server names an authorization server without https.")
        metadata = None
        for suffix in ("oauth-authorization-server", "openid-configuration"):
            for url in _well_known(issuer, suffix):
                metadata = await _get_json(client, url)
                if metadata:
                    break
            if metadata:
                break
    if not metadata:
        raise OAuthError(
            "The server does not publish OAuth metadata. Enter its authorization and "
            "token addresses with a client ID instead.")
    if str(metadata.get("issuer") or "").rstrip("/") != issuer:
        raise OAuthError("The authorization server's metadata names a different issuer.")
    methods = metadata.get("code_challenge_methods_supported")
    if not isinstance(methods, list) or "S256" not in methods:
        raise OAuthError("The authorization server does not support PKCE with S256.")
    found: dict[str, Any] = {
        "issuer": issuer,
        "authorization_endpoint": _endpoint(metadata.get("authorization_endpoint"),
                                            "authorization address"),
        "token_endpoint": _endpoint(metadata.get("token_endpoint"), "token address"),
    }
    if metadata.get("registration_endpoint"):
        found["registration_endpoint"] = _endpoint(metadata["registration_endpoint"],
                                                   "registration address")
    scopes = metadata.get("scopes_supported")
    if isinstance(scopes, list):
        found["scopes_supported"] = [s for s in scopes if isinstance(s, str)
                                     and _SCOPE.fullmatch(s)][:32]
    return found


async def register_client(registration_endpoint: str, redirect_uri: str) -> dict[str, Any]:
    """Register LakeSpace as a public client (RFC 7591)."""
    payload = {
        "client_name": "LakeSpace",
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
    }
    try:
        async with _client() as client:
            response = await client.post(registration_endpoint, json=payload,
                                         follow_redirects=False)
    except BlockedEndpointError as exc:
        raise OAuthError("The registration address is not allowed.") from exc
    except httpx.HTTPError as exc:
        raise OAuthError("Could not reach the authorization server to register.") from exc
    if response.status_code not in (200, 201):
        raise _server_error(response, "registration")
    try:
        body = response.json()
    except ValueError as exc:
        raise OAuthError("The registration answer is not JSON.") from exc
    client_id = str(body.get("client_id") or "") if isinstance(body, dict) else ""
    if not client_id or len(client_id) > 256:
        raise OAuthError("The authorization server registered no client ID.")
    return {"client_id": client_id, "client_secret": body.get("client_secret") or None}


def _scopes(value: list[str] | None) -> list[str]:
    scopes = [s.strip() for s in (value or []) if s and s.strip()]
    if any(not _SCOPE.fullmatch(s) for s in scopes) or len(scopes) > 32:
        raise OAuthError("Scopes are single words of printable characters, at most 32.")
    return list(dict.fromkeys(scopes))


async def configure(
    server: dict[str, Any], *, redirect_uri: str, client_id: str | None = None,
    client_secret: str | None = None, scopes: list[str] | None = None,
    authorization_endpoint: str | None = None, token_endpoint: str | None = None,
) -> dict[str, Any]:
    """The server columns for OAuth: discovered, registered or entered by hand.

    Returns ``auth_mode``, ``oauth_config`` (no secret) and the encrypted
    ``oauth_client_secret``.
    """
    endpoint = str(server.get("endpoint") or "")
    manual = bool(authorization_endpoint and token_endpoint)
    if manual:
        config: dict[str, Any] = {
            "issuer": urlunsplit((*urlsplit(str(authorization_endpoint))[:2], "", "", "")),
            "authorization_endpoint": _endpoint(authorization_endpoint, "authorization address"),
            "token_endpoint": _endpoint(token_endpoint, "token address"),
        }
    else:
        config = await discover(endpoint)
    secret = (client_secret or "").strip() or None
    if client_id and client_id.strip():
        config["client_id"] = client_id.strip()[:256]
        config["registration"] = "manual"
    elif config.get("registration_endpoint"):
        registered = await register_client(config["registration_endpoint"], redirect_uri)
        config["client_id"] = registered["client_id"]
        config["registration"] = "dynamic"
        secret = registered["client_secret"]
    else:
        raise OAuthError(
            "The authorization server does not let LakeSpace register itself. Enter the "
            "client ID the server's administrator gave you.")
    config.pop("registration_endpoint", None)
    config["scopes"] = _scopes(scopes)
    config["resource"] = endpoint
    config["redirect_uri"] = redirect_uri
    config["token_auth"] = "client_secret_post" if secret else "none"
    try:
        ciphertext = encrypt(secret) if secret else None
    except EncryptionError as exc:
        raise OAuthError("The client secret cannot be stored securely right now.") from exc
    return {"auth_mode": "oauth", "oauth_config": config, "oauth_client_secret": ciphertext}


def public_config(server: dict[str, Any]) -> dict[str, Any] | None:
    """What an administrator sees of the OAuth setup: no secret, ever."""
    if server.get("auth_mode") != "oauth":
        return None
    config = server.get("oauth_config") or {}
    return {
        "issuer": config.get("issuer"),
        "client_id": config.get("client_id"),
        "registration": config.get("registration"),
        "scopes": list(config.get("scopes") or []),
        "confidential": bool(server.get("oauth_client_secret_ciphertext")),
    }


# ── Sign-in (each person) ─────────────────────────────────────────────────


def _config(server: dict[str, Any]) -> dict[str, Any]:
    config = server.get("oauth_config") or {}
    if server.get("auth_mode") != "oauth" or not config.get("client_id"):
        raise OAuthError("This server does not use OAuth sign-in.")
    return config


async def start(server: dict[str, Any], repository: Any) -> str:
    """Begin a sign-in for the current person; returns the authorization URL."""
    config = _config(server)
    state = secrets.token_urlsafe(32)
    nonce = secrets.token_urlsafe(24)
    verifier, challenge = pkce_pair()
    try:
        sealed = encrypt(verifier)
    except EncryptionError as exc:
        raise OAuthError("Sign-in cannot start securely right now.") from exc
    redirect_uri = str(config["redirect_uri"])
    await repository.mcp_oauth_begin(
        state=state, server_id=str(server["server_id"]), code_verifier=str(sealed),
        nonce=nonce, redirect_uri=redirect_uri)
    query = {
        "response_type": "code",
        "client_id": config["client_id"],
        "redirect_uri": redirect_uri,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "state": state,
        "nonce": nonce,
        "resource": config.get("resource") or server.get("endpoint"),
    }
    if config.get("scopes"):
        query["scope"] = " ".join(config["scopes"])
    base = str(config["authorization_endpoint"])
    return base + ("&" if "?" in base else "?") + urlencode(query)


def _token_form(config: dict[str, Any], server: dict[str, Any], **form: str) -> dict[str, str]:
    form = {**form, "client_id": str(config["client_id"])}
    if config.get("resource") or server.get("endpoint"):
        form["resource"] = str(config.get("resource") or server.get("endpoint"))
    sealed = server.get("oauth_client_secret_ciphertext")
    if sealed:
        try:
            form["client_secret"] = str(decrypt(str(sealed)) or "")
        except EncryptionError:
            raise OAuthError("The client secret cannot be read; enter it again.") from None
    return form


async def _token_request(
    config: dict[str, Any], server: dict[str, Any], step: str, **form: str
) -> dict[str, Any]:
    try:
        async with _client() as client:
            response = await client.post(
                str(config["token_endpoint"]), data=_token_form(config, server, **form),
                headers={"Accept": "application/json"}, follow_redirects=False)
    except BlockedEndpointError as exc:
        raise OAuthError("The token address is not allowed.") from exc
    except httpx.HTTPError as exc:
        raise OAuthError(f"Could not reach the authorization server for the {step}.") from exc
    if response.status_code != 200:
        raise _server_error(response, step)
    try:
        body = response.json()
    except ValueError as exc:
        raise OAuthError(f"The {step} answer is not JSON.") from exc
    if not isinstance(body, dict) or not isinstance(body.get("access_token"), str):
        raise OAuthError(f"The {step} answer has no access token.")
    if str(body.get("token_type") or "bearer").lower() != "bearer":
        raise OAuthError("The authorization server issued a token type LakeSpace cannot use.")
    return body


def _id_token_nonce(id_token: str) -> str | None:
    """The nonce claim of an ID token.

    The ID token is not used to identify anyone (the session already has), so
    only its nonce is read, to tie the answer to this sign-in.
    """
    try:
        payload = id_token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    except (IndexError, ValueError):
        return None
    nonce = claims.get("nonce") if isinstance(claims, dict) else None
    return nonce if isinstance(nonce, str) else None


def _expiry(body: dict[str, Any]) -> datetime | None:
    seconds = body.get("expires_in")
    if isinstance(seconds, (int, float)) and not isinstance(seconds, bool) and seconds > 0:
        return datetime.now(UTC) + timedelta(seconds=min(float(seconds), 10 * 365 * 86400))
    return None


def _seal(value: str | None) -> str | None:
    if not value:
        return None
    try:
        return encrypt(value)
    except EncryptionError as exc:
        raise OAuthError("The sign-in cannot be stored securely right now.") from exc


async def complete(
    state: str, code: str, repository: Any, *, servers: Any, issuer: str | None = None,
) -> dict[str, Any]:
    """Finish the current person's sign-in. Returns the server it was for."""
    if not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", state or "") or not code or len(code) > 2048:
        raise OAuthError("This sign-in link is not valid. Start the sign-in again.")
    pending = await repository.mcp_oauth_take(state)
    if pending is None:
        raise OAuthError("This sign-in has expired or was already used. Start it again.")
    server = await servers(pending["server_id"])
    if server is None:
        raise OAuthError("The server for this sign-in no longer exists.")
    config = _config(server)
    if issuer is not None and issuer.rstrip("/") != str(config.get("issuer") or "").rstrip("/"):
        raise OAuthError("The sign-in came back from a different authorization server.")
    try:
        verifier = str(decrypt(str(pending["code_verifier"])) or "")
    except EncryptionError:
        raise OAuthError("This sign-in cannot be read. Start it again.") from None
    body = await _token_request(
        config, server, "sign-in", grant_type="authorization_code", code=code,
        redirect_uri=str(pending["redirect_uri"]), code_verifier=verifier)
    id_token = body.get("id_token")
    if isinstance(id_token, str) and _id_token_nonce(id_token) != pending["nonce"]:
        raise OAuthError("The sign-in answer does not belong to this sign-in.")
    scope = body.get("scope")
    await repository.mcp_oauth_save(
        str(server["server_id"]),
        access_token=_seal(body["access_token"]),
        refresh_token=_seal(body.get("refresh_token") if isinstance(
            body.get("refresh_token"), str) else None),
        expires_at=_expiry(body),
        scope=scope[:1024] if isinstance(scope, str) else None,
    )
    return server


async def authorization(server: dict[str, Any], repository: Any) -> dict[str, str]:
    """The Authorization header for the current person, refreshed when due."""
    config = _config(server)
    server_id = str(server["server_id"])
    stored = await repository.mcp_oauth_token(server_id)
    if stored is None:
        raise SignInRequired(server)
    expires = stored.get("expires_at")
    due = expires is not None and expires - _REFRESH_MARGIN <= datetime.now(UTC)
    if due:
        if not stored.get("refresh_token"):
            raise SignInRequired(server)
        try:
            refresh = str(decrypt(str(stored["refresh_token"])) or "")
            body = await _token_request(config, server, "token refresh",
                                        grant_type="refresh_token", refresh_token=refresh)
        except OAuthError:
            # Another run may have refreshed (and rotated) it first.
            again = await repository.mcp_oauth_token(server_id)
            if again and again.get("expires_at") and (
                    again["expires_at"] - _REFRESH_MARGIN > datetime.now(UTC)):
                stored = again
            else:
                logger.info("MCP sign-in refresh failed; the person must sign in again")
                raise SignInRequired(server) from None
        else:
            sealed = _seal(body["access_token"])
            await repository.mcp_oauth_refreshed(
                server_id, access_token=sealed,
                refresh_token=_seal(body.get("refresh_token") if isinstance(
                    body.get("refresh_token"), str) else None),
                expires_at=_expiry(body))
            stored = {**stored, "access_token": sealed}
    try:
        token = str(decrypt(str(stored["access_token"])) or "")
    except EncryptionError:
        raise SignInRequired(server) from None
    if not token:
        raise SignInRequired(server)
    return {"Authorization": f"Bearer {token}"}


def check_redirect_uri(redirect_uri: str, origin: str | None) -> str:
    """The callback address: this app's own callback page, on the caller's origin."""
    parts = urlsplit(redirect_uri or "")
    if (
        parts.scheme not in ("http", "https") or not parts.netloc or parts.query
        or parts.fragment or parts.path != CALLBACK_PATH or "@" in parts.netloc
        or not origin or f"{parts.scheme}://{parts.netloc}" != origin.rstrip("/")
    ):
        raise OAuthError("The sign-in must return to this LakeSpace page.")
    return redirect_uri
