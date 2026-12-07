"""``current_engine()`` builds the engine ``LAKESPACE_ENGINE`` names, failing closed."""

from __future__ import annotations

import base64

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat
from pydantic import SecretStr

from app.common.secret_keys import MissingSecretError
from app.core.config import Settings
from app.sql_frontend.engine import selection
from app.sql_frontend.engine.lakespace import LakeSpaceEngine
from app.sql_frontend.engine.selection import (
    EngineConfigurationError,
    build_engine,
    current_engine,
    gateway_location,
)
from app.sql_frontend.engine.starrocks import StarRocksEngine

SIGNING_KEY = "base64-of-a-32-byte-ed25519-key-must-never-appear"


def _key() -> str:
    raw = Ed25519PrivateKey.generate().private_bytes(
        Encoding.Raw, PrivateFormat.Raw, NoEncryption()
    )
    return base64.b64encode(raw).decode()


def _nova(**overrides) -> Settings:
    values = {
        "LAKESPACE_ENGINE": "nova",
        "LAKESPACE_GATEWAY_LOCATION": "grpc+tls://lakespace-gateway:32010",
        "LAKESPACE_ASSERTION_SIGNING_KEY": SecretStr(_key()),
        "LAKESPACE_ASSERTION_KEY_ID": "k1",
    }
    values.update(overrides)
    return Settings.model_construct(**values)


def test_starrocks_is_the_default_engine() -> None:
    assert Settings.model_fields["LAKESPACE_ENGINE"].default == "starrocks"
    assert isinstance(build_engine(Settings.model_construct()), StarRocksEngine)


def test_a_complete_nova_configuration_builds_the_nova_engine() -> None:
    engine = build_engine(_nova())
    assert isinstance(engine, LakeSpaceEngine)
    assert engine.name == "nova"
    # LakeSpace's own control metadata stays with StarRocks until its cutover.
    assert isinstance(engine._system, StarRocksEngine)
    engine._client.close()


@pytest.mark.parametrize(
    "location",
    [
        "grpc+tls://lakespace-gateway:32010",
        "grpc://127.0.0.1:32010",
        "grpc://localhost:32010",
        "grpc://[::1]:32010",
    ],
)
def test_tls_anywhere_and_plaintext_on_loopback_are_accepted(location: str) -> None:
    assert gateway_location(location) == location


@pytest.mark.parametrize(
    "location",
    [
        "",
        "grpc://lakespace-gateway:32010",  # plaintext off loopback
        "grpc://10.0.0.5:32010",
        "http://127.0.0.1:32010",
        "grpc+unix:///tmp/gateway.sock",
        "grpc+tls://lakespace-gateway",  # no port
        "grpc+tls://user:secret@lakespace-gateway:32010",  # no credentials in the address
        "grpc+tls://lakespace-gateway:32010/path",
        "grpc+tls://lakespace-gateway:99999",
    ],
)
def test_an_unsafe_or_incomplete_gateway_location_is_refused(location: str) -> None:
    with pytest.raises(EngineConfigurationError) as refused:
        build_engine(_nova(LAKESPACE_GATEWAY_LOCATION=location))
    assert "LAKESPACE_GATEWAY_LOCATION" in str(refused.value)
    assert "secret" not in str(refused.value)


@pytest.mark.parametrize(
    ("key", "kid"),
    [("", "k1"), (SIGNING_KEY, "k1"), (None, ""), (None, "not a label")],
)
def test_a_missing_or_invalid_assertion_key_is_refused(key: str | None, kid: str) -> None:
    signing = SecretStr(_key() if key is None else key)
    with pytest.raises(MissingSecretError) as refused:
        build_engine(_nova(LAKESPACE_ASSERTION_SIGNING_KEY=signing, LAKESPACE_ASSERTION_KEY_ID=kid))
    assert SIGNING_KEY not in str(refused.value)


def test_an_unreadable_ca_file_is_refused(tmp_path) -> None:
    with pytest.raises(EngineConfigurationError) as refused:
        build_engine(_nova(LAKESPACE_GATEWAY_TLS_ROOT_CERTS=str(tmp_path / "missing.pem")))
    assert "LAKESPACE_GATEWAY_TLS_ROOT_CERTS" in str(refused.value)
    assert str(tmp_path) not in str(refused.value)


def test_the_engine_is_built_once_per_process(monkeypatch) -> None:
    from app.core.config import settings

    monkeypatch.setattr(selection, "_ENGINE", None)
    monkeypatch.setattr(settings, "LAKESPACE_ENGINE", "starrocks")
    first = current_engine()
    assert isinstance(first, StarRocksEngine)
    assert current_engine() is first


def test_a_bad_nova_configuration_never_falls_back_to_starrocks(monkeypatch) -> None:
    from app.core.config import settings

    monkeypatch.setattr(selection, "_ENGINE", None)
    monkeypatch.setattr(settings, "LAKESPACE_ENGINE", "nova")
    monkeypatch.setattr(settings, "LAKESPACE_GATEWAY_LOCATION", "")
    for _ in range(2):  # a failed build is not cached as an engine
        with pytest.raises(EngineConfigurationError):
            current_engine()
    assert selection._ENGINE is None


def test_an_old_gateway_variable_refuses_to_start(monkeypatch) -> None:
    """Rebrand R1 renamed NOVA_GATEWAY_* without a fallback, for either engine."""
    old = "_".join(("NOVA", "GATEWAY", "LOCATION"))  # built, so the rename script leaves it
    monkeypatch.setenv(old, "grpc+tls://gateway:32010")
    for settings in (Settings.model_construct(), _nova()):
        with pytest.raises(EngineConfigurationError, match=f"^{old} renamed") as refused:
            build_engine(settings)
        assert "gateway:32010" not in str(refused.value)
    monkeypatch.delenv(old)
    assert isinstance(build_engine(_nova()), LakeSpaceEngine)
