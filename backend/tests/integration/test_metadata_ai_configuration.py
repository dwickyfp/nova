"""AI configuration commits on its own on PG17 (LakeSpace serves the AI functions).

The gateway reads the selected model alias for every batch, so an alias,
provider or model change records no function definition, head or
``ai.function.reconcile`` job, and 0124 dropped the deferred check that
required one. The definition history tables keep their runtime guards.
"""

from __future__ import annotations

import json
from contextlib import asynccontextmanager
from dataclasses import replace

import pytest
import pytest_asyncio

from app.core.metadata_db import MetadataConflict, MetadataPermissionDenied
from app.core.metadata_migrations import migrate, revert
from app.modules.ai_ml.metadata_service import AIConfigurationService
from app.modules.ai_ml.repository import AIRegistryRepository
from app.modules.llm_functions.registrations import FunctionRegistrationRepository
from app.modules.llm_functions.repository import AliasDefinition, ModelAliasRepository
from tests.integration.test_metadata_admin_roles_any_case import _directory
from tests.integration.test_metadata_ai_registry import (
    model,
    provider,
    registry,  # noqa: F401
)
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg

MIGRATION = 124
NOTHING_RECORDED = {"definitions": 0, "heads": 0, "jobs": 0, "outbox": 0}


@pytest_asyncio.fixture
async def configuration(registry):  # noqa: F811
    @asynccontextmanager
    async def transaction(*args, **kwargs):
        async with registry(*args, **kwargs, publish_functions=False) as (_, connection):
            yield (
                AIConfigurationService(connection),
                FunctionRegistrationRepository(connection),
                connection,
            )

    async with transaction() as (service, _, _):
        await service.create_provider("provider-1", provider())
        await service.create_model("model-1", model())
    return transaction


def alias(**changes):
    return replace(AliasDefinition("Example", "complete", "provider-1", "model-1"), **changes)


async def create(configuration, identity="alias-1", **changes):
    async with configuration() as (service, _, _):
        return await service.create_alias(identity, alias(**changes))


async def counts(configuration):
    async with configuration(read_only=True) as (_, _, connection):
        cursor = await connection.execute(
            "SELECT (SELECT count(*) FROM lakespace_meta.ai_function_definitions) AS definitions, "
            "(SELECT count(*) FROM lakespace_meta.ai_function_heads) AS heads, "
            "(SELECT count(*) FROM lakespace_meta.job_queue) AS jobs, "
            "(SELECT count(*) FROM lakespace_meta.outbox_events) AS outbox"
        )
        return await cursor.fetchone()


async def alias_name(configuration, identity="alias-1"):
    async with configuration(read_only=True) as (_, _, connection):
        cursor = await connection.execute(
            "SELECT alias_name FROM lakespace_meta.config_model_aliases WHERE id=%s", (identity,)
        )
        row = await cursor.fetchone()
        return row["alias_name"] if row else None


async def test_an_alias_commits_without_a_definition_or_job(configuration):
    change = await create(
        configuration,
        default_params=json.dumps({"temperature": 0.25, "api_key": "synthetic-parameter-key"}),
    )
    assert change.registration_jobs == ()
    assert await alias_name(configuration) == "Example"
    assert await counts(configuration) == NOTHING_RECORDED


@pytest.mark.parametrize("target", ["alias", "provider", "model"])
async def test_configuration_changes_commit_without_a_registration_intent(configuration, target):
    await create(configuration)
    async with configuration() as (_, _, connection):
        if target == "alias":
            await ModelAliasRepository(connection).replace(
                "alias-1", alias(alias_name="Renamed"), expected_revision=1
            )
        elif target == "provider":
            await AIRegistryRepository(connection).replace_provider(
                "provider-1", replace(provider(), name="Renamed"), expected_revision=1
            )
        else:
            await AIRegistryRepository(connection).replace_model(
                "model-1", replace(model(), name="Renamed"), expected_revision=1
            )
    if target == "alias":
        assert await alias_name(configuration) == "Renamed"
    assert await counts(configuration) == NOTHING_RECORDED


async def test_default_move_and_deletion_commit(configuration):
    await create(configuration)
    async with configuration() as (service, _, _):
        moved = await service.replace_alias(
            "alias-1", alias(function_type="sentiment"), expected_revision=1
        )
        assert moved.registration_jobs == ()
        deleted = await service.delete_alias("alias-1", expected_revision=2)
        assert deleted.registration_jobs == ()
    assert await counts(configuration) == NOTHING_RECORDED


async def test_service_rollback_and_caught_stale_revision_keep_the_alias(configuration):
    await create(configuration)
    with pytest.raises(RuntimeError, match="abort service transaction"):
        async with configuration() as (service, _, _):
            await service.replace_alias("alias-1", alias(alias_name="Aborted"), expected_revision=1)
            raise RuntimeError("abort service transaction")
    async with configuration() as (service, _, _):
        with pytest.raises(MetadataConflict):
            await service.replace_alias("alias-1", alias(), expected_revision=2)
        await service.create_alias("alias-2", alias(is_default=False))
    assert await alias_name(configuration) == "Example"
    assert await alias_name(configuration, "alias-2") == "Example"


@pytest.mark.parametrize(
    "parameters",
    [
        {"temperature": "secret-canary"},
        {"temperature": 3},
        {"top_p": -1},
        {"max_tokens": 0},
        {"max_tokens": 1.5},
        {"timeout_ms": True},
    ],
)
async def test_invalid_engine_parameters_are_refused_before_storage(configuration, parameters):
    with pytest.raises(ValueError, match="Invalid function parameter") as error:
        await create(configuration, default_params=json.dumps(parameters))
    assert "secret-canary" not in str(error.value)
    assert await alias_name(configuration) is None


@pytest.mark.parametrize(
    "statement",
    [
        "UPDATE lakespace_meta.ai_function_definitions SET version=2",
        "DELETE FROM lakespace_meta.ai_function_definitions",
        "TRUNCATE lakespace_meta.ai_function_definitions CASCADE",
        "DELETE FROM lakespace_meta.ai_function_heads",
    ],
)
async def test_runtime_cannot_rewrite_definition_history(configuration, statement):
    await create(configuration)
    with pytest.raises(MetadataPermissionDenied):
        async with configuration() as (_, _, connection):
            await connection.execute(statement)


async def test_registration_repository_rejects_use_after_transaction(configuration):
    async with configuration(read_only=True) as (_, registrations, connection):
        assert await registrations.head("complete") is None
    with pytest.raises(ValueError, match="active metadata transaction"):
        await registrations.reconcile_changed()
    with pytest.raises(ValueError, match="active metadata transaction"):
        FunctionRegistrationRepository(connection)


async def _intent_triggers(admin):
    cursor = await admin.execute(
        "SELECT count(*) AS n FROM pg_trigger WHERE tgname IN ("
        "'ai_alias_configuration_complete','ai_provider_configuration_complete',"
        "'ai_model_configuration_complete')"
    )
    return (await cursor.fetchone())["n"]


async def test_the_migration_drops_the_intent_check_and_reverses(environment, tmp_path):  # noqa: F811
    directory = _directory(tmp_path, MIGRATION)
    await environment.bootstrap()
    migrator = environment.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="e" * 40, directory=directory)
    assert await _intent_triggers(environment.admin) == 0
    assert (await revert(migrator, version=MIGRATION, directory=directory)).schema_version == (
        MIGRATION - 1)
    assert await _intent_triggers(environment.admin) == 3
