CREATE TABLE nova_meta.task_owner_transfers (
    id uuid PRIMARY KEY,
    graph_id text NOT NULL CHECK (length(graph_id) BETWEEN 1 AND 514),
    root_id text NOT NULL,
    task_ids text[] NOT NULL CHECK (cardinality(task_ids)>0 AND root_id=ANY(task_ids)),
    source_role text NOT NULL CHECK (length(source_role) BETWEEN 1 AND 128),
    target_role text NOT NULL CHECK (length(target_role) BETWEEN 1 AND 128 AND target_role<>source_role),
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','cancelled','accepted')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    decided_at timestamptz
);
CREATE UNIQUE INDEX task_one_pending_transfer ON nova_meta.task_owner_transfers(graph_id) WHERE state='pending';
CREATE INDEX task_transfer_graph ON nova_meta.task_owner_transfers(graph_id,created_at DESC);
CREATE INDEX task_transfer_pending_nodes ON nova_meta.task_owner_transfers USING gin(task_ids) WHERE state='pending';

ALTER TABLE nova_meta.task_owner_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.task_owner_transfers FORCE ROW LEVEL SECURITY;
CREATE POLICY task_transfer_read ON nova_meta.task_owner_transfers FOR SELECT
    TO nova_meta_web,nova_meta_query,nova_meta_scheduler,nova_meta_task
    USING (nova_meta.task_actor_bound());
CREATE POLICY task_transfer_start ON nova_meta.task_owner_transfers FOR INSERT TO nova_meta_web
    WITH CHECK (nova_meta.task_actor_bound() AND current_setting('nova.principal_type')='USER'
        AND current_setting('nova.active_role') IN ('ACCOUNTADMIN','user_admin','security_admin') AND state='pending');
CREATE POLICY task_transfer_decide ON nova_meta.task_owner_transfers FOR UPDATE TO nova_meta_web
    USING (nova_meta.task_actor_bound() AND current_setting('nova.principal_type')='USER' AND state='pending'
        AND (target_role=current_setting('nova.active_role') OR current_setting('nova.active_role') IN ('ACCOUNTADMIN','user_admin','security_admin')))
    WITH CHECK (nova_meta.task_actor_bound() AND
        ((state='accepted' AND target_role=current_setting('nova.active_role')) OR
        (state='cancelled' AND current_setting('nova.active_role') IN ('ACCOUNTADMIN','user_admin','security_admin'))));
GRANT SELECT ON nova_meta.task_owner_transfers TO nova_meta_web,nova_meta_query,nova_meta_scheduler,nova_meta_task;
GRANT INSERT (id,graph_id,root_id,task_ids,source_role,target_role), UPDATE (state,decided_at)
    ON nova_meta.task_owner_transfers TO nova_meta_web;

CREATE FUNCTION nova_meta.task_transfer_fence() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
DECLARE
    transfer nova_meta.task_owner_transfers%ROWTYPE;
    graph_key text;
BEGIN
    IF TG_TABLE_NAME='config_tasks' THEN
        IF TG_OP='UPDATE' AND NEW.version IS NOT DISTINCT FROM OLD.version
            AND NEW.lifecycle_state IS NOT DISTINCT FROM OLD.lifecycle_state THEN RETURN NEW; END IF;
        IF EXISTS (SELECT 1 FROM nova_meta.task_owner_transfers
                   WHERE state='pending' AND task_ids @> ARRAY[OLD.id::text]) THEN
            RAISE EXCEPTION 'The task has a pending ownership transfer' USING ERRCODE='P0001';
        END IF;
    ELSE
        IF TG_OP='DELETE' THEN graph_key:=OLD.graph_id; ELSE graph_key:=NEW.graph_id; END IF;
        PERFORM pg_advisory_xact_lock(hashtextextended(graph_key, 101));
        IF TG_TABLE_NAME='config_task_edges' AND TG_OP<>'DELETE' THEN
            -- Edge creation also fences nodes that another graph already references.
            PERFORM id FROM nova_meta.config_tasks
            WHERE name IN (NEW.parent_task,NEW.child_task)
              AND (graph_key NOT LIKE '%.%.%' OR concat_ws('.',database_name,schema_name)=
                   regexp_replace(graph_key,'[.][^.]+$',''))
            ORDER BY id FOR KEY SHARE;
            IF EXISTS (SELECT 1 FROM nova_meta.task_owner_transfers t
                       JOIN nova_meta.config_tasks n ON n.id=ANY(t.task_ids)
                       WHERE t.state='pending' AND n.name IN (NEW.parent_task,NEW.child_task)
                         AND (graph_key NOT LIKE '%.%.%' OR concat_ws('.',n.database_name,n.schema_name)=
                              regexp_replace(graph_key,'[.][^.]+$',''))) THEN
                RAISE EXCEPTION 'An endpoint has a pending ownership transfer' USING ERRCODE='P0001';
            END IF;
        END IF;
        SELECT * INTO transfer FROM nova_meta.task_owner_transfers
        WHERE graph_id=graph_key AND state IN ('pending','accepted')
        ORDER BY created_at DESC LIMIT 1;
        IF transfer.state='pending' THEN
            RAISE EXCEPTION 'The graph has a pending ownership transfer' USING ERRCODE='P0001';
        END IF;
        IF TG_TABLE_NAME='config_task_graph_runs' AND transfer.state='accepted' THEN
            IF EXISTS (SELECT 1 FROM nova_meta.config_tasks WHERE id=transfer.root_id
                       AND (owner_role IS DISTINCT FROM NEW.execution_role OR
                            (NEW.trigger_type IN ('stream','schedule') AND lifecycle_state='SUSPENDED'))) THEN
                RAISE EXCEPTION 'The graph execution role or schedule has changed' USING ERRCODE='P0001';
            END IF;
        END IF;
    END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.task_transfer_fence() FROM PUBLIC;
CREATE TRIGGER task_transfer_node BEFORE UPDATE OR DELETE ON nova_meta.config_tasks
    FOR EACH ROW EXECUTE FUNCTION nova_meta.task_transfer_fence();
CREATE TRIGGER task_transfer_edge BEFORE INSERT OR UPDATE OR DELETE ON nova_meta.config_task_edges
    FOR EACH ROW EXECUTE FUNCTION nova_meta.task_transfer_fence();
CREATE TRIGGER task_transfer_run BEFORE INSERT ON nova_meta.config_task_graph_runs
    FOR EACH ROW EXECUTE FUNCTION nova_meta.task_transfer_fence();

CREATE FUNCTION nova_meta.validate_task_transfer() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.graph_id,101));
    IF TG_OP='INSERT' THEN
        IF (SELECT count(*) FROM nova_meta.config_tasks
            WHERE id=ANY(NEW.task_ids) AND owner_role=NEW.source_role
            AND handler IN ('sql','sql_script','python')) <> cardinality(NEW.task_ids)
            OR NOT EXISTS (SELECT FROM nova_meta.config_tasks WHERE id=NEW.root_id
                           AND lifecycle_state='SUSPENDED') THEN
            RAISE EXCEPTION 'Task owner, graph members or suspension changed' USING ERRCODE='40001';
        END IF;
        IF EXISTS (SELECT FROM nova_meta.task_owner_transfers
                   WHERE state='pending' AND task_ids && NEW.task_ids) THEN
            RAISE EXCEPTION 'An ownership transfer is already pending' USING ERRCODE='40001';
        END IF;
    ELSE
        IF OLD.state<>'pending' OR NEW.state NOT IN ('accepted','cancelled') THEN
            RAISE EXCEPTION 'The transfer has already been decided' USING ERRCODE='40001';
        END IF;
        NEW.decided_at:=clock_timestamp();
        IF NEW.state='accepted' AND EXISTS (SELECT FROM nova_meta.config_task_graph_runs
            WHERE graph_id=NEW.graph_id AND state IN ('running','pending')) THEN
            RAISE EXCEPTION 'The existing run must settle before accepting' USING ERRCODE='P0001';
        END IF;
    END IF;
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.validate_task_transfer() FROM PUBLIC;
CREATE TRIGGER task_transfer_validate BEFORE INSERT OR UPDATE ON nova_meta.task_owner_transfers
    FOR EACH ROW EXECUTE FUNCTION nova_meta.validate_task_transfer();

CREATE FUNCTION nova_meta.apply_task_transfer() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
DECLARE changed bigint;
BEGIN
    IF NEW.state='accepted' THEN
        UPDATE nova_meta.config_tasks SET owner_role=NEW.target_role,version=coalesce(version,0)+1
        WHERE id=ANY(NEW.task_ids) AND owner_role=NEW.source_role;
        GET DIAGNOSTICS changed = ROW_COUNT;
        IF changed <> cardinality(NEW.task_ids) THEN
            RAISE EXCEPTION 'Graph membership or ownership changed' USING ERRCODE='40001';
        END IF;
    END IF;
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.apply_task_transfer() FROM PUBLIC;
CREATE TRIGGER task_transfer_apply AFTER UPDATE ON nova_meta.task_owner_transfers
    FOR EACH ROW EXECUTE FUNCTION nova_meta.apply_task_transfer();

CREATE FUNCTION nova_meta.audit_task_transfer() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
BEGIN
    INSERT INTO nova_meta.audit_log(event_type,action,object_type,object_name,status,metadata_table,metadata_key,metadata_revision,session_id)
    VALUES ('metadata','TASK_TRANSFER_'||upper(NEW.state),'TASK_GRAPH',NEW.graph_id,'SUCCESS','task_owner_transfers',
        jsonb_build_object('id',NEW.id,'source_role',NEW.source_role,'target_role',NEW.target_role),
        CASE WHEN NEW.state='pending' THEN 1 ELSE 2 END,current_setting('nova.session_id',true));
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.audit_task_transfer() FROM PUBLIC;
CREATE TRIGGER task_transfer_audit AFTER INSERT OR UPDATE ON nova_meta.task_owner_transfers
    FOR EACH ROW EXECUTE FUNCTION nova_meta.audit_task_transfer();
