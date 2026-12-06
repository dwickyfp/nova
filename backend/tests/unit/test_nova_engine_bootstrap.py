"""The `nova-engine` Compose profile's bootstrap (docker/nova-engine/bootstrap.py):
runtime TLS, the gateway configuration and its fail-closed defaults. The
database and Polaris steps run against the profile itself in CI."""

from __future__ import annotations

import base64
import importlib.util
import json
import stat
from pathlib import Path

import pytest
from cryptography import x509
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import (
    Encoding,
    NoEncryption,
    PrivateFormat,
    PublicFormat,
)

SCRIPT = Path(__file__).resolve().parents[3] / "docker/nova-engine/bootstrap.py"


@pytest.fixture
def bootstrap(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location("nova_engine_bootstrap", SCRIPT)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setattr(module, "STATE", tmp_path)
    return module


def _signing_key() -> tuple[str, bytes]:
    key = Ed25519PrivateKey.generate()
    private = key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())
    return base64.b64encode(private).decode(), key.public_key().public_bytes(
        Encoding.Raw, PublicFormat.Raw
    )


def test_certificates_chain_to_a_ca_whose_key_is_never_kept(bootstrap, tmp_path) -> None:
    bootstrap.certificates({"gateway": ["nova-gateway", "127.0.0.1"], "proxy": ["nova-proxy"]})
    tls = tmp_path / "tls"
    ca = x509.load_pem_x509_certificate((tls / "ca.crt").read_bytes())
    for service, host in (("gateway", "nova-gateway"), ("proxy", "nova-proxy")):
        certificate = x509.load_pem_x509_certificate((tls / f"{service}.crt").read_bytes())
        certificate.verify_directly_issued_by(ca)
        names = certificate.extensions.get_extension_for_class(x509.SubjectAlternativeName)
        assert host in names.value.get_values_for_type(x509.DNSName)
        assert not certificate.extensions.get_extension_for_class(
            x509.BasicConstraints
        ).value.ca
        key_file = tls / f"{service}.key"
        assert stat.S_IMODE(key_file.stat().st_mode) == 0o600
    assert sorted(p.name for p in tls.iterdir()) == [
        "ca.crt", "gateway.crt", "gateway.key", "proxy.crt", "proxy.key"
    ]
    assert isinstance(ca.public_key(), ec.EllipticCurvePublicKey)


def test_certificates_are_issued_once_per_volume(bootstrap, tmp_path) -> None:
    names = {"gateway": ["nova-gateway"]}
    bootstrap.certificates(names)
    first = (tmp_path / "tls/gateway.crt").read_bytes()
    bootstrap.certificates(names)
    assert (tmp_path / "tls/gateway.crt").read_bytes() == first


def test_without_a_policy_file_the_gateway_knows_no_user(bootstrap, monkeypatch) -> None:
    monkeypatch.setenv("LAKESPACE_ENGINE_POLICY", "/nonexistent/policy.json")
    assert bootstrap.policy() == {"users": [], "roles": []}


def test_a_policy_file_may_hold_only_users_roles_and_governance(
    bootstrap, monkeypatch, tmp_path
) -> None:
    policy = tmp_path / "policy.json"
    policy.write_text(json.dumps({"users": [], "assertion_keys": {"x": "y"}}))
    monkeypatch.setenv("LAKESPACE_ENGINE_POLICY", str(policy))
    with pytest.raises(SystemExit):
        bootstrap.policy()


def test_the_gateway_configuration_carries_the_apps_public_key(
    bootstrap, monkeypatch, tmp_path
) -> None:
    private, public = _signing_key()
    monkeypatch.setenv("LAKESPACE_ASSERTION_SIGNING_KEY", private)
    monkeypatch.setenv("LAKESPACE_ASSERTION_KEY_ID", "compose-1")
    monkeypatch.setenv("LAKE_BUCKET", "nova-lake")
    monkeypatch.delenv("LAKESPACE_ENGINE_POLICY", raising=False)
    principals = {name: f"{name}-id:{name}-secret" for name in bootstrap.PRINCIPALS}
    config = bootstrap.gateway_config(principals, "host=nova-catalog-db dbname=nova_engine")
    assert config["assertion_keys"] == {"compose-1": base64.b64encode(public).decode()}
    assert private not in json.dumps(config)  # only the public half
    assert config["tls"]["cert"].endswith("tls/gateway.crt")
    assert config["listen"] == "0.0.0.0:32010"
    assert config["metrics_listen"].startswith("127.0.0.1:")
    assert config["users"] == [] and config["roles"] == []
    lake = config["databases"][0]["iceberg"]
    assert lake["credential"] == "nova_planner-id:nova_planner-secret"
    assert lake["lake_root"] == "s3://nova-lake/warehouse"


def test_a_missing_secret_stops_the_bootstrap(bootstrap, monkeypatch) -> None:
    monkeypatch.delenv("LAKESPACE_ASSERTION_SIGNING_KEY", raising=False)
    with pytest.raises(SystemExit) as stopped:
        bootstrap.assertion_keys()
    assert "LAKESPACE_ASSERTION_SIGNING_KEY" in str(stopped.value)


def test_an_old_engine_setting_stops_the_bootstrap(bootstrap, monkeypatch) -> None:
    old = "_".join(("NOVA", "ENGINE", "POLICY"))  # built, so the rename script leaves it
    monkeypatch.setenv(old, "/run/secret-policy.json")
    with pytest.raises(SystemExit, match=f"^{old} renamed") as refused:
        bootstrap.main()
    assert "secret-policy" not in str(refused.value)
    monkeypatch.delenv(old)
    bootstrap.refuse_renamed_settings()
