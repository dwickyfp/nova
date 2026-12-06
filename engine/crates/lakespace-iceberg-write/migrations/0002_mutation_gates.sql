-- Per-table commit gate (NOVA-TXN-002 §3, §5; TX2-004/005). One row per
-- table. Each acquisition advances `epoch`; a coordinator may dispatch a
-- catalog commit only while its epoch is current and its lease is valid.
-- `dispatching_txn` is set before a commit is sent and cleared once its
-- outcome is known: while set, only that transaction's recovery may take the
-- gate, whatever the lease says.
CREATE TABLE nova_engine.mutation_gates (
    table_name       text        PRIMARY KEY,
    holder_txn       text        NOT NULL,
    epoch            bigint      NOT NULL CHECK (epoch > 0),
    lease_until      timestamptz NOT NULL,
    dispatching_txn  text,
    updated_at       timestamptz NOT NULL DEFAULT now()
);
