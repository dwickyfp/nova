-- Reader snapshot pins (Storage Safety spec: reader acquisition; SAFE-001).
-- A query pins the snapshot it reads before it exposes scan tasks; snapshot
-- expiry computes its protected set from the ACTIVE pins. Pin admission and
-- expiry admission serialize on the table's row in `snapshot_pin_gates`:
-- `expiring_snapshots` blocks new pins while an expiry is deciding,
-- `expired_snapshots` blocks them for good. A pin whose heartbeat lapsed
-- stays protective (its owner is suspect, not gone) until it is released or
-- an operator reclaims it after fencing the owner.
CREATE TABLE nova_engine.snapshot_pin_gates (
    table_name          text        PRIMARY KEY,
    generation          bigint      NOT NULL DEFAULT 0,
    expiring_snapshots  bigint[]    NOT NULL DEFAULT '{}',
    expired_snapshots   bigint[]    NOT NULL DEFAULT '{}',
    updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE nova_engine.snapshot_pins (
    pin_id             text        PRIMARY KEY,
    table_name         text        NOT NULL,
    table_uuid         text        NOT NULL,
    snapshot_id        bigint      NOT NULL,
    metadata_location  text        NOT NULL,
    owner_id           text        NOT NULL,
    generation         bigint      NOT NULL,
    state              text        NOT NULL CHECK (state IN ('ACTIVE', 'RELEASED', 'RECLAIMED')),
    expires_at         timestamptz NOT NULL,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX snapshot_pins_active ON nova_engine.snapshot_pins (table_name, snapshot_id)
    WHERE state = 'ACTIVE';
