"""A fresh install's first metadata epoch on PG17 (owner decision 2026-12-07).

`initialize-epoch` publishes the deployment's configured epoch and opens
writes in one journalled step, only on a store that was never frozen,
published or imported into; any other store refuses it, and the journal's
check refuses a row that would publish without opening writes."""

from __future__ import annotations

from uuid import uuid4

import psycopg
import pytest

from app.core.metadata_cutover import (
    OperatorRequest,
    decide_freeze,
    decide_initialize,
    execute,
    status,
)
from app.core.metadata_migrations import migrate
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg
OPERATOR = OperatorRequest("fresh-install-test", "First start", "e" * 40)


async def installed(environment):  # noqa: F811
    await environment.bootstrap()
    config = environment.role_config("lakespace_meta_migrator")
    await migrate(config, app_version=OPERATOR.app_version)
    return config


async def test_a_fresh_store_publishes_the_configured_epoch_and_opens_writes(
    environment,  # noqa: F811
):
    config = await installed(environment)
    epoch = uuid4()
    first = await execute(config, "initialize_epoch", OPERATOR,
                          lambda state: decide_initialize(state, epoch))
    assert first.committed, first.refusal
    assert first.state["metadata_epoch"] == str(epoch) and first.state["maintenance"] is False
    current = await status(config)
    assert (current["metadata_epoch"], current["maintenance"]) == (str(epoch), False)
    assert current["operations"][0]["operation"] == "initialize_epoch"

    # A rerun is refused and journalled; the epoch stays.
    again = await execute(config, "initialize_epoch", OPERATOR,
                          lambda state: decide_initialize(state, uuid4()))
    assert (again.committed, again.refusal) == (False, "epoch_already_published")
    current = await status(config)
    assert current["metadata_epoch"] == str(epoch)
    assert [op["outcome"] for op in current["operations"][:2]] == ["refused", "committed"]


async def test_a_store_that_was_frozen_is_not_fresh(environment):  # noqa: F811
    config = await installed(environment)
    assert (await execute(config, "freeze", OPERATOR, decide_freeze)).committed
    refused = await execute(config, "initialize_epoch", OPERATOR,
                            lambda state: decide_initialize(state, uuid4()))
    assert (refused.committed, refused.refusal) == (False, "store_not_fresh")
    assert (await status(config))["metadata_epoch"] is None


async def test_the_journal_refuses_an_initialization_that_keeps_maintenance(
    environment,  # noqa: F811
):
    config = await installed(environment)
    async with await psycopg.AsyncConnection.connect(config.dsn) as conn:
        await conn.execute("SET ROLE lakespace_meta_owner")
        with pytest.raises(psycopg.errors.CheckViolation):
            await conn.execute(
                "INSERT INTO lakespace_meta.cutover_operations (operation_id, operation, "
                "outcome, operator, reason, app_version, schema_version, epoch_after, "
                "maintenance_before, maintenance_after) "
                "VALUES (%s,'initialize_epoch','committed','x','y',%s,1,%s,true,true)",
                (uuid4(), "e" * 40, uuid4()),
            )
