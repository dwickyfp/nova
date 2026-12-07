DROP TRIGGER migration_job_cancel_audit ON nova_meta.config_migration_jobs;
DROP FUNCTION nova_meta.audit_migration_cancel();
DROP TRIGGER migration_job_request ON nova_meta.config_migration_jobs;
DROP FUNCTION nova_meta.migration_cancel_guard();
DROP TRIGGER migration_job_worker_update ON nova_meta.config_migration_jobs;
DROP TRIGGER migration_job_insert_delete ON nova_meta.config_migration_jobs;
CREATE TRIGGER config_migration_jobs_row_guard BEFORE INSERT OR UPDATE OR DELETE ON nova_meta.config_migration_jobs
    FOR EACH ROW EXECUTE FUNCTION nova_meta.apb_row_guard();
REVOKE UPDATE (cancel_requested_at) ON nova_meta.config_migration_jobs FROM nova_meta_web;
DROP POLICY migration_job_cancel ON nova_meta.config_migration_jobs;
DROP POLICY migration_admin_read ON nova_meta.config_migration_jobs;
ALTER TABLE nova_meta.config_migration_jobs DROP COLUMN cancel_requested_at;
