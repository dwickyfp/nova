"""A local OAuth 2.1 authorization server and MCP server, for tests and the harness.

It speaks just enough of RFC 9728, RFC 8414, RFC 7591, RFC 7636 and MCP
Streamable HTTP to prove the per-person sign-in end to end, with no real
credentials. Every token it issues starts with ``MOCKSECRET`` so a test can
search logs, errors and responses for any leak.

Run alone (for the shot harness) with ``python -m tests.support.mock_mcp_oauth``.
"""

from __future__ import annotations

import base64
import hashlib
import json
import secrets
import socket
import threading
import time
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlencode

import uvicorn
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, RedirectResponse, Response
from starlette.routing import Route

TOKEN_MARK = "MOCKSECRET"


@dataclass
class MockState:
    base: str = ""
    dynamic_registration: bool = True
    clients: dict[str, dict[str, Any]] = field(default_factory=dict)
    codes: dict[str, dict[str, Any]] = field(default_factory=dict)
    #: access token -> (person, expiry)
    access: dict[str, tuple[str, float]] = field(default_factory=dict)
    #: refresh token -> (person, client)
    refresh: dict[str, tuple[str, str]] = field(default_factory=dict)
    access_lifetime: int = 3600
    token_requests: list[dict[str, str]] = field(default_factory=list)
    calls: list[dict[str, Any]] = field(default_factory=list)


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _id_token(nonce: str, issuer: str, client_id: str) -> str:
    head = _b64url(json.dumps({"alg": "none"}).encode())
    body = _b64url(json.dumps({"iss": issuer, "aud": client_id, "nonce": nonce}).encode())
    return f"{head}.{body}."


def build_app(state: MockState) -> Starlette:
    async def protected_resource(request: Request) -> Response:
        return JSONResponse({"resource": f"{state.base}/mcp",
                             "authorization_servers": [state.base]})

    async def metadata(request: Request) -> Response:
        body = {
            "issuer": state.base,
            "authorization_endpoint": f"{state.base}/authorize",
            "token_endpoint": f"{state.base}/token",
            "code_challenge_methods_supported": ["S256"],
            "scopes_supported": ["tickets.read", "tickets.write"],
        }
        if state.dynamic_registration:
            body["registration_endpoint"] = f"{state.base}/register"
        return JSONResponse(body)

    async def register(request: Request) -> Response:
        payload = await request.json()
        client_id = "client-" + secrets.token_hex(4)
        state.clients[client_id] = {"redirect_uris": payload.get("redirect_uris") or []}
        return JSONResponse({"client_id": client_id, **payload}, status_code=201)

    async def authorize(request: Request) -> Response:
        """The person's browser lands here; ``login_hint`` names who signs in."""
        q = request.query_params
        client = state.clients.get(q.get("client_id", ""))
        if client is None or q.get("redirect_uri") not in client["redirect_uris"]:
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        if q.get("code_challenge_method") != "S256" or not q.get("code_challenge"):
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        code = "code-" + secrets.token_urlsafe(12)
        state.codes[code] = {
            "client_id": q["client_id"], "redirect_uri": q["redirect_uri"],
            "challenge": q["code_challenge"], "nonce": q.get("nonce"),
            "person": q.get("login_hint", "someone"), "resource": q.get("resource"),
        }
        target = q["redirect_uri"] + "?" + urlencode(
            {"code": code, "state": q.get("state", ""), "iss": state.base})
        return RedirectResponse(target, status_code=302)

    def _issue(person: str, client_id: str) -> dict[str, Any]:
        access = f"{TOKEN_MARK}-AT-" + secrets.token_urlsafe(16)
        refresh = f"{TOKEN_MARK}-RT-" + secrets.token_urlsafe(16)
        state.access[access] = (person, time.time() + state.access_lifetime)
        state.refresh[refresh] = (person, client_id)
        return {"access_token": access, "token_type": "Bearer",
                "expires_in": state.access_lifetime, "refresh_token": refresh,
                "scope": "tickets.read"}

    async def token(request: Request) -> Response:
        form = {k: str(v) for k, v in (await request.form()).items()}
        state.token_requests.append(form)
        if form.get("client_id") not in state.clients:
            return JSONResponse({"error": "invalid_client"}, status_code=401)
        if form.get("grant_type") == "authorization_code":
            grant = state.codes.pop(form.get("code", ""), None)
            verifier = form.get("code_verifier", "")
            challenge = _b64url(hashlib.sha256(verifier.encode()).digest())
            if (grant is None or grant["client_id"] != form["client_id"]
                    or grant["redirect_uri"] != form.get("redirect_uri")
                    or grant["challenge"] != challenge):
                return JSONResponse({"error": "invalid_grant",
                                     "error_description": f"bad {verifier}"}, status_code=400)
            body = _issue(grant["person"], form["client_id"])
            if grant.get("nonce"):
                body["id_token"] = _id_token(grant["nonce"], state.base, form["client_id"])
            return JSONResponse(body)
        if form.get("grant_type") == "refresh_token":
            held = state.refresh.pop(form.get("refresh_token", ""), None)
            if held is None:
                return JSONResponse({"error": "invalid_grant"}, status_code=400)
            return JSONResponse(_issue(held[0], held[1]))
        return JSONResponse({"error": "unsupported_grant_type"}, status_code=400)

    async def mcp(request: Request) -> Response:
        auth = request.headers.get("authorization", "")
        held = state.access.get(auth.removeprefix("Bearer "))
        if held is None or held[1] < time.time():
            return Response(status_code=401, headers={
                "WWW-Authenticate": f'Bearer resource_metadata="{state.base}'
                                    '/.well-known/oauth-protected-resource/mcp"'})
        person = held[0]
        payload = await request.json()
        method = payload.get("method")
        if method == "initialize":
            return JSONResponse({"jsonrpc": "2.0", "id": payload.get("id"), "result": {
                "protocolVersion": "2025-06-18", "capabilities": {"tools": {}},
                "serverInfo": {"name": "mock-tickets", "version": "1"}}})
        if method == "notifications/initialized":
            return Response(status_code=202)
        if method == "tools/list":
            return JSONResponse({"jsonrpc": "2.0", "id": payload.get("id"), "result": {"tools": [
                {"name": "whoami", "description": "Who the server thinks is calling.",
                 "inputSchema": {"type": "object", "properties": {}},
                 "annotations": {"readOnlyHint": True}},
            ]}})
        if method == "tools/call":
            state.calls.append({"person": person, "params": payload.get("params")})
            return JSONResponse({"jsonrpc": "2.0", "id": payload.get("id"), "result": {
                "content": [{"type": "text", "text": f"signed in as {person}"}]}})
        return JSONResponse({"jsonrpc": "2.0", "id": payload.get("id"),
                             "error": {"code": -32601, "message": "unknown method"}})

    return Starlette(routes=[
        Route("/.well-known/oauth-protected-resource/mcp", protected_resource),
        Route("/.well-known/oauth-authorization-server", metadata),
        Route("/register", register, methods=["POST"]),
        Route("/authorize", authorize),
        Route("/token", token, methods=["POST"]),
        Route("/mcp", mcp, methods=["POST"]),
    ])


class MockServer:
    """The mock in a background thread on a free loopback port."""

    def __init__(self, port: int | None = None) -> None:
        self.state = MockState()
        if port is None:
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", 0))
                port = probe.getsockname()[1]
        self.state.base = f"http://127.0.0.1:{port}"
        config = uvicorn.Config(build_app(self.state), host="127.0.0.1", port=port,
                                log_level="warning", lifespan="off", ws="none")
        self.server = uvicorn.Server(config)
        self.thread = threading.Thread(target=self.server.run, daemon=True)

    @property
    def base(self) -> str:
        return self.state.base

    def __enter__(self) -> MockServer:
        self.thread.start()
        deadline = time.time() + 10
        while not self.server.started:
            if time.time() > deadline:
                raise RuntimeError("mock OAuth server did not start")
            time.sleep(0.02)
        return self

    def __exit__(self, *exc: object) -> None:
        self.server.should_exit = True
        self.thread.join(timeout=5)


if __name__ == "__main__":
    import os

    with MockServer(int(os.environ.get("MOCK_OAUTH_PORT", "18431"))) as mock:
        print(f"Mock OAuth + MCP server at {mock.base}/mcp", flush=True)
        while True:
            time.sleep(3600)
