"""Unit tests for @stage SQL dialect — parser, translator, injector."""


from app.modules.query.dialect.injector import get_credential_params

# --- Injector Tests ---


class TestInjector:
    def test_get_s3_credentials(self):
        creds = get_credential_params("s3")
        # Should have access_key and secret_key from settings
        assert "aws.s3.access_key" in creds
        assert "aws.s3.secret_key" in creds

    def test_get_unknown_type_returns_empty(self):
        creds = get_credential_params("unknown")
        assert creds == {}
