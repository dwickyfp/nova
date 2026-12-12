"""The `lakespace-engine` Compose profile's bootstrap (docker/lakespace-engine/bootstrap.py):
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

SCRIPT = Path(__file__).resolve().parents[3] / "docker/lakespace-engine/bootstrap.py"
ENGINE_DSN = "host=lakespace-catalog-db dbname=lakespace_engine"


@pytest.fixture
def bootstrap(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location("lakespace_engine_bootstrap", SCRIPT)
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
    bootstrap.certificates(
        {"gateway": ["lakespace-gateway", "127.0.0.1"], "proxy": ["lakespace-proxy"]}
    )
    tls = tmp_path / "tls"
    ca = x509.load_pem_x509_certificate((tls / "ca.crt").read_bytes())
    for service, host in (("gateway", "lakespace-gateway"), ("proxy", "lakespace-proxy")):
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
    names = {"gateway": ["lakespace-gateway"]}
    bootstrap.certificates(names)
    first = (tmp_path / "tls/gateway.crt").read_bytes()
    bootstrap.certificates(names)
    assert (tmp_path / "tls/gateway.crt").read_bytes() == first


def test_without_a_policy_file_the_gateway_knows_no_user(bootstrap, monkeypatch) -> None:
    monkeypatch.setenv("LAKESPACE_ENGINE_POLICY", "/nonexistent/policy.json")
    assert bootstrap.policy() == {"users": [], "roles": []}


SYNTAX = {"name": "svc_syntax", "kind": "service", "purposes": ["syntax_analysis"]}
MONITORING = {"name": "svc_monitoring", "kind": "service", "purposes": ["monitoring"]}
AI_SEARCH = {"name": "svc_ai_search", "kind": "service", "purposes": ["ai_search"]}


def test_a_policy_file_gains_the_apps_service_principals_with_their_roles(
    bootstrap, monkeypatch, tmp_path
) -> None:
    policy = tmp_path / "policy.json"
    policy.write_text(json.dumps({"users": [{"name": "alice", "roles": ["analyst"]}],
                                  "roles": [{"name": "analyst", "grants": []}]}))
    monkeypatch.setenv("LAKESPACE_ENGINE_POLICY", str(policy))
    monkeypatch.setenv("LAKESPACE_ENGINE_DATABASE", "lake")
    loaded = bootstrap.policy()
    assert loaded["users"][1:] == [{**SYNTAX, "roles": ["syntax_analysis"]},
                                   {**MONITORING, "roles": ["monitoring"]},
                                   {**AI_SEARCH, "roles": ["ai_search"]}]
    # The syntax analysis and monitoring roles hold no privilege; the AI
    # Search role may create its projection schema in the engine database,
    # and nothing else.
    assert {"name": "syntax_analysis", "grants": []} in loaded["roles"]
    assert {"name": "monitoring", "grants": []} in loaded["roles"]
    assert {"name": "ai_search", "grants": [],
            "privileges": [{"privilege": "create", "on": "lake"}]} in loaded["roles"]

    # A governance script grants roles itself; the services are listed without one.
    policy.write_text(json.dumps({"users": [], "governance": "/policy/governance.sql"}))
    governed = bootstrap.policy()
    assert governed["users"] == [{**SYNTAX, "roles": []}, {**MONITORING, "roles": []},
                                 {**AI_SEARCH, "roles": []}]
    assert "roles" not in governed

    # An operator who names a service keeps their entry.
    own = {**SYNTAX, "roles": ["syntax_analysis"], "enabled": False}
    policy.write_text(json.dumps({"users": [own], "roles": []}))
    assert bootstrap.policy()["users"] == [own, {**MONITORING, "roles": ["monitoring"]},
                                           {**AI_SEARCH, "roles": ["ai_search"]}]


STORE_DSN = ("host=lakespace-control-pg dbname=lakespace_control user=lakespace_meta_engine "
             "sslmode=verify-full sslrootcert=/run/secrets/metadata_tls_ca")


def test_with_the_policy_store_the_services_keep_only_their_role_names(
    bootstrap, monkeypatch, tmp_path
) -> None:
    """The store alone grants (W5 R2): the AI Search role's CREATE on the
    engine database is granted in the store, not written to the gateway."""
    policy = tmp_path / "policy.json"
    policy.write_text(json.dumps({"users": [], "roles": []}))
    monkeypatch.setenv("LAKESPACE_ENGINE_POLICY", str(policy))
    monkeypatch.setenv("LAKESPACE_POLICY_STORE_DSN", STORE_DSN)
    loaded = bootstrap.policy()
    assert loaded["users"] == [{**SYNTAX, "roles": ["syntax_analysis"]},
                               {**MONITORING, "roles": ["monitoring"]},
                               {**AI_SEARCH, "roles": ["ai_search"]}]
    assert loaded["roles"] == [{"name": "syntax_analysis", "grants": []},
                               {"name": "monitoring", "grants": []},
                               {"name": "ai_search", "grants": []}]


@pytest.mark.parametrize("content", [
    {"users": [], "governance": "/policy/governance.sql"},
    {"users": [], "roles": [{"name": "analyst", "grants": [{"table": "lake.s.t"}]}]},
    {"users": [], "roles": [{"name": "analyst", "grants": [],
                             "privileges": [{"privilege": "create", "on": "lake"}]}]},
    {"users": [{"name": "alice", "roles": ["analyst"]}],
     "roles": [{"name": "analyst", "grants": []}]},
])
def test_with_the_policy_store_a_policy_file_grants_nothing(
    bootstrap, monkeypatch, tmp_path, content
) -> None:
    policy = tmp_path / "policy.json"
    policy.write_text(json.dumps(content))
    monkeypatch.setenv("LAKESPACE_ENGINE_POLICY", str(policy))
    monkeypatch.setenv("LAKESPACE_POLICY_STORE_DSN", STORE_DSN)
    with pytest.raises(SystemExit, match="policy store"):
        bootstrap.policy()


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
    monkeypatch.setenv("LAKE_BUCKET", "lakespace-lake")
    monkeypatch.delenv("LAKESPACE_ENGINE_POLICY", raising=False)
    principals = {name: f"{name}-id:{name}-secret" for name in bootstrap.PRINCIPALS}
    config = bootstrap.gateway_config(principals, ENGINE_DSN, "lakespace")
    assert config["assertion_keys"] == {"compose-1": base64.b64encode(public).decode()}
    assert private not in json.dumps(config)  # only the public half
    assert config["tls"]["cert"].endswith("tls/gateway.crt")
    assert config["listen"] == "0.0.0.0:32010"
    assert config["metrics_listen"].startswith("127.0.0.1:")
    assert config["users"] == [] and config["roles"] == []
    lake = config["databases"][0]["iceberg"]
    assert lake["credential"] == "lakespace_planner-id:lakespace_planner-secret"
    assert lake["warehouse"] == "lakespace"
    assert lake["lake_root"] == "s3://lakespace-lake/warehouse"


def test_a_missing_secret_stops_the_bootstrap(bootstrap, monkeypatch) -> None:
    monkeypatch.delenv("LAKESPACE_ASSERTION_SIGNING_KEY", raising=False)
    with pytest.raises(SystemExit) as stopped:
        bootstrap.assertion_keys()
    assert "LAKESPACE_ASSERTION_SIGNING_KEY" in str(stopped.value)


def test_an_old_engine_setting_stops_the_bootstrap(bootstrap, monkeypatch) -> None:
    old = "_".join(("NO" + "VA", "ENGINE", "POLICY"))  # built, so the rename script leaves it
    monkeypatch.setenv(old, "/run/secret-policy.json")
    with pytest.raises(SystemExit, match=f"^{old} renamed") as refused:
        bootstrap.main()
    assert "secret-policy" not in str(refused.value)
    monkeypatch.delenv(old)
    bootstrap.refuse_renamed_settings()


def test_default_catalog_endpoints_move_once(bootstrap, capsys):
    old = bootstrap.OLD_LAKE_ENDPOINT
    storage = {"endpoint": old, "stsEndpoint": old, "endpointInternal": "http://custom",
               "allowedLocations": ["s3://warehouse/path"], "storageType": "S3"}
    catalog = {"entityVersion": 7, "storageConfigInfo": storage}
    updates = []
    bootstrap.update_lake_endpoints(catalog, updates.append)
    assert updates == [{"currentEntityVersion": 7, "storageConfigInfo": {
        **storage, "endpoint": bootstrap.LAKE_ENDPOINT, "stsEndpoint": bootstrap.LAKE_ENDPOINT,
    }}]
    bootstrap.update_lake_endpoints({"entityVersion": 8, **updates[0]}, updates.append)
    assert len(updates) == 1
    output = capsys.readouterr().out
    assert old in output and bootstrap.LAKE_ENDPOINT in output and "custom" not in output


def test_custom_catalog_endpoints_stay(bootstrap):
    updates = []
    bootstrap.update_lake_endpoints({"entityVersion": 4, "storageConfigInfo": {
        "endpoint": bootstrap.OLD_LAKE_ENDPOINT + "/custom", "stsEndpoint": "http://custom",
    }}, updates.append)
    assert updates == []


def test_old_certificate_refuses_start_without_rotating(bootstrap, tmp_path):
    bootstrap.certificates({"gateway": ["nova-gateway"]})  # rebrand-r5b: keep, rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
    original = {p.name: p.read_bytes() for p in (tmp_path / "tls").iterdir()}
    with pytest.raises(SystemExit, match="Offline certificate rotation"):
        bootstrap.main()
    assert original == {p.name: p.read_bytes() for p in (tmp_path / "tls").iterdir()}


def _production_bootstrap_environment() -> dict[str, str]:
    """The engine bootstrap's environment in the production template."""
    import yaml

    template = SCRIPT.parents[2] / "deploy/production/compose.yaml"
    service = yaml.safe_load(template.read_text())["services"]["lakespace-engine-bootstrap"]
    return {key: str(value) for key, value in service["environment"].items()}


def test_the_gateway_makes_internal_databases_as_the_catalog_administrator(
    bootstrap, monkeypatch
) -> None:
    private, _ = _signing_key()
    monkeypatch.setenv("LAKESPACE_ASSERTION_SIGNING_KEY", private)
    monkeypatch.setenv("LAKESPACE_ASSERTION_KEY_ID", "compose-1")
    monkeypatch.setenv("LAKE_BUCKET", "lakespace-lake")
    monkeypatch.delenv("LAKESPACE_ENGINE_POLICY", raising=False)
    monkeypatch.delenv("LAKESPACE_POLARIS_MANAGEMENT_URI", raising=False)
    principals = {name: f"{name}-id:{name}-secret"
                  for name in (*bootstrap.PRINCIPALS, bootstrap.CATALOG_ADMIN)}
    config = bootstrap.gateway_config(principals, ENGINE_DSN, "lakespace")
    internal = config["internal_catalog"]
    assert internal["template"] == config["databases"][0]["name"]
    assert internal["admin_credential"] == (
        "lakespace_catalog_admin-id:lakespace_catalog_admin-secret")
    assert internal["management_uri"] == "http://lakespace-polaris:8181/api/management/v1"
    assert internal["realm"] == "lakespace"
    assert internal["storage_config"]["roleArn"].endswith(":role/lakespace-lake")
    # Outside the lake catalog's folder: Polaris refuses overlapping catalogs.
    assert internal["lake_root"] == "s3://lakespace-lake/databases"
    assert "allowedLocations" not in internal["storage_config"]
    assert {r["principal_role"] for r in internal["catalog_roles"]} == set(bootstrap.PRINCIPALS)
    writer = next(r for r in internal["catalog_roles"] if r["principal_role"] == "lakespace_writer")
    assert "TABLE_CREATE" in writer["privileges"] and "NAMESPACE_CREATE" in writer["privileges"]

    del principals[bootstrap.CATALOG_ADMIN]
    assert "internal_catalog" not in bootstrap.gateway_config(
        principals, ENGINE_DSN, "lakespace")


def _gateway_config(bootstrap, monkeypatch, environment: dict[str, str]) -> dict:
    private, _ = _signing_key()
    for name in (*(n for n, _ in bootstrap.AI_LIMITS.values()),
                 *(n for n, _ in bootstrap.ML_LIMITS.values()),
                 *(n for n, _ in bootstrap.POOL.values()), "LAKESPACE_GATEWAY_DRAIN_SECS",
                 "LAKESPACE_AI_ENDPOINT", "LAKESPACE_ENGINE_POLICY",
                 "LAKESPACE_ENGINE_SCHEDULER", "LAKESPACE_ENGINE_CLUSTER_PARTITIONS"):
        monkeypatch.delenv(name, raising=False)
    for name, value in environment.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv("LAKESPACE_ASSERTION_SIGNING_KEY", private)
    monkeypatch.setenv("LAKESPACE_ASSERTION_KEY_ID", "compose-1")
    monkeypatch.setenv("LAKE_BUCKET", "lakespace-lake")
    monkeypatch.delenv("LAKESPACE_ENGINE_POLICY", raising=False)
    principals = {name: f"{name}-id:{name}-secret" for name in bootstrap.PRINCIPALS}
    return bootstrap.gateway_config(principals, ENGINE_DSN, "lakespace")


def test_the_production_template_sets_every_gateway_limit(bootstrap, monkeypatch) -> None:
    """W5 R12: the production gateway configuration states the AI and ML
    function limits, its workload pool and its drain time, from the
    template's own values; none is left to a built-in default."""
    environment = _production_bootstrap_environment()
    config = _gateway_config(bootstrap, monkeypatch, {
        key: value for key, value in environment.items()
        if key.startswith(("LAKESPACE_AI_", "LAKESPACE_ML_", "LAKESPACE_GATEWAY_"))
    })
    for settings in (bootstrap.AI_LIMITS, bootstrap.ML_LIMITS, bootstrap.POOL):
        for name, _ in settings.values():
            assert name in environment, f"the template does not set {name}"
    assert config["ai_functions"] == {
        "endpoint": "http://lakespace-web:8000",
        "token": {"file": "/run/secrets/gateway_internal_token"},
        "batch_rows": 16, "concurrency": 4, "timeout_secs": 60,
        "max_rows": 10_000, "max_tokens": 1_000_000,
    }
    assert config["ml_functions"]["token"] == config["ai_functions"]["token"]
    assert (config["ml_functions"]["batch_rows"], config["ml_functions"]["max_rows"]) == (
        1000, 1_000_000)
    [pool] = config["pools"]
    assert pool["name"] == "default"
    assert (pool["memory_bytes"], pool["spill_bytes"]) == (3 << 30, 3 << 30)
    assert config["drain_secs"] == 45


def test_without_settings_the_gateway_keeps_its_built_in_values(bootstrap, monkeypatch) -> None:
    config = _gateway_config(bootstrap, monkeypatch, {
        "LAKESPACE_AI_ENDPOINT": "http://app:8000", "LAKESPACE_AI_TOKEN_FILE": "/run/t"})
    assert config["pools"] == [{
        "name": "default", "max_concurrent": 16, "queue_len": 64, "queue_timeout_ms": 30_000,
        "memory_bytes": 2 << 30, "spill_bytes": 16 << 30, "statement_timeout_ms": 0}]
    assert config["drain_secs"] == 30
    assert config["ai_functions"]["max_tokens"] == 1_000_000
    assert config["ml_functions"]["timeout_secs"] == 120


def test_a_limit_that_is_not_a_number_stops_the_bootstrap(bootstrap, monkeypatch) -> None:
    with pytest.raises(SystemExit, match="^LAKESPACE_AI_MAX_TOKENS must be a whole number"):
        _gateway_config(bootstrap, monkeypatch, {
            "LAKESPACE_AI_ENDPOINT": "http://app:8000", "LAKESPACE_AI_TOKEN_FILE": "/run/t",
            "LAKESPACE_AI_MAX_TOKENS": "1e6"})


STORE_DSN = ("host=lakespace-metadata-db port=5432 dbname=lakespace_control "
             "user=lakespace_meta_engine password=synthetic-store-password sslmode=verify-full "
             "sslrootcert=/run/secrets/metadata_tls_ca")
EPOCH = "0190a0b1-0000-7000-8000-000000000001"


def test_without_a_store_dsn_the_gateway_reads_no_policy_store(bootstrap, monkeypatch) -> None:
    monkeypatch.delenv("LAKESPACE_POLICY_STORE_DSN", raising=False)
    assert bootstrap.policy_store() == {}


def test_the_store_dsn_and_epoch_become_the_gateways_policy_store(
    bootstrap, monkeypatch
) -> None:
    monkeypatch.setenv("LAKESPACE_POLICY_STORE_DSN", STORE_DSN)
    monkeypatch.setenv("LAKESPACE_METADATA_EPOCH", EPOCH.upper())
    assert bootstrap.policy_store() == {"policy_store": {"db": STORE_DSN, "epoch": EPOCH}}


@pytest.mark.parametrize("dsn", [
    STORE_DSN.replace("user=lakespace_meta_engine", "user=lakespace_meta_maintenance"),
    STORE_DSN.replace("sslmode=verify-full", "sslmode=require"),
    STORE_DSN.replace(" sslrootcert=/run/secrets/metadata_tls_ca", ""),
])
def test_a_store_dsn_needs_the_engine_login_and_verified_tls(bootstrap, monkeypatch, dsn) -> None:
    monkeypatch.setenv("LAKESPACE_POLICY_STORE_DSN", dsn)
    monkeypatch.setenv("LAKESPACE_METADATA_EPOCH", EPOCH)
    with pytest.raises(SystemExit) as refused:
        bootstrap.policy_store()
    assert "LAKESPACE_POLICY_STORE_DSN" in str(refused.value)
    assert "synthetic-store-password" not in str(refused.value)


@pytest.mark.parametrize("epoch", [None, "not-an-epoch"])
def test_a_store_needs_the_deployments_epoch(bootstrap, monkeypatch, epoch) -> None:
    monkeypatch.setenv("LAKESPACE_POLICY_STORE_DSN", STORE_DSN)
    if epoch is None:
        monkeypatch.delenv("LAKESPACE_METADATA_EPOCH", raising=False)
    else:
        monkeypatch.setenv("LAKESPACE_METADATA_EPOCH", epoch)
    with pytest.raises(SystemExit, match="LAKESPACE_METADATA_EPOCH"):
        bootstrap.policy_store()


# ── the engine database's names (rebrand R7b) ─────────────────────────


class _Result:
    def __init__(self, rows: list[tuple]) -> None:
        self.rows = rows

    def __iter__(self):
        return iter(self.rows)

    def fetchone(self):
        return self.rows[0] if self.rows else None

    def fetchall(self):
        return self.rows


class _Catalog:
    """Answers the bootstrap's name lookups from ``names``; records the rest."""

    def __init__(self, names: set[str]) -> None:
        self.names = names
        self.statements: list[str] = []

    def execute(self, query, params=None):
        if params and isinstance(params[0], list):
            return _Result([(name,) for name in params[0] if name in self.names])
        self.statements.append(repr(query))
        return _Result([])


def test_applied_migrations_are_read_with_the_current_names(bootstrap):
    old = "nova_engine"  # rebrand-r7b: keep, rebrand-r8a: keep, rebrand-r8: keep
    migration = (f"CREATE TABLE {old}.t (id int);\n"
                 f"REVOKE ALL ON {old}.t FROM {old}_app;\n"
                 f"ALTER TABLE {old}.t OWNER TO {old}_owner;\n"
                 f"-- {old}_state and x{old} stay\n")
    assert bootstrap.current_names(migration) == (
        "CREATE TABLE lakespace_engine.t (id int);\n"
        "REVOKE ALL ON lakespace_engine.t FROM lakespace_engine_app;\n"
        "ALTER TABLE lakespace_engine.t OWNER TO lakespace_engine_owner;\n"
        f"-- {old}_state and x{old} stay\n")


@pytest.mark.parametrize(("existing", "expected"), [
    (set(), "lakespace_engine"),
    ({"nova_engine"}, "nova_engine"),  # rebrand-r7b: keep, rebrand-r8a: keep, rebrand-r8: keep
    ({"lakespace_engine"}, "lakespace_engine"),
    ({"nova_engine", "lakespace_engine"}, "lakespace_engine"),  # rebrand-r7b: keep, rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
])
def test_a_deployment_keeps_its_engine_database(bootstrap, monkeypatch, existing, expected):
    monkeypatch.delenv("LAKESPACE_ENGINE_DB_NAME", raising=False)
    assert bootstrap.database_name(_Catalog(existing)) == expected


def test_the_engine_database_setting_wins_and_must_be_a_name(bootstrap, monkeypatch):
    monkeypatch.setenv("LAKESPACE_ENGINE_DB_NAME", "branch_engine")
    assert bootstrap.database_name(_Catalog({"lakespace_engine"})) == "branch_engine"
    monkeypatch.setenv("LAKESPACE_ENGINE_DB_NAME", "Bad-Name")
    with pytest.raises(SystemExit, match="lowercase"):
        bootstrap.database_name(_Catalog(set()))


def test_earlier_engine_logins_are_renamed_once(bootstrap):
    old = "nova_engine"  # rebrand-r7b: keep, rebrand-r8a: keep, rebrand-r8: keep
    catalog = _Catalog({f"{old}_owner", f"{old}_app"})
    assert bootstrap.rename_legacy_logins(catalog) == [
        "lakespace_engine_owner", "lakespace_engine_app"]
    assert len(catalog.statements) == 2
    assert all("RENAME TO" in s and old in s for s in catalog.statements)
    assert bootstrap.rename_legacy_logins(_Catalog({"lakespace_engine_owner"})) == []


def test_an_engine_login_under_both_names_is_refused(bootstrap):
    old = "nova_engine"  # rebrand-r7b: keep, rebrand-r8a: keep, rebrand-r8: keep
    catalog = _Catalog({f"{old}_owner", "lakespace_engine_owner"})
    with pytest.raises(SystemExit, match="both"):
        bootstrap.rename_legacy_logins(catalog)
    assert catalog.statements == []


def test_a_fresh_engine_schema_is_not_renamed(bootstrap):
    assert bootstrap.rename_legacy_schema(_Catalog({"lakespace_engine"})) is False


def test_an_engine_schema_under_both_names_is_refused(bootstrap):
    old = "nova_engine"  # rebrand-r7b: keep, rebrand-r8a: keep, rebrand-r8: keep
    with pytest.raises(SystemExit, match="both"):
        bootstrap.rename_legacy_schema(_Catalog({old, "lakespace_engine"}))


# ── Polaris names (rebrand R7c) ──────────────────────────────────────


@pytest.mark.parametrize(("catalogs", "expected"), [
    (set(), "lakespace"),
    ({"nova"}, "nova"),  # rebrand-r7c: keep, rebrand-r8a: keep, rebrand-r8: keep
    ({"lakespace"}, "lakespace"),
    ({"nova", "lakespace"}, "lakespace"),  # rebrand-r7c: keep, rebrand-r8a: keep, rebrand-r8: keep
])
def test_a_deployment_keeps_its_lake_catalog(bootstrap, monkeypatch, catalogs, expected):
    monkeypatch.delenv("LAKESPACE_CATALOG_NAME", raising=False)
    assert bootstrap.catalog_name(lambda name: 200 if name in catalogs else 404) == expected
    monkeypatch.setenv("LAKESPACE_CATALOG_NAME", "branch")
    assert bootstrap.catalog_name(lambda name: 404) == "branch"


def test_the_realm_is_a_setting(bootstrap, monkeypatch):
    monkeypatch.delenv("LAKESPACE_POLARIS_REALM", raising=False)
    assert bootstrap.realm() == "lakespace"
    monkeypatch.setenv("LAKESPACE_POLARIS_REALM", "earlier")
    assert bootstrap.realm() == "earlier"


class _Polaris:
    """Principal roles and the catalog roles they hold, by catalog."""

    def __init__(self, held: dict[str, dict[str, list[str]]]) -> None:
        self.held = held
        self.principals = set(held)
        self.calls: list[tuple[str, str]] = []

    def __call__(self, method, path, body=None, token="", ok=(200, 201, 204)):
        self.calls.append((method, path))
        parts = path.removeprefix("/api/management/v1/").split("/")
        if method == "GET" and parts == ["catalogs"]:
            names = {c for roles in self.held.values() for c in roles}
            return 200, {"catalogs": [{"name": n} for n in sorted(names)]}
        if parts[0] == "principal-roles":
            role = parts[1]
            if method == "GET" and len(parts) == 2:
                return (200, {}) if role in self.held else (404, None)
            if method == "GET":
                return 200, {"roles": [{"name": r} for r in self.held[role].get(parts[3], [])]}
            if method == "PUT":
                self.held.setdefault(role, {}).setdefault(parts[3], []).append(
                    body["catalogRole"]["name"])
                return 204, None
            if method == "DELETE":
                return (204, None) if self.held.pop(role, None) is not None else (404, None)
        if parts[0] == "principals" and method == "DELETE":
            if parts[1] in self.principals:
                self.principals.discard(parts[1])
                return 204, None
            return 404, None
        raise AssertionError((method, path))


def test_earlier_principals_hand_their_grants_to_the_current_ones(bootstrap):
    old = "nova"  # rebrand-r7c: keep, rebrand-r8a: keep, rebrand-r8: keep
    polaris = _Polaris({
        f"{old}_planner": {old: ["engine_plan"], "sales": ["engine_plan"]},
        f"{old}_writer": {old: ["engine_write"], "sales": ["engine_write"]},
        f"{old}_maintenance": {old: ["engine_maintain"]},
    })
    saved = {f"{old}_planner": "a:b", f"{old}_writer": "c:d", "lakespace_planner": "e:f"}
    saves = []
    bootstrap.replace_legacy_principals(polaris, "token", saved, lambda: saves.append(dict(saved)))
    assert polaris.held == {
        "lakespace_planner": {old: ["engine_plan"], "sales": ["engine_plan"]},
        "lakespace_writer": {old: ["engine_write"], "sales": ["engine_write"]},
        "lakespace_maintenance": {old: ["engine_maintain"]},
    }
    assert not polaris.principals
    assert saved == {"lakespace_planner": "e:f"} and saves[-1] == saved

    before = len(polaris.calls)
    bootstrap.replace_legacy_principals(polaris, "token", saved, saves.append)
    assert all(method in {"GET", "DELETE"} for method, _ in polaris.calls[before:])
    assert saves[-1] == saved


def test_without_a_scheduler_every_read_stays_on_the_gateway(bootstrap, monkeypatch) -> None:
    assert "distributed" not in _gateway_config(bootstrap, monkeypatch, {})


def test_a_scheduler_sends_the_lake_databases_reads_to_the_cluster(bootstrap, monkeypatch) -> None:
    config = _gateway_config(bootstrap, monkeypatch, {
        "LAKESPACE_ENGINE_SCHEDULER": "lakespace-worker-scheduler:50050",
        "LAKESPACE_ENGINE_CLUSTER_PARTITIONS": "8"})
    assert config["distributed"] == {
        "scheduler": "lakespace-worker-scheduler:50050", "partitions": 8, "databases": ["lake"]}


def test_workers_read_as_their_own_principals_under_the_gateways_profile(
        bootstrap, monkeypatch) -> None:
    monkeypatch.setenv("LAKE_BUCKET", "lakespace-lake")
    monkeypatch.delenv("LAKESPACE_ENGINE_DATABASE", raising=False)
    principals = {name: f"{name}-id:{name}-secret" for name in bootstrap.PRINCIPALS}
    configs = bootstrap.worker_configs(principals, "lakespace")
    scheduler, executor = configs["scheduler.json"], configs["executor.json"]
    assert scheduler["profiles"]["lake.lake"]["credential"] == principals["lakespace_planner"]
    assert executor["profiles"]["lake.lake"]["credential"] == principals["lakespace_executor"]
    assert executor["scheduler"] == "lakespace-worker-scheduler:50050"
    # An executor is reached by its container's name; credentials stay vended.
    assert "external_host" not in executor and "executor_id" not in executor
    for config in (scheduler, executor):
        storage = config["profiles"]["lake.lake"]["storage"]
        assert not {"s3.access-key-id", "s3.secret-access-key"} & set(storage)
    # The executor principal reads data and nothing else.
    assert bootstrap.PRINCIPALS["lakespace_executor"] == ("engine_scan", ["TABLE_READ_DATA"])
