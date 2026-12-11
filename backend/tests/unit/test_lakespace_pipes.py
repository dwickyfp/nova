"""LakeSpace pipes: an engine message reaches the user without credentials or storage paths."""

from __future__ import annotations

from app.modules.pipes.runner import safe_message

SECRET = "SECRETKEY-do-not-leak-0123456789"
CREATE = (
    'CREATE PIPE sales.orders_pipe PROPERTIES ("AUTO_INGEST" = "TRUE", "POLL_INTERVAL" = "10", '
    '"BATCH_SIZE" = "1MB", "BATCH_FILES" = "2") AS INSERT INTO orders (id, name) '
    'SELECT $1, $2 FROM FILES("path" = "@landing/orders/*.parquet", "format" = "parquet")'
)


def test_engine_messages_carry_no_credentials_or_storage_paths():
    text = safe_message(f"read 's3://bucket/pfx/a.csv' 'aws.s3.secret_key'='{SECRET}'",
                        {"s3://bucket/pfx/": "@db.db.landing/"})
    assert SECRET not in text and "@db.db.landing/a.csv" in text and "s3://" not in text
