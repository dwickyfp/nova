"""Stage file operations resolve the stage's own connection, fail closed (NOVA-67).

A credential-resolution path must use the stage's ``secret_ref``, never the
inline ``lakespace.yaml`` value or the workspace default, and a resolution error
must not escape unredacted. Each test drives the real code path with a stubbed
provider. Values are placeholders; the provider is always a mock.
"""

from __future__ import annotations

import pytest

from app.core.config import get_storage_connection
from app.storage import secrets as secrets_module
from app.storage.secrets import SecretResolutionError, clear_secret_cache

INLINE_ACCESS = "INLINE_DEFAULT_ACCESS_PLACEHOLDER"
INLINE_SECRET = "INLINE_DEFAULT_SECRET_PLACEHOLDER"


@pytest.fixture(autouse=True)
def _clean():
    clear_secret_cache()
    secrets_module.drain_secret_resolution_facts()
    yield
    clear_secret_cache()
    secrets_module.drain_secret_resolution_facts()


# ── NOVA-67: stage file operations ──────────────────────────────────────────


class TestStageFileOpsUseTheStageConnection:
    """NOVA-67: file ops resolve the stage's own connection, not the default."""

    def test_s3_client_for_stage_uses_the_stage_connection(self, monkeypatch):
        from app.modules.stages.service import StageService

        seen: list[str | None] = []

        def fake_resolve(name=None):
            seen.append(name)
            if name == "backup":
                return ("BACKUP_ACCESS", "BACKUP_SECRET")
            return (INLINE_ACCESS, INLINE_SECRET)

        monkeypatch.setattr("app.modules.stages.service.resolve_storage_credentials", fake_resolve)
        monkeypatch.setattr(
            "app.modules.stages.service.boto3.client",
            lambda *a, **kw: {"client": True},
        )

        stage = {
            "storage_connection": "backup",
            "base_prefix": "x",
            "database_name": "db",
            "schema_name": "sch",
            "name": "s",
        }
        _client, bucket = StageService._s3_client_for_stage(stage)

        assert seen == ["backup"], "file op resolved the wrong connection"
        # The backup connection's own bucket is used, not settings.S3_BUCKET.
        assert bucket == get_storage_connection("backup").bucket

    def test_s3_client_for_stage_fails_closed_on_provider_error(self, monkeypatch):
        from app.modules.stages.service import StageService

        def explode(name=None):
            raise SecretResolutionError("provider down")

        monkeypatch.setattr("app.modules.stages.service.resolve_storage_credentials", explode)
        monkeypatch.setattr(
            "app.modules.stages.service.boto3.client",
            lambda *a, **kw: {"client": True},
        )

        stage = {"storage_connection": "backup", "base_prefix": "x"}
        with pytest.raises(SecretResolutionError):
            StageService._s3_client_for_stage(stage)

    def test_file_op_passes_the_stage_connection_through(self, monkeypatch):
        """``list_files`` must route the stage's connection to the client."""
        import asyncio

        from app.modules.stages.service import StageService

        svc = StageService()
        seen: list[str | None] = []

        async def fake_get_stage(stage_id):
            return {
                "storage_connection": "backup",
                "base_prefix": "x",
                "database_name": "db",
                "schema_name": "sch",
                "name": "s",
            }

        def fake_client_for_stage(stage):
            seen.append(stage.get("storage_connection"))
            return _FakeS3(), "backup-bucket"

        monkeypatch.setattr(svc, "get_stage", fake_get_stage)
        monkeypatch.setattr(svc, "_s3_client_for_stage", fake_client_for_stage)

        asyncio.run(svc.list_files(asyncio.run(fake_get_stage("id"))))

        assert seen == ["backup"]


class _FakeS3:
    def get_paginator(self, name):
        class P:
            def paginate(self, **kwargs):
                return []

        return P()
