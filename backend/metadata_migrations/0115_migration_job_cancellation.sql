ALTER TABLE nova_meta.config_migration_jobs ADD COLUMN cancel_requested_at timestamptz;

CREATE POLICY migration_admin_read ON nova_meta.config_migration_jobs FOR SELECT TO nova_meta_web
    USING (nova_meta.apb_account_admin() AND operation IN ('execute','execute_batch'));
CREATE POLICY migration_job_cancel ON nova_meta.config_migration_jobs FOR UPDATE TO nova_meta_web
    USING (nova_meta.apb_actor_bound() AND current_setting('nova.principal_type')='USER'
        AND operation IN ('execute','execute_batch') AND
        (nova_meta.apb_account_admin() OR (nova_meta.apb_actor_is(actor) AND active_role=current_setting('nova.active_role'))));
GRANT UPDATE (cancel_requested_at) ON nova_meta.config_migration_jobs TO nova_meta_web;

DROP TRIGGER config_migration_jobs_row_guard ON nova_meta.config_migration_jobs;
CREATE TRIGGER migration_job_insert_delete BEFORE INSERT OR DELETE ON nova_meta.config_migration_jobs
    FOR EACH ROW EXECUTE FUNCTION nova_meta.apb_row_guard();
CREATE TRIGGER migration_job_worker_update BEFORE UPDATE ON nova_meta.config_migration_jobs
    FOR EACH ROW WHEN (OLD.cancel_requested_at IS NOT DISTINCT FROM NEW.cancel_requested_at)
    EXECUTE FUNCTION nova_meta.apb_row_guard();

CREATE FUNCTION nova_meta.migration_cancel_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    IF session_user<>'nova_meta_web' OR nova_meta.apb_actor_bound() IS NOT TRUE
       OR current_setting('nova.principal_type',true) IS DISTINCT FROM 'USER'
       OR OLD.operation NOT IN ('execute','execute_batch') OR OLD.status NOT IN ('queued','running')
       OR OLD.cancel_requested_at IS NOT NULL OR NEW.cancel_requested_at IS NULL
       OR (nova_meta.apb_account_admin() IS NOT TRUE AND
           (nova_meta.apb_actor_is(OLD.actor) IS NOT TRUE OR OLD.active_role IS DISTINCT FROM current_setting('nova.active_role',true))) THEN
        RAISE EXCEPTION 'Migration cancellation unavailable' USING ERRCODE='42501';
    END IF;
    NEW.cancel_requested_at:=clock_timestamp();
    IF OLD.status='queued' THEN
        NEW.status:='interrupted';
        NEW.error_code:='cancelled';
        NEW.finished_at:=NEW.cancel_requested_at;
    END IF;
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.migration_cancel_guard() FROM PUBLIC;
CREATE TRIGGER migration_job_request BEFORE UPDATE ON nova_meta.config_migration_jobs
    FOR EACH ROW WHEN (OLD.cancel_requested_at IS DISTINCT FROM NEW.cancel_requested_at)
    EXECUTE FUNCTION nova_meta.migration_cancel_guard();

CREATE FUNCTION nova_meta.audit_migration_cancel() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    INSERT INTO nova_meta.audit_log(event_type,action,object_type,object_name,status,metadata_table,metadata_key,metadata_revision,session_id)
    VALUES ('metadata','MIGRATION_CANCEL','MIGRATION_JOB',NEW.id,'SUCCESS','config_migration_jobs',
        jsonb_build_object('id',NEW.id,'acting_role',current_setting('nova.active_role')),1,current_setting('nova.session_id',true));
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.audit_migration_cancel() FROM PUBLIC;
CREATE TRIGGER migration_job_cancel_audit AFTER UPDATE ON nova_meta.config_migration_jobs
    FOR EACH ROW WHEN (OLD.cancel_requested_at IS DISTINCT FROM NEW.cancel_requested_at)
    EXECUTE FUNCTION nova_meta.audit_migration_cancel();
