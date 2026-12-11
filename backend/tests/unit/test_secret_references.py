"""Unit tests for external secret references on storage connections (NOVA-58).

A storage connection may carry ``secret_ref`` instead of inline credentials.
These tests pin the contract that decision established:

* reference-only — nothing but the reference is ever persisted,
* fail-closed — a provider failure raises, it never falls back to the inline
  ``lakespace.yaml`` value,
* no stale cache — a failed fetch is not served from a prior success,
* redacted failures — a resolved value never reaches an exception message, an
  audit row, an API response or a log line.

Every secret here is a placeholder (``AKIA...EXAMPLE``-style) chosen so a leak
would be obvious; none is a real credential. The provider is always a mock —
there is no live AWS call in CI.
"""

from __future__ import annotations

import json
import logging
from dataclasses import replace

import pytest

from app.core.config import StorageConnectionConfig
from app.modules.query.dialect import injector
from app.storage import secrets as secrets_module
from app.storage.secrets import (
    AwsSecretsManagerProvider,
    SecretResolutionError,
    _parse_secret_payload,
    _split_scheme,
    clear_secret_cache,
    resolve_secret_reference,
)

ACCESS_KEY = "AKIAIOSFODNN7EXAMPLE"
SECRET_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"

REF = "arn:aws:secretsmanager:us-east-1:123456789012:secret:lakespace/s3-prod"


class FakeProvider:
    """In-memory ``SecretProvider``. Records calls; does not touch the network."""

    name = "fake"

    def __init__(self, value=None, error: Exception | None = None):
        self.value = value
        self.error = error
        self.calls: list[str] = []

    def fetch(self, reference: str):
        self.calls.append(reference)
        if self.error is not None:
            raise self.error
        assert self.value is not None
        return self.value


@pytest.fixture(autouse=True)
def _no_cache_leak_between_tests():
    clear_secret_cache()
    secrets_module.drain_secret_resolution_facts()
    yield
    clear_secret_cache()
    secrets_module.drain_secret_resolution_facts()


class TestParseSecretPayload:
    """Accepted payload shapes, and what a bad one must not do."""

    def test_json_object_parsed(self):
        value = _parse_secret_payload(
            json.dumps({"access_key": ACCESS_KEY, "secret_key": SECRET_KEY}),
            provider="aws",
            reference=REF,
        )
        assert value.access_key == ACCESS_KEY
        assert value.secret_key == SECRET_KEY

    def test_json_aliases_accepted(self):
        value = _parse_secret_payload(
            json.dumps({"access_key_id": ACCESS_KEY, "secret_key_id": SECRET_KEY}),
            provider="aws",
            reference=REF,
        )
        assert (value.access_key, value.secret_key) == (ACCESS_KEY, SECRET_KEY)

    def test_json_session_token_read(self):
        value = _parse_secret_payload(
            json.dumps(
                {
                    "access_key": ACCESS_KEY,
                    "secret_key": SECRET_KEY,
                    "session_token": "TOKEN_PLACEHOLDER",
                }
            ),
            provider="aws",
            reference=REF,
        )
        assert value.session_token == "TOKEN_PLACEHOLDER"

    def test_plain_access_colon_secret_parsed(self):
        value = _parse_secret_payload(
            f"{ACCESS_KEY}:{SECRET_KEY}", provider="aws", reference=REF
        )
        assert (value.access_key, value.secret_key) == (ACCESS_KEY, SECRET_KEY)

    def test_json_missing_secret_fails_closed(self):
        with pytest.raises(SecretResolutionError):
            _parse_secret_payload(
                json.dumps({"access_key": ACCESS_KEY}), provider="aws", reference=REF
            )

    def test_json_unparseable_fails_closed(self):
        with pytest.raises(SecretResolutionError):
            _parse_secret_payload(
                "{not json", provider="aws", reference=REF
            )

    def test_unrecognised_payload_fails_closed(self):
        with pytest.raises(SecretResolutionError):
            _parse_secret_payload(
                "a single opaque blob", provider="aws", reference=REF
            )

    @pytest.mark.parametrize(
        "payload",
        [
            json.dumps({"access_key": ACCESS_KEY}),  # no secret
            "{not json",
            "opaque",
        ],
    )
    def test_error_message_never_carries_the_payload(self, payload):
        """A malformed payload must not be echoed into the error message."""
        with pytest.raises(SecretResolutionError) as excinfo:
            _parse_secret_payload(payload, provider="aws", reference=REF)
        assert ACCESS_KEY not in str(excinfo.value)


class TestSplitScheme:
    def test_bare_arn_has_no_scheme(self):
        assert _split_scheme(REF) == (None, REF)

    def test_scheme_is_split(self):
        assert _split_scheme("aws://lakespace/s3") == ("aws", "lakespace/s3")

    def test_bare_name_has_no_scheme(self):
        assert _split_scheme("lakespace/s3") == (None, "lakespace/s3")


class TestResolveSecretReference:
    def test_resolves_through_the_mock_provider(self):
        from app.storage.secrets import SecretValue

        provider = FakeProvider(SecretValue(ACCESS_KEY, SECRET_KEY))
        value = resolve_secret_reference(
            REF, providers={"aws": provider}, use_cache=False
        )
        assert (value.access_key, value.secret_key) == (ACCESS_KEY, SECRET_KEY)
        assert provider.calls == [REF]

    def test_scheme_prefix_stripped_before_fetch(self):
        from app.storage.secrets import SecretValue

        provider = FakeProvider(SecretValue(ACCESS_KEY, SECRET_KEY))
        resolve_secret_reference(
            "aws://lakespace/s3", providers={"aws": provider}, use_cache=False
        )
        assert provider.calls == ["lakespace/s3"]

    def test_provider_error_is_wrapped(self):
        provider = FakeProvider(error=RuntimeError("AccessDenied"))
        with pytest.raises(SecretResolutionError):
            resolve_secret_reference(REF, providers={"aws": provider}, use_cache=False)

    def test_unknown_scheme_fails_closed(self):
        with pytest.raises(SecretResolutionError):
            resolve_secret_reference(
                "vault://secret/x", providers={"aws": FakeProvider()}, use_cache=False
            )

    def test_cache_serves_the_second_call(self):
        from app.storage.secrets import SecretValue

        provider = FakeProvider(SecretValue(ACCESS_KEY, SECRET_KEY))
        registry = {"aws": provider}
        resolve_secret_reference(REF, providers=registry)
        resolve_secret_reference(REF, providers=registry)
        assert provider.calls == [REF]

    def test_failure_is_not_cached(self):
        """A failed fetch must retry, not be masked by an earlier success."""
        from app.storage.secrets import SecretValue

        provider = FakeProvider(SecretValue(ACCESS_KEY, SECRET_KEY))
        registry = {"aws": provider}
        resolve_secret_reference(REF, providers=registry)

        # Now the provider starts failing; the cached value must not survive
        # an explicit uncached call, and the failure must surface.
        failing = FakeProvider(error=RuntimeError("timeout"))
        with pytest.raises(SecretResolutionError):
            resolve_secret_reference(REF, providers={"aws": failing}, use_cache=False)
        assert failing.calls == [REF]


class TestAwsSecretsManagerProvider:
    """The adapter's own payload handling, with a fake boto3 client."""

    class _Client:
        def __init__(self, response=None, error: Exception | None = None):
            self.response = response or {}
            self.error = error

        def get_secret_value(self, SecretId):
            if self.error is not None:
                raise self.error
            return self.response

    def test_json_secret_string_resolved(self):
        provider = AwsSecretsManagerProvider()
        provider._client = self._Client(
            {"SecretString": json.dumps({"access_key": ACCESS_KEY, "secret_key": SECRET_KEY})}
        )
        value = provider.fetch(REF)
        assert (value.access_key, value.secret_key) == (ACCESS_KEY, SECRET_KEY)

    def test_binary_secret_fails_closed(self):
        provider = AwsSecretsManagerProvider()
        provider._client = self._Client({"SecretBinary": b"\x00\x01"})
        with pytest.raises(SecretResolutionError):
            provider.fetch(REF)

    def test_client_error_wrapped_without_leaking(self):
        provider = AwsSecretsManagerProvider()
        provider._client = self._Client(error=RuntimeError("boom AKIAIOSFODNN7EXAMPLE"))
        with pytest.raises(SecretResolutionError) as excinfo:
            provider.fetch(REF)
        # The adapter reports the exception *type*, not its message, so an SDK
        # error that echoes a credential cannot leak through this path.
        assert ACCESS_KEY not in str(excinfo.value)

    def test_lazy_client_does_no_io_on_construction(self):
        provider = AwsSecretsManagerProvider()
        assert provider._client is None


class TestInjectorUsesProviderWhenReferenceConfigured:
    """The @stage / FILES() path resolves references through the provider."""

    @staticmethod
    def _conn(secret_ref: str = "") -> StorageConnectionConfig:
        return StorageConnectionConfig(
            name="production",
            type="s3",
            endpoint="http://minio:9000",
            bucket="b",
            access_key="INLINE_PLACEHOLDER_A",
            secret_key="INLINE_PLACEHOLDER_B",
            secret_ref=secret_ref,
        )

    def test_reference_takes_precedence_over_inline_values(self, monkeypatch):
        from app.storage.secrets import SecretValue

        provider = FakeProvider(SecretValue(ACCESS_KEY, SECRET_KEY))
        monkeypatch.setattr(
            injector, "get_storage_connection", lambda name: self._conn(REF)
        )
        monkeypatch.setattr(
            injector, "resolve_secret_reference", lambda ref: provider.fetch(ref)
        )
        assert injector.resolve_storage_credentials("production") == (
            ACCESS_KEY,
            SECRET_KEY,
        )

    def test_no_reference_uses_inline_values_unchanged(self, monkeypatch):
        monkeypatch.setattr(
            injector, "get_storage_connection", lambda name: self._conn("")
        )
        assert injector.resolve_storage_credentials("production") == (
            "INLINE_PLACEHOLDER_A",
            "INLINE_PLACEHOLDER_B",
        )

    def test_provider_failure_never_falls_back_to_inline(self, monkeypatch):
        """Acceptance 4: fail-closed, no lakespace.yaml credential as a substitute."""
        provider = FakeProvider(error=RuntimeError("AccessDenied"))
        monkeypatch.setattr(
            injector, "get_storage_connection", lambda name: self._conn(REF)
        )
        # Exercise the *real* resolver with a mock provider registry, so the
        # wrapping of an arbitrary provider failure is under test too.
        monkeypatch.setattr(
            injector,
            "resolve_secret_reference",
            lambda ref: secrets_module.resolve_secret_reference(
                ref, providers={"aws": provider}, use_cache=False
            ),
        )
        with pytest.raises(SecretResolutionError) as excinfo:
            injector.resolve_storage_credentials("production")
        assert "INLINE_PLACEHOLDER_A" not in str(excinfo.value)
        assert "INLINE_PLACEHOLDER_B" not in str(excinfo.value)

    def test_get_credential_params_uses_resolved_secret(self, monkeypatch):
        from app.storage.secrets import SecretValue

        provider = FakeProvider(SecretValue(ACCESS_KEY, SECRET_KEY))
        monkeypatch.setattr(
            injector, "get_storage_connection", lambda name: self._conn(REF)
        )
        monkeypatch.setattr(
            injector, "resolve_secret_reference", lambda ref: provider.fetch(ref)
        )
        params = injector.get_credential_params("s3", "production")
        assert params["aws.s3.access_key"] == ACCESS_KEY
        assert params["aws.s3.secret_key"] == SECRET_KEY


class TestRedactionOfResolvedSecret:
    """Acceptance 5: a resolved value never reaches an outbound surface."""

    PLACEHOLDER = "AKIA_SECRET_REF_PLACEHOLDER"

    def test_sql_injected_with_secret_is_redacted(self):
        from app.common.sql_guard import redact_sql_credentials

        sql = (
            "SELECT * FROM FILES('path'='s3://b/k', 'format'='csv', "
            f"'aws.s3.access_key'='{self.PLACEHOLDER}', "
            f"'aws.s3.secret_key'='{self.PLACEHOLDER}_SECRET')"
        )
        out = redact_sql_credentials(sql)
        assert self.PLACEHOLDER not in out

    def test_unredactable_secret_fails_closed(self):
        from app.common.sql_guard import (
            CredentialsRedactionError,
            redact_sql_credentials,
        )

        with pytest.raises(CredentialsRedactionError):
            redact_sql_credentials(
                f"FILES('aws.s3.secret_key'='{self.PLACEHOLDER}"
            )

    def test_sanitizing_response_drops_a_leaked_secret(self):
        from app.modules.query.router import SanitizingJSONResponse

        payload = {"sql": f"FILES('aws.s3.secret_key'='{self.PLACEHOLDER}_LEAK')"}
        body = SanitizingJSONResponse(payload).render(payload).decode()
        assert f"{self.PLACEHOLDER}_LEAK" not in body

    def test_lakespace_exception_handler_redacts_resolved_secret(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        from app.core.exceptions import StarRocksError, register_exception_handlers

        app = FastAPI()
        register_exception_handlers(app)

        @app.get("/__boom")
        async def _boom():
            raise StarRocksError(
                f"engine rejected FILES('aws.s3.secret_key'='{self.PLACEHOLDER}')"
            )

        with TestClient(app, raise_server_exceptions=False) as client:
            resp = client.get("/__boom")
        assert self.PLACEHOLDER not in resp.text


class TestAuditRecordsFactNotValue:
    """Acceptance 6: audit carries provider + reference; never a value."""

    def test_successful_resolution_records_a_fact(self):
        from app.storage.secrets import SecretValue

        provider = FakeProvider(SecretValue(ACCESS_KEY, SECRET_KEY))
        resolve_secret_reference(REF, providers={"aws": provider}, use_cache=False)
        facts = secrets_module.drain_secret_resolution_facts()
        assert len(facts) == 1
        assert facts[0].reference == REF
        assert facts[0].succeeded is True
        assert ACCESS_KEY not in str(facts[0])
        assert SECRET_KEY not in str(facts[0])

    def test_failed_resolution_records_a_fact(self):
        provider = FakeProvider(error=RuntimeError("AccessDenied"))
        with pytest.raises(SecretResolutionError):
            resolve_secret_reference(REF, providers={"aws": provider}, use_cache=False)
        facts = secrets_module.drain_secret_resolution_facts()
        assert len(facts) == 1
        assert facts[0].reference == REF
        assert facts[0].succeeded is False
        assert ACCESS_KEY not in str(facts[0])

    def test_drain_is_idempotent(self):
        from app.storage.secrets import SecretValue

        provider = FakeProvider(SecretValue(ACCESS_KEY, SECRET_KEY))
        resolve_secret_reference(REF, providers={"aws": provider}, use_cache=False)
        secrets_module.drain_secret_resolution_facts()
        assert secrets_module.drain_secret_resolution_facts() == []

    async def test_query_service_writes_an_audit_row_per_fact(
        self, monkeypatch
    ):
        """The query service persists the fact — reference only, no value."""
        from app.modules.query import service as service_module

        recorded: list[dict] = []

        async def fake_write_audit_log(**kwargs):
            recorded.append(kwargs)
            return "qid"

        monkeypatch.setattr(service_module, "write_audit_log", fake_write_audit_log)

        from app.storage.secrets import SecretValue

        provider = FakeProvider(SecretValue(ACCESS_KEY, SECRET_KEY))
        resolve_secret_reference(REF, providers={"aws": provider}, use_cache=False)

        svc = service_module.QueryService()
        await svc._audit_secret_resolutions(username="analyst")

        assert len(recorded) == 1
        row = recorded[0]
        assert row["event_type"] == "secret_fetch"
        assert row["object_type"] == "secret_reference"
        assert row["object_name"] == REF
        assert row["status"] == "SUCCESS"
        assert ACCESS_KEY not in str(row)
        assert SECRET_KEY not in str(row)


class TestDefaultPathIsUnchanged:
    """Acceptance 7: the lakespace.yaml-only path behaves exactly as before."""

    def test_connection_without_reference_reads_inline(self, monkeypatch):
        conn = StorageConnectionConfig(
            name="production",
            type="minio",
            endpoint="http://minio:9000",
            bucket="b",
            access_key="cfg-access",
            secret_key="cfg-secret",
        )
        monkeypatch.setattr(injector, "get_storage_connection", lambda name: conn)
        assert injector.resolve_storage_credentials("production") == (
            "cfg-access",
            "cfg-secret",
        )

    def test_unconfigured_credentials_still_fail_closed(self, monkeypatch):
        conn = StorageConnectionConfig(
            name="production",
            type="minio",
            endpoint="http://minio:9000",
            bucket="b",
            access_key="",
            secret_key="",
        )
        monkeypatch.setattr(injector, "get_storage_connection", lambda name: conn)
        assert injector.get_credential_params("s3") == {}

    def test_no_aws_call_when_no_reference_is_configured(self, monkeypatch):
        """A connection without secret_ref must never touch a provider."""

        def explode(*args, **kwargs):
            raise AssertionError("provider must not be called without a reference")

        monkeypatch.setattr(injector, "resolve_secret_reference", explode)
        conn = StorageConnectionConfig(
            name="production",
            type="s3",
            endpoint="",
            bucket="b",
            access_key="cfg-access",
            secret_key="cfg-secret",
        )
        monkeypatch.setattr(injector, "get_storage_connection", lambda name: conn)
        assert injector.resolve_storage_credentials("production") == (
            "cfg-access",
            "cfg-secret",
        )


class TestLoggingDoesNotLeak:
    """A resolved secret must not appear in log output."""

    def test_provider_failure_log_has_no_value(self, caplog):
        from app.storage.secrets import SecretValue

        provider = FakeProvider(SecretValue(ACCESS_KEY, SECRET_KEY))
        # Force a failure *after* a success so a naive cache implementation
        # would have the value in hand.
        resolve_secret_reference(REF, providers={"aws": provider})
        failing = FakeProvider(error=RuntimeError("denied"))
        with caplog.at_level(logging.DEBUG), pytest.raises(SecretResolutionError):
            resolve_secret_reference(
                REF, providers={"aws": failing}, use_cache=False
            )
        assert ACCESS_KEY not in caplog.text
        assert SECRET_KEY not in caplog.text


class TestConfigParsing:
    """``secret_ref`` loads from lakespace.yaml; absent means empty."""

    def test_secret_ref_defaults_empty(self):
        conn = StorageConnectionConfig(
            name="x", type="s3", endpoint="", bucket="b", access_key="a", secret_key="s"
        )
        assert conn.secret_ref == ""

    def test_replace_preserves_reference(self):
        conn = StorageConnectionConfig(
            name="x", type="s3", endpoint="", bucket="b", access_key="a",
            secret_key="s", secret_ref=REF,
        )
        assert replace(conn).secret_ref == REF

    def test_load_reads_secret_ref_from_yaml(self, monkeypatch, tmp_path):
        import yaml

        from app.core import config as config_module

        lakespace = tmp_path / "lakespace.yaml"
        lakespace.write_text(
            yaml.safe_dump(
                {
                    "storage": {
                        "connections": {
                            "aws_prod": {
                                "type": "s3",
                                "bucket": "b",
                                "secret_ref": REF,
                            }
                        }
                    }
                }
            )
        )
        monkeypatch.setattr(config_module.settings, "LAKESPACE_CONFIG_PATH", str(lakespace))
        config_module.load_lakespace_app_config.cache_clear()
        try:
            loaded = config_module.load_lakespace_app_config()
            assert loaded.storage_connections["aws_prod"].secret_ref == REF
        finally:
            config_module.load_lakespace_app_config.cache_clear()


def test_secret_value_not_in_lakespace_system_reference_tuple():
    """Acceptance 8: only the reference — never a value — is a persisted token."""
    conn = StorageConnectionConfig(
        name="x", type="s3", endpoint="", bucket="b", access_key="a",
        secret_key="s", secret_ref=REF,
    )
    # The persisted form is the reference; the dataclass holds no resolved value.
    assert REF in str(conn)
    assert ACCESS_KEY not in str(conn)
