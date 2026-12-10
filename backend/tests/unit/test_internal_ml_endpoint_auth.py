"""The internal-channel gates on the endpoints the LakeSpace gateway calls (NOVA-90).

Finding #1 (Critical) of security review NOVA-87 was an internal ML route with
no authentication and no caller restriction. Every internal endpoint now goes
through ``check_internal_caller``: the TCP peer must be loopback or a configured
trusted proxy, and the shared secret must match. The gateway presents the
secret in ``X-LakeSpace-Internal-Token`` through ``require_gateway_caller``.

These tests drive a route guarded by that dependency through ``TestClient`` and
assert the HTTP status, so a gate that stops refusing fails here.
"""

import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

from app.modules.llm_functions.engine_api import TOKEN_HEADER, require_gateway_caller

GUARDED = "/api/v1/internal/fixture"
SECRET = "test-internal-token-placeholder"


class _PeerInjector:
    """Set ``scope["client"]`` so the address gate sees a chosen peer.

    ``TestClient`` reports the peer as ``testclient``, which is neither a
    loopback address nor a trusted proxy; the tests vary it to prove the gate
    keys on the peer.
    """

    def __init__(self, app: FastAPI, host: str | None):
        self.app = app
        self.host = host

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            scope = dict(scope)
            scope["client"] = None if self.host is None else (self.host, 12345)
        await self.app(scope, receive, send)


@pytest.fixture
def guarded_app(monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "LAKESPACE_INTERNAL_TOKEN", SECRET)
    monkeypatch.setattr(settings, "LAKESPACE_INTERNAL_TRUSTED_PROXY", "")
    app = FastAPI()

    @app.post(GUARDED, dependencies=[Depends(require_gateway_caller)])
    async def guarded() -> dict:
        return {"answered": True}

    return app


def _post(app: FastAPI, peer: str | None = "203.0.113.9", token: str | None = None):
    headers = {} if token is None else {TOKEN_HEADER: token}
    with TestClient(_PeerInjector(app, peer), raise_server_exceptions=False) as client:
        return client.post(GUARDED, headers=headers)


class TestUnauthenticatedCallerIsRejected:
    def test_non_loopback_without_token_is_rejected(self, guarded_app):
        response = _post(guarded_app)
        assert response.status_code == 403, response.text
        assert "answered" not in response.text

    def test_non_loopback_with_wrong_token_is_rejected(self, guarded_app):
        assert _post(guarded_app, token="not-the-token").status_code == 403

    def test_loopback_without_token_is_rejected(self, guarded_app):
        """Loopback alone is not enough: the shared secret is still required."""
        assert _post(guarded_app, peer="127.0.0.1").status_code == 401

    def test_loopback_with_wrong_token_is_rejected(self, guarded_app):
        assert _post(guarded_app, peer="127.0.0.1", token="wrong").status_code == 401


class TestUnconfiguredSecretFailsClosed:
    def test_unset_token_rejects_loopback(self, guarded_app, monkeypatch):
        from app.core.config import settings

        monkeypatch.setattr(settings, "LAKESPACE_INTERNAL_TOKEN", "")
        response = _post(guarded_app, peer="127.0.0.1", token="")
        assert response.status_code == 503, response.text
        assert "answered" not in response.text


class TestTrustedCallerIsAccepted:
    def test_loopback_with_valid_token_succeeds(self, guarded_app):
        response = _post(guarded_app, peer="127.0.0.1", token=SECRET)
        assert response.status_code == 200, response.text
        assert response.json() == {"answered": True}

    def test_trusted_proxy_with_valid_token_succeeds(self, guarded_app, monkeypatch):
        from app.core.config import settings

        monkeypatch.setattr(settings, "LAKESPACE_INTERNAL_TRUSTED_PROXY", "203.0.113.9")
        assert _post(guarded_app, token=SECRET).status_code == 200


class TestCallerAddressGate:
    @pytest.mark.parametrize(
        ("peer", "expected_status"),
        [
            ("127.0.0.1", 200),
            ("127.0.0.53", 200),
            ("::1", 200),
            ("localhost", 200),
            ("10.0.0.5", 403),
            ("192.168.1.20", 403),
            ("203.0.113.9", 403),
        ],
    )
    def test_loopback_classes_only(self, guarded_app, peer, expected_status):
        response = _post(guarded_app, peer=peer, token=SECRET)
        assert response.status_code == expected_status, f"{peer}: {response.text}"

    def test_missing_peer_is_not_loopback(self, guarded_app):
        """A request with no client address must not be treated as local."""
        assert _post(guarded_app, peer=None, token=SECRET).status_code == 403


class TestAppWiring:
    """The app has no internal ML route outside the gateway's guarded functions."""

    def test_internal_ml_routes_are_only_the_gateway_functions(self):
        from app.main import create_app

        paths = set(create_app().openapi()["paths"])
        internal_ml = {path for path in paths if path.startswith("/api/v1/internal/ml/")}

        assert internal_ml == {
            "/api/v1/internal/ml/functions/forecast",
            "/api/v1/internal/ml/functions/predict",
        }
        assert "/api/v1/ml/internal/predict" not in paths
        assert "/api/v1/ml/predict" in paths, "the authenticated route must remain"

    def test_gateway_functions_declare_the_gate(self):
        from app.modules.ml_engine.engine_api import router

        for route in router.routes:
            calls = {dependency.call for dependency in route.dependant.dependencies}
            assert require_gateway_caller in calls, route.path

    def test_no_unauthenticated_internal_route_under_ml(self):
        from app.modules.ml_engine.router import router

        paths = {route.path for route in router.routes}
        assert "/internal/predict" not in paths
