"""Per-person OAuth for MCP servers (0093), against a local mock OAuth + MCP server.

The flow runs for real over HTTP: discovery, dynamic registration, PKCE, the
callback, the token exchange, a tool call with the person's own token, refresh
and sign-out. The store is an in-memory stand-in with the same per-person
isolation as the PG policies (proved separately on PG17). Every token the mock
issues carries a marker, and the last test searches logs, errors, audit rows,
tool results and API responses for it.
"""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

from app.common.crypto import decrypt
from app.modules.agents import mcp_client, mcp_oauth
from app.modules.agents.tools import mcp_tool
from app.modules.assistant.tools import ToolInvocation
from tests.support.mock_mcp_oauth import TOKEN_MARK, MockServer

REDIRECT = "http://127.0.0.1:5174" + mcp_oauth.CALLBACK_PATH


class FakeStore:
    """Rows keyed by person, like the RLS policies: each call acts as ``self.person``."""

    def __init__(self) -> None:
        self.person = "ana"
        self.pending: dict[str, dict] = {}
        self.tokens: dict[tuple[str, str], dict] = {}

    async def mcp_oauth_begin(self, *, state, server_id, code_verifier, nonce, redirect_uri):
        assert code_verifier.startswith("enc:")
        self.pending[state] = {"user": self.person, "server_id": server_id,
                               "code_verifier": code_verifier, "nonce": nonce,
                               "redirect_uri": redirect_uri,
                               "expires": datetime.now(UTC) + timedelta(minutes=10)}

    async def mcp_oauth_take(self, state):
        row = self.pending.get(state)
        if row is None or row["user"] != self.person:
            return None
        del self.pending[state]
        return row if row["expires"] > datetime.now(UTC) else None

    async def mcp_oauth_save(self, server_id, *, access_token, refresh_token, expires_at, scope):
        assert access_token.startswith("enc:") and (refresh_token or "enc:").startswith("enc:")
        self.tokens[(server_id, self.person)] = {
            "access_token": access_token, "refresh_token": refresh_token,
            "expires_at": expires_at, "scope": scope}

    async def mcp_oauth_refreshed(self, server_id, *, access_token, refresh_token, expires_at):
        row = self.tokens[(server_id, self.person)]
        row.update(access_token=access_token, expires_at=expires_at,
                   refresh_token=refresh_token or row["refresh_token"])
        return True

    async def mcp_oauth_token(self, server_id):
        row = self.tokens.get((server_id, self.person))
        return dict(row) if row else None

    async def mcp_oauth_disconnect(self, server_id=None):
        gone = [k for k in self.tokens if k[1] == self.person
                and (server_id is None or k[0] == server_id)]
        for key in gone:
            del self.tokens[key]
        return len(gone)


@pytest.fixture
def mock():
    with MockServer() as server:
        yield server


def run(coro):
    return asyncio.run(coro)


def _server(mock, **extra):
    return {"server_id": "srv-1", "owner_name": "__lakespace__", "name": "Tickets",
            "transport": "http", "endpoint": f"{mock.base}/mcp", "is_active": True,
            "auth_mode": "token", "oauth_config": {}, "auth_headers_ciphertext": None,
            "oauth_client_secret_ciphertext": None, **extra}


def _configured(mock, **kwargs):
    server = _server(mock)
    fields = run(mcp_oauth.configure(server, redirect_uri=REDIRECT, **kwargs))
    return {**server, "auth_mode": fields["auth_mode"], "oauth_config": fields["oauth_config"],
            "oauth_client_secret_ciphertext": fields["oauth_client_secret"]}


def _browser(url: str, person: str) -> dict[str, str]:
    """What the person's browser does: sign in at the authorization server, follow back."""
    response = httpx.get(url + "&login_hint=" + person, follow_redirects=False)
    assert response.status_code == 302, response.text
    back = urlsplit(response.headers["location"])
    assert f"{back.scheme}://{back.netloc}{back.path}" == REDIRECT
    return {key: values[0] for key, values in parse_qs(back.query).items()}


def _sign_in(mock, server, store, person="ana"):
    store.person = person
    url = run(mcp_oauth.start(server, store))
    returned = _browser(url, person)
    return run(mcp_oauth.complete(returned["state"], returned["code"], store,
                                  servers=_lookup(server), issuer=returned["iss"]))


def _lookup(server):
    async def find(server_id):
        return server if server_id == server["server_id"] else None
    return find


def test_discovery_finds_the_authorization_server_and_registration(mock):
    found = run(mcp_oauth.discover(f"{mock.base}/mcp"))
    assert found["issuer"] == mock.base
    assert found["token_endpoint"] == f"{mock.base}/token"
    assert found["registration_endpoint"] == f"{mock.base}/register"
    assert found["scopes_supported"] == ["tickets.read", "tickets.write"]


def test_dynamic_registration_needs_no_client_id(mock):
    server = _configured(mock, scopes=["tickets.read"])
    config = server["oauth_config"]
    assert config["registration"] == "dynamic" and config["client_id"].startswith("client-")
    assert config["token_auth"] == "none" and server["oauth_client_secret_ciphertext"] is None
    assert mock.state.clients[config["client_id"]]["redirect_uris"] == [REDIRECT]


def test_without_registration_the_admin_enters_a_client(mock):
    mock.state.dynamic_registration = False
    with pytest.raises(mcp_oauth.OAuthError, match="client ID"):
        _configured(mock)
    mock.state.clients["admin-client"] = {"redirect_uris": [REDIRECT]}
    server = _configured(mock, client_id="admin-client", client_secret="shh-client-secret")
    assert server["oauth_config"]["registration"] == "manual"
    sealed = server["oauth_client_secret_ciphertext"]
    assert sealed.startswith("enc:") and "shh" not in sealed
    assert decrypt(sealed) == "shh-client-secret"
    assert "shh" not in json.dumps(server["oauth_config"])
    assert mcp_oauth.public_config(server)["confidential"] is True
    # The secret is sent to the token endpoint only.
    store = FakeStore()
    _sign_in(mock, server, store)
    assert mock.state.token_requests[-1]["client_secret"] == "shh-client-secret"


def test_start_uses_pkce_s256_state_and_nonce(mock):
    server = _configured(mock, scopes=["tickets.read"])
    store = FakeStore()
    url = run(mcp_oauth.start(server, store))
    query = {k: v[0] for k, v in parse_qs(urlsplit(url).query).items()}
    assert query["code_challenge_method"] == "S256"
    assert query["resource"] == f"{mock.base}/mcp" and query["scope"] == "tickets.read"
    [(state, pending)] = store.pending.items()
    assert query["state"] == state and query["nonce"] == pending["nonce"]
    verifier = decrypt(pending["code_verifier"])
    assert 43 <= len(verifier) <= 128 and verifier not in url


def test_sign_in_and_call_a_tool_as_that_person(mock):
    server = _configured(mock)
    store = FakeStore()
    assert _sign_in(mock, server, store)["server_id"] == "srv-1"
    headers = run(mcp_oauth.authorization(server, store))
    result = run(mcp_client.call_tool(server, "whoami", {}, person_auth=headers))
    assert result["content"][0]["text"] == "signed in as ana"
    # Someone else has not signed in, and cannot use Ana's sign-in.
    store.person = "bo"
    with pytest.raises(mcp_oauth.SignInRequired, match="Sign in to Tickets"):
        run(mcp_oauth.authorization(server, store))
    with pytest.raises(mcp_client.McpError, match="Sign in to Tickets"):
        run(mcp_client.call_tool(server, "whoami", {}))
    _sign_in(mock, server, store, person="bo")
    bo = run(mcp_oauth.authorization(server, store))
    assert run(mcp_client.call_tool(server, "whoami", {}, person_auth=bo))[
        "content"][0]["text"] == "signed in as bo"


def test_state_is_bound_to_the_person_used_once_and_expires(mock):
    server = _configured(mock)
    store = FakeStore()
    url = run(mcp_oauth.start(server, store))
    returned = _browser(url, "ana")
    store.person = "mallory"
    with pytest.raises(mcp_oauth.OAuthError, match="expired or was already used"):
        run(mcp_oauth.complete(returned["state"], returned["code"], store,
                               servers=_lookup(server)))
    store.person = "ana"
    # Mallory's attempt did not consume Ana's sign-in.
    run(mcp_oauth.complete(returned["state"], returned["code"], store, servers=_lookup(server),
                           issuer=returned["iss"]))
    with pytest.raises(mcp_oauth.OAuthError, match="already used"):
        run(mcp_oauth.complete(returned["state"], returned["code"], store,
                               servers=_lookup(server)))
    url = run(mcp_oauth.start(server, store))
    returned = _browser(url, "ana")
    store.pending[returned["state"]]["expires"] = datetime.now(UTC) - timedelta(seconds=1)
    with pytest.raises(mcp_oauth.OAuthError, match="expired"):
        run(mcp_oauth.complete(returned["state"], returned["code"], store,
                               servers=_lookup(server)))


def test_a_different_issuer_or_nonce_is_refused(mock, monkeypatch):
    server = _configured(mock)
    store = FakeStore()
    returned = _browser(run(mcp_oauth.start(server, store)), "ana")
    with pytest.raises(mcp_oauth.OAuthError, match="different authorization server"):
        run(mcp_oauth.complete(returned["state"], returned["code"], store,
                               servers=_lookup(server), issuer="https://evil.example"))
    returned = _browser(run(mcp_oauth.start(server, store)), "ana")
    pending = store.pending[returned["state"]]
    pending["nonce"] = "another-nonce-value-xyz"
    with pytest.raises(mcp_oauth.OAuthError, match="does not belong to this sign-in"):
        run(mcp_oauth.complete(returned["state"], returned["code"], store,
                               servers=_lookup(server)))
    assert ("srv-1", "ana") not in store.tokens


def test_a_wrong_verifier_is_refused_by_the_server(mock):
    server = _configured(mock)
    store = FakeStore()
    returned = _browser(run(mcp_oauth.start(server, store)), "ana")
    from app.common.crypto import encrypt
    store.pending[returned["state"]]["code_verifier"] = encrypt("x" * 64)
    with pytest.raises(mcp_oauth.OAuthError) as caught:
        run(mcp_oauth.complete(returned["state"], returned["code"], store,
                               servers=_lookup(server)))
    # Only the server's error code, never its description (which echoes the verifier).
    assert str(caught.value) == "The authorization server refused the sign-in (invalid_grant)."


def test_expiring_tokens_refresh_and_rotate(mock):
    mock.state.access_lifetime = 30  # inside the refresh margin
    server = _configured(mock)
    store = FakeStore()
    _sign_in(mock, server, store)
    first = decrypt(store.tokens[("srv-1", "ana")]["access_token"])
    headers = run(mcp_oauth.authorization(server, store))
    second = decrypt(store.tokens[("srv-1", "ana")]["access_token"])
    assert first != second and headers["Authorization"] == f"Bearer {second}"
    assert mock.state.token_requests[-1]["grant_type"] == "refresh_token"
    assert run(mcp_client.call_tool(server, "whoami", {}, person_auth=headers))


def test_a_refused_refresh_asks_the_person_to_sign_in_again(mock):
    mock.state.access_lifetime = 30
    server = _configured(mock)
    store = FakeStore()
    _sign_in(mock, server, store)
    mock.state.refresh.clear()
    with pytest.raises(mcp_oauth.SignInRequired):
        run(mcp_oauth.authorization(server, store))


def test_signing_out_forgets_the_tokens(mock):
    server = _configured(mock)
    store = FakeStore()
    _sign_in(mock, server, store)
    assert run(store.mcp_oauth_disconnect()) == 1
    with pytest.raises(mcp_oauth.SignInRequired):
        run(mcp_oauth.authorization(server, store))


def test_the_callback_must_return_to_this_page():
    assert mcp_oauth.check_redirect_uri(REDIRECT, "http://127.0.0.1:5174") == REDIRECT
    for uri, origin in [
        (REDIRECT, "https://evil.example"),
        (REDIRECT, None),
        ("http://127.0.0.1:5174/elsewhere", "http://127.0.0.1:5174"),
        (REDIRECT + "?next=https://evil.example", "http://127.0.0.1:5174"),
        ("javascript:alert(1)", "http://127.0.0.1:5174"),
    ]:
        with pytest.raises(mcp_oauth.OAuthError):
            mcp_oauth.check_redirect_uri(uri, origin)


def test_oauth_needs_https_except_on_this_machine():
    with pytest.raises(mcp_oauth.OAuthError, match="https"):
        run(mcp_oauth.discover("http://tools.example.com/mcp"))


def test_no_token_reaches_logs_errors_audit_results_or_the_api(mock, monkeypatch, caplog):
    """Every token the mock issued, searched for everywhere a person or log could see it."""
    from app.modules.agents.repository import agent_repository

    store = FakeStore()
    server = _configured(mock)
    audits: list[dict] = []

    async def audit(**row):
        audits.append(row)

    for name in ("mcp_oauth_begin", "mcp_oauth_take", "mcp_oauth_save", "mcp_oauth_refreshed",
                 "mcp_oauth_token", "mcp_oauth_disconnect"):
        monkeypatch.setattr(agent_repository, name, getattr(store, name))
    monkeypatch.setattr(mcp_tool, "write_audit_log", audit)
    caplog.set_level(logging.DEBUG)

    _sign_in(mock, server, store)
    runner = mcp_tool.McpToolRunner(server, {"tool_id": "t-1", "name": "whoami",
                                             "annotations": {"readOnlyHint": True}})
    context = SimpleNamespace(user={"username": "ana", "session_id": "s"})
    ok = run(runner.run(ToolInvocation(tool_call_id="c1", tool_name=runner.name,
                                       arguments={}), context))
    assert ok.ok and "signed in as ana" in ok.summary

    # A refresh, then a refused refresh, then a person with no sign-in.
    store.tokens[("srv-1", "ana")]["expires_at"] = datetime.now(UTC)
    run(mcp_oauth.authorization(server, store))
    store.tokens[("srv-1", "ana")]["expires_at"] = datetime.now(UTC)
    mock.state.refresh.clear()
    refused = run(runner.run(ToolInvocation(tool_call_id="c2", tool_name=runner.name,
                                            arguments={}), context))
    assert not refused.ok and "Sign in to Tickets" in (refused.error or "")
    store.person = "bo"
    none = run(runner.run(ToolInvocation(tool_call_id="c3", tool_name=runner.name,
                                         arguments={}, ), SimpleNamespace(user={"username": "bo"})))
    assert not none.ok

    # API views of the server and of the sign-ins.
    from app.modules.agents.studio_router import _server_view
    view = _server_view({**server, "auth_header_names": [], "args": [], "command": None,
                         "last_status": None, "created_at": datetime.now(UTC),
                         "updated_at": datetime.now(UTC)},
                        {"active_role": "ACCOUNTADMIN"}, {"srv-1"})
    seen = [json.dumps(view.model_dump(mode="json")), json.dumps(audits, default=str),
            caplog.text, repr(ok), repr(refused), repr(none)]
    issued = [t for t in list(mock.state.access) + list(mock.state.refresh)]
    issued += [form.get("refresh_token", "") for form in mock.state.token_requests]
    issued = [t for t in issued if t]
    assert issued and all(TOKEN_MARK in t for t in issued)
    for text in seen:
        assert TOKEN_MARK not in text
        for token in issued:
            assert token not in text
    # The stored rows hold ciphertext only.
    for row in store.tokens.values():
        assert TOKEN_MARK not in json.dumps(row, default=str)
