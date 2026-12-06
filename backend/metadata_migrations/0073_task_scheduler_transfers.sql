-- Task scheduler ownership at W5 (W5_CUTOVER_PLAN R7, decided 2026-12-06).
--
-- The gateway takes complete SQL-only task graphs and standalone SQL tasks.
-- One row per transferred app task records that transfer: which scheduler
-- owns the task now, the watermark each side starts after, and the
-- pinned execution identity. The row is the fence: the app scheduler does
-- not plan, and the app refuses a manual run of, a task whose row says the
-- gateway owns it.
--
-- * Written only by the cutover operator through the metadata migrator, in
--   maintenance (the freeze of W5 step 2 or a rollback freeze), like every
--   other import into the task tables. Workloads read it.
-- * `pg_watermark` is the app scheduler's last reserved occurrence of the
--   graph root (scheduled_occurrences), or the root's creation when it never
--   ran; the gateway resumes strictly after it (ALTER TASK ... RESUME AFTER).
-- * On rollback `native_watermark` is the gateway's last scheduled
--   occurrence (SHOW TASKS last_scheduled_at). The app scheduler then
--   records `coalesced_due` at most once, the first time after the native
--   watermark when one fell inside the rollback window, and schedules
--   strictly after `resume_floor`, the last schedule time at the rollback.
-- * Reapplying a completed transfer keeps its row, identity and watermark:
--   the operator's tool compares and never rewrites a recorded watermark.
--
-- Reversal: rollback/0073_task_scheduler_transfers.sql (metadata migrator --revert 73).
CREATE TABLE nova_meta.config_task_transfers (
    task_id varchar(64) PRIMARY KEY CHECK (task_id <> '')
        REFERENCES nova_meta.config_tasks (id),
    graph_id varchar(64) NOT NULL CHECK (graph_id <> ''),
    root_task_id varchar(64) NOT NULL CHECK (root_task_id <> ''),
    gateway_task text NOT NULL CHECK (gateway_task <> ''),
    owner_scheduler text NOT NULL CHECK (owner_scheduler IN ('gateway','pg')),
    state text NOT NULL CHECK (state IN ('fenced','applied','resumed','rolled_back')),
    execution_user varchar(128) NOT NULL CHECK (execution_user <> ''),
    execution_role varchar(128) NOT NULL CHECK (execution_role <> ''),
    creator varchar(128),
    cadence_change text CHECK (cadence_change IN ('catch_up_to_coalesce')),
    pg_watermark timestamptz,
    native_watermark timestamptz,
    coalesced_due timestamptz,
    resume_floor timestamptz,
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    changed_by varchar(128) NOT NULL CHECK (changed_by <> ''),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((owner_scheduler = 'pg') = (state = 'rolled_back')),
    CHECK (state <> 'rolled_back' OR (native_watermark IS NOT NULL AND resume_floor IS NOT NULL)),
    CHECK (coalesced_due IS NULL OR (state = 'rolled_back' AND coalesced_due > native_watermark
                                     AND coalesced_due <= resume_floor))
);
CREATE INDEX config_task_transfers_graph ON nova_meta.config_task_transfers (graph_id);

ALTER TABLE nova_meta.config_task_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.config_task_transfers FORCE ROW LEVEL SECURITY;
CREATE POLICY config_task_transfers_read ON nova_meta.config_task_transfers FOR SELECT
    TO nova_meta_web,nova_meta_query,nova_meta_scheduler,nova_meta_task
    USING (nova_meta.task_actor_bound());
CREATE POLICY config_task_transfers_import ON nova_meta.config_task_transfers FOR ALL
    TO nova_meta_owner
    USING ((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton))
    WITH CHECK ((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton));
GRANT SELECT ON nova_meta.config_task_transfers
    TO nova_meta_web,nova_meta_query,nova_meta_scheduler,nova_meta_task;

-- The transfer tool reads the app scheduler's watermark through the
-- migrator in maintenance; no workload role gains a read.
CREATE POLICY scheduled_occurrences_transfer_read ON nova_meta.scheduled_occurrences FOR SELECT
    TO nova_meta_owner
    USING ((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton));

-- Only the migrator, in maintenance, changes a transfer; a recorded
-- watermark is never moved, and the revision advances by one per change.
CREATE FUNCTION nova_meta.task_transfer_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    IF NOT (current_user='nova_meta_owner' AND session_user='nova_meta_migrator') THEN
        RAISE EXCEPTION 'Task transfer mutation is not authorized' USING ERRCODE='42501';
    END IF;
    IF NOT coalesce((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton),false) THEN
        RAISE EXCEPTION 'Task transfer requires maintenance' USING ERRCODE='55000';
    END IF;
    IF TG_OP='DELETE' THEN
        RAISE EXCEPTION 'A task transfer is never deleted' USING ERRCODE='42501';
    END IF;
    IF TG_OP='UPDATE' THEN
        IF ROW(NEW.task_id,NEW.graph_id,NEW.root_task_id,NEW.created_at)
               IS DISTINCT FROM ROW(OLD.task_id,OLD.graph_id,OLD.root_task_id,OLD.created_at)
           OR (OLD.pg_watermark IS NOT NULL AND NEW.pg_watermark IS DISTINCT FROM OLD.pg_watermark)
           OR NEW.revision <> OLD.revision+1 THEN
            RAISE EXCEPTION 'Invalid task transfer change' USING ERRCODE='23514';
        END IF;
        NEW.updated_at:=clock_timestamp();
    ELSE
        NEW.revision:=1; NEW.created_at:=clock_timestamp(); NEW.updated_at:=NEW.created_at;
    END IF;
    RETURN NEW;
END
$body$;
CREATE TRIGGER config_task_transfers_guard
    BEFORE INSERT OR UPDATE OR DELETE ON nova_meta.config_task_transfers
    FOR EACH ROW EXECUTE FUNCTION nova_meta.task_transfer_guard();
