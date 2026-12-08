-- Reverses 0127_retire_routine_load.sql. Run only by the metadata migrator
-- (--revert 127), in maintenance, as the schema owner: the routine load job
-- table, its functions, policies, grants and triggers come back as 0057 made
-- them, empty. The Kafka rows 0127 deleted from catalog_connection_roles are
-- not restored; a security administrator grants them again.
CREATE TABLE lakespace_meta.routine_load_jobs (
    id uuid PRIMARY KEY,
    database_name varchar(256) NOT NULL
        CHECK (btrim(database_name)<>'' AND database_name !~ '[[:cntrl:]]'),
    job_name varchar(256) NOT NULL CHECK (btrim(job_name)<>'' AND job_name !~ '[[:cntrl:]]'),
    table_name varchar(256) NOT NULL CHECK (btrim(table_name)<>'' AND table_name !~ '[[:cntrl:]]'),
    connection_name varchar(256) NOT NULL CHECK (btrim(connection_name)<>''),
    topic varchar(512) NOT NULL CHECK (btrim(topic)<>''),
    data_format varchar(16) NOT NULL CHECK (data_format IN ('csv','json','avro')),
    owner_principal varchar(128) NOT NULL CHECK (btrim(owner_principal)<>''),
    owner_role varchar(128) NOT NULL CHECK (btrim(owner_role)<>''),
    security_context_version bigint NOT NULL CHECK (security_context_version>0),
    engine_job_id varchar(64) CHECK (engine_job_id ~ '^[0-9]{1,20}$'),
    state varchar(16) NOT NULL DEFAULT 'CREATING'
        CHECK (state IN ('CREATING','UNKNOWN','ACTIVE','PAUSED_BY_NOVA','STOPPED','FAILED')),
    pause_reason varchar(1024),
    paused_at timestamptz,
    last_checked_at timestamptz,
    last_check_error varchar(1024),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((state='PAUSED_BY_NOVA')=(pause_reason IS NOT NULL AND paused_at IS NOT NULL))
);
CREATE UNIQUE INDEX routine_load_jobs_live ON lakespace_meta.routine_load_jobs (database_name, job_name)
    WHERE state IN ('CREATING','UNKNOWN','ACTIVE','PAUSED_BY_NOVA');
CREATE INDEX routine_load_jobs_by_connection ON lakespace_meta.routine_load_jobs (connection_name)
    WHERE state IN ('CREATING','UNKNOWN','ACTIVE','PAUSED_BY_NOVA');
ALTER TABLE lakespace_meta.routine_load_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE lakespace_meta.routine_load_jobs FORCE ROW LEVEL SECURITY;
CREATE FUNCTION lakespace_meta.routine_load_visible(owner text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT lakespace_meta.catalog_actor_bound()
       AND current_setting('nova.principal_type',true)='USER'
       AND (owner=current_setting('nova.active_role',true) OR lakespace_meta.actor_is_administrator())
$body$;
CREATE FUNCTION lakespace_meta.routine_load_reconciler() RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT lakespace_meta.catalog_actor_bound()
       AND current_setting('nova.principal_type',true)='SERVICE'
       AND current_setting('nova.principal',true)='nova-routine-load'
$body$;
REVOKE ALL ON FUNCTION lakespace_meta.routine_load_visible(text),lakespace_meta.routine_load_reconciler()
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lakespace_meta.routine_load_visible(text)
    TO lakespace_meta_web,lakespace_meta_query,lakespace_meta_proxy;
GRANT EXECUTE ON FUNCTION lakespace_meta.routine_load_reconciler() TO lakespace_meta_maintenance;
CREATE POLICY routine_load_jobs_read ON lakespace_meta.routine_load_jobs FOR SELECT
    TO lakespace_meta_web,lakespace_meta_query,lakespace_meta_proxy
    USING (lakespace_meta.catalog_actor_bound() AND current_setting('nova.principal_type',true)='USER');
CREATE POLICY routine_load_jobs_create ON lakespace_meta.routine_load_jobs FOR INSERT
    TO lakespace_meta_web,lakespace_meta_query,lakespace_meta_proxy
    WITH CHECK (lakespace_meta.routine_load_visible(owner_role)
        AND owner_role=current_setting('nova.active_role',true)
        AND owner_principal=current_setting('nova.principal',true));
CREATE POLICY routine_load_jobs_change ON lakespace_meta.routine_load_jobs FOR UPDATE
    TO lakespace_meta_web,lakespace_meta_query,lakespace_meta_proxy
    USING (lakespace_meta.routine_load_visible(owner_role))
    WITH CHECK (lakespace_meta.routine_load_visible(owner_role));
CREATE POLICY routine_load_jobs_reconciler_read ON lakespace_meta.routine_load_jobs FOR SELECT
    TO lakespace_meta_maintenance USING (lakespace_meta.routine_load_reconciler());
CREATE POLICY routine_load_jobs_reconciler_change ON lakespace_meta.routine_load_jobs FOR UPDATE
    TO lakespace_meta_maintenance
    USING (lakespace_meta.routine_load_reconciler()) WITH CHECK (lakespace_meta.routine_load_reconciler());
CREATE POLICY routine_load_jobs_import ON lakespace_meta.routine_load_jobs FOR ALL
    TO lakespace_meta_owner
    USING ((SELECT maintenance FROM lakespace_meta.deployment_state WHERE singleton))
    WITH CHECK ((SELECT maintenance FROM lakespace_meta.deployment_state WHERE singleton));
GRANT SELECT ON lakespace_meta.routine_load_jobs
    TO lakespace_meta_web,lakespace_meta_query,lakespace_meta_proxy,lakespace_meta_maintenance;
GRANT INSERT (id,database_name,job_name,table_name,connection_name,topic,data_format,
        owner_principal,owner_role,security_context_version)
    ON lakespace_meta.routine_load_jobs TO lakespace_meta_web,lakespace_meta_query,lakespace_meta_proxy;
GRANT UPDATE (engine_job_id,state,pause_reason,paused_at,security_context_version,
        last_checked_at,last_check_error,revision)
    ON lakespace_meta.routine_load_jobs TO lakespace_meta_web,lakespace_meta_query,lakespace_meta_proxy;
GRANT UPDATE (engine_job_id,state,pause_reason,paused_at,last_checked_at,last_check_error,
        revision)
    ON lakespace_meta.routine_load_jobs TO lakespace_meta_maintenance;
CREATE TRIGGER routine_load_jobs_rows BEFORE INSERT OR UPDATE ON lakespace_meta.routine_load_jobs
    FOR EACH ROW EXECUTE FUNCTION lakespace_meta.routine_load_row_guard();
CREATE TRIGGER routine_load_jobs_write_guard
    BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON lakespace_meta.routine_load_jobs
    FOR EACH STATEMENT EXECUTE FUNCTION lakespace_meta.catalog_write_guard();
