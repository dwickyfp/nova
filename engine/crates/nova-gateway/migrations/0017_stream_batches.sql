-- Consuming DML on streams (grammar/pipelines.md §4, NSQL-STRM-002;
-- NOVA-CDC-002 §3): an INSERT that reads a stream moves the stream's
-- offset once its write is verified committed, and never on an aborted or
-- unknown write.
--
-- A consuming statement first claims one batch per stream it reads: the
-- range after the offset it read (`start_snapshot_id`, exclusive) through
-- `end_snapshot_id`, at the stream `revision` it read. One claimed batch
-- per stream at a time, so two statements never consume the same range.
-- The sink transaction's ID is recorded before the sink commit, and the
-- sink snapshot carries the batch IDs in its summary
-- (`nova.stream-batches`). After a committed write the offset moves to
-- `end_snapshot_id` (a compare-and-swap on the stream's revision) and the
-- batch is DONE in one transaction; an aborted write releases it
-- (ABORTED). A batch left CLAIMED by a crash or an unknown outcome is
-- resolved from its sink transaction by the next statement that claims the
-- stream: never replayed, never skipped. A consuming statement whose
-- query returns no rows moves the offset without a sink commit.
-- Read and written by the engine's application login only (default
-- privileges of the schema).
CREATE TABLE nova_engine.engine_stream_batches (
    batch_id          uuid        PRIMARY KEY,
    stream_id         uuid        NOT NULL
                                  REFERENCES nova_engine.engine_streams (stream_id) ON DELETE CASCADE,
    stream_revision   bigint      NOT NULL CHECK (stream_revision > 0),
    start_snapshot_id bigint,
    end_snapshot_id   bigint,
    sink_table_uuid   uuid        NOT NULL,
    sink_txn_id       text,
    state             text        NOT NULL CHECK (state IN ('CLAIMED', 'DONE', 'ABORTED')),
    claimed_by        text        NOT NULL,
    lease_until       timestamptz NOT NULL,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX engine_stream_batches_claimed
    ON nova_engine.engine_stream_batches (stream_id) WHERE state = 'CLAIMED';
CREATE INDEX engine_stream_batches_sink_txn
    ON nova_engine.engine_stream_batches (sink_txn_id) WHERE sink_txn_id IS NOT NULL;
