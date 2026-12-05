-- Object reservations precede catalog creation. Only a verified target UUID
-- and a published snapshot can make a materialization readable.
ALTER TABLE nova_engine.engine_objects DROP CONSTRAINT engine_objects_kind_check,
    ADD CONSTRAINT engine_objects_kind_check CHECK (kind IN ('table','view','schema','stream','task','dynamic_table'));

CREATE TABLE nova_engine.engine_dynamic_tables (
    object_id uuid PRIMARY KEY REFERENCES nova_engine.engine_objects(object_id) ON DELETE CASCADE,
    creator text NOT NULL CHECK (creator <> ''),
    run_role text NOT NULL CHECK (run_role <> ''),
    service_purpose text CHECK (service_purpose <> ''),
    definition text NOT NULL CHECK (definition <> ''),
    output_columns jsonb NOT NULL CHECK (jsonb_typeof(output_columns)='array'),
    target_template jsonb NOT NULL CHECK (jsonb_typeof(target_template)='object'),
    lifecycle text NOT NULL CHECK (lifecycle IN ('provisioning','active','reconciling','dropping')),
    target_uuid uuid UNIQUE,
    target_lag_seconds bigint CHECK (target_lag_seconds>0),
    requested_mode text NOT NULL CHECK (requested_mode IN ('auto','full','incremental')),
    chosen_mode text NOT NULL CHECK (chosen_mode IN ('full','incremental')),
    initialize text NOT NULL CHECK (initialize IN ('on_create','on_schedule')),
    suspended boolean NOT NULL DEFAULT false,
    next_check_at timestamptz,
    source_changed_at timestamptz,
    visible_snapshot bigint,
    published_at timestamptz,
    sla_breach_count bigint NOT NULL DEFAULT 0 CHECK (sla_breach_count>=0),
    CHECK (lifecycle <> 'active' OR target_uuid IS NOT NULL),
    CHECK (visible_snapshot IS NULL OR (target_uuid IS NOT NULL AND published_at IS NOT NULL))
);
CREATE INDEX engine_dynamic_tables_due ON nova_engine.engine_dynamic_tables(next_check_at)
    WHERE NOT suspended AND next_check_at IS NOT NULL;

CREATE TABLE nova_engine.engine_dynamic_sources (
    object_id uuid NOT NULL REFERENCES nova_engine.engine_dynamic_tables(object_id) ON DELETE CASCADE,
    written_name text NOT NULL,
    source_id uuid NOT NULL REFERENCES nova_engine.engine_objects(object_id),
    PRIMARY KEY(object_id,written_name),
    CHECK (source_id<>object_id)
);
CREATE INDEX engine_dynamic_sources_reverse ON nova_engine.engine_dynamic_sources(source_id);

-- The refresh occurrence identifies the writer's idempotency key. On restart,
-- reconcile that intent before another occurrence may replace the target.
CREATE TABLE nova_engine.engine_dynamic_refreshes (
    run_id uuid PRIMARY KEY,
    object_id uuid NOT NULL REFERENCES nova_engine.engine_dynamic_tables(object_id),
    definition_revision bigint NOT NULL,
    reason text NOT NULL CHECK (reason IN ('create','manual','lag','downstream')),
    requested_by text,
    owner_principal text NOT NULL,
    run_role text NOT NULL,
    policy_revision text NOT NULL,
    state text NOT NULL CHECK (state IN ('pending','running','reconciling','succeeded','failed','cancelled','up_to_date')),
    fence bigint NOT NULL DEFAULT 0,
    lease_until timestamptz,
    source_snapshots jsonb CHECK (jsonb_typeof(source_snapshots)='object'),
    target_uuid uuid,
    expected_snapshot bigint,
    target_schema_id integer,
    write_txn_id text,
    published_snapshot bigint,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    started_at timestamptz,
    finished_at timestamptz,
    error_code text,
    CHECK ((state='running')=(lease_until IS NOT NULL)),
    CHECK ((state IN ('succeeded','failed','cancelled','up_to_date'))=(finished_at IS NOT NULL)),
    CHECK (state<>'succeeded' OR (source_snapshots IS NOT NULL AND published_snapshot IS NOT NULL))
);
CREATE UNIQUE INDEX engine_dynamic_refresh_open ON nova_engine.engine_dynamic_refreshes(object_id)
    WHERE state IN ('pending','running','reconciling');

-- A downstream occurrence waits for the exact refresh it requested upstream.
CREATE TABLE nova_engine.engine_dynamic_waits (
    run_id uuid NOT NULL REFERENCES nova_engine.engine_dynamic_refreshes(run_id) ON DELETE CASCADE,
    source_object_id uuid NOT NULL REFERENCES nova_engine.engine_dynamic_tables(object_id),
    source_run_id uuid NOT NULL REFERENCES nova_engine.engine_dynamic_refreshes(run_id),
    PRIMARY KEY(run_id,source_object_id),
    CHECK(run_id<>source_run_id)
);
