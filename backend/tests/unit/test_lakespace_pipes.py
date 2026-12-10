"""LakeSpace pipes: statement decoding, planning, batching, labels and the worker's run.

The run is exercised against an in-memory ledger that keeps the PostgreSQL
lifecycle rules (UNLOADED -> LOADING -> FINISHED | ERROR | UNLOADED) and a fake
engine that remembers committed labels, as StarRocks does.
"""

from __future__ import annotations

import asyncio

import pytest

from app.modules.pipes import runner as runner_module
from app.modules.pipes.runner import EngineFailure, classify, safe_message
from tests.unit.single_engine import starrocks_path

SECRET = "SECRETKEY-do-not-leak-0123456789"
CREATE = (
    'CREATE PIPE sales.orders_pipe PROPERTIES ("AUTO_INGEST" = "TRUE", "POLL_INTERVAL" = "10", '
    '"BATCH_SIZE" = "1MB", "BATCH_FILES" = "2") AS INSERT INTO orders (id, name) '
    'SELECT $1, $2 FROM FILES("path" = "@landing/orders/*.parquet", "format" = "parquet")'
)


def test_engine_errors_are_classified():
    from asyncmy.errors import OperationalError, ProgrammingError

    assert classify(ProgrammingError(1064, "fail to begin transaction. Label [x] has already "
                                           "been used.")).kind == "duplicate_label"
    assert classify(ProgrammingError(1227, "Access denied; you need INSERT")).kind == "access"
    assert classify(ProgrammingError(1064, "Insert has filtered data")).kind == "data"
    assert classify(OperationalError(2013, "Lost connection")).kind == "unknown"
    assert classify(TimeoutError()).kind == "unknown"
    text = safe_message(f"read 's3://bucket/pfx/a.csv' 'aws.s3.secret_key'='{SECRET}'",
                        {"s3://bucket/pfx/": "@db.db.landing/"})
    assert SECRET not in text and "@db.db.landing/a.csv" in text and "s3://" not in text


@starrocks_path
def test_engine_failures_can_be_raised_from_a_cause():
    """The real engine path raises ``classify(exc) from None``."""
    from asyncmy.errors import ProgrammingError

    class Cursor:
        rowcount = 0

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def execute(self, sql):
            raise ProgrammingError(1064, "Insert has filtered data, tracking sql = ...")

    class Connection:
        def cursor(self):
            return Cursor()

    engine = runner_module.OwnerEngine(Connection(), 5)
    with pytest.raises(EngineFailure) as raised:
        asyncio.run(engine.insert("INSERT INTO t WITH LABEL l SELECT 1"))
    assert raised.value.kind == "data" and "filtered data" in raised.value.message
