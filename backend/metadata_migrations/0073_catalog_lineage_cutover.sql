-- Each rollback starts a new interval of StarRocks writes. Older receipts and
-- object correspondences remain immutable when a same-name relation is recreated.
CREATE TABLE nova_meta.catalog_lineage_epochs (
    epoch bigint PRIMARY KEY CHECK (epoch>=1),
    resume_time timestamptz NOT NULL UNIQUE,
    operator_name text NOT NULL CHECK (btrim(operator_name)<>''),
    recorded_by name NOT NULL DEFAULT session_user
);
INSERT INTO nova_meta.catalog_lineage_epochs(epoch,resume_time,operator_name)
    VALUES(1,'-infinity','initial source');
CREATE TABLE nova_meta.catalog_lineage_drain (
    epoch bigint PRIMARY KEY REFERENCES nova_meta.catalog_lineage_epochs(epoch),
    freeze_time timestamptz NOT NULL,
    drained_rows bigint NOT NULL CHECK (drained_rows>=0),
    last_event_time timestamptz,
    last_record_id uuid,
    recorded_by name NOT NULL DEFAULT session_user,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((last_event_time IS NULL)=(last_record_id IS NULL)),
    CHECK ((drained_rows=0)=(last_record_id IS NULL))
);
CREATE TABLE nova_meta.catalog_lineage_cutover (
    epoch bigint PRIMARY KEY REFERENCES nova_meta.catalog_lineage_drain(epoch),
    evidence_sha256 text NOT NULL CHECK (evidence_sha256 ~ '^[a-f0-9]{64}$'),
    operator_name text NOT NULL CHECK (btrim(operator_name)<>''),
    recorded_by name NOT NULL DEFAULT session_user,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE nova_meta.catalog_lineage_identity_map (
    legacy_id varchar(64) NOT NULL REFERENCES nova_meta.catalog_securables(id),
    native_id uuid NOT NULL,
    native_revision bigint NOT NULL CHECK (native_revision>0),
    epoch bigint NOT NULL REFERENCES nova_meta.catalog_lineage_cutover(epoch) DEFERRABLE INITIALLY DEFERRED,
    PRIMARY KEY(epoch,legacy_id), UNIQUE(epoch,native_id),
    recorded_by name NOT NULL DEFAULT session_user,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE nova_meta.catalog_lineage_frozen_edges (
    epoch bigint NOT NULL REFERENCES nova_meta.catalog_lineage_drain(epoch),
    id varchar(64) NOT NULL, source_id varchar(64) NOT NULL, target_id varchar(64) NOT NULL,
    statement_kind text NOT NULL, last_seen_at timestamptz, PRIMARY KEY(epoch,id)
);
CREATE TABLE nova_meta.catalog_lineage_late_audit (
    event_time timestamptz NOT NULL, record_id uuid NOT NULL, query_id varchar(36),
    received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY(event_time,record_id)
);
DO $policies$
DECLARE tbl text;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['catalog_lineage_epochs','catalog_lineage_frozen_edges','catalog_lineage_drain','catalog_lineage_cutover','catalog_lineage_identity_map',
        'catalog_lineage_late_audit'] LOOP
        EXECUTE format('ALTER TABLE nova_meta.%I ENABLE ROW LEVEL SECURITY',tbl);
        EXECUTE format('ALTER TABLE nova_meta.%I FORCE ROW LEVEL SECURITY',tbl);
        EXECUTE format('CREATE POLICY lineage_owner_read ON nova_meta.%I FOR SELECT '
            'TO nova_meta_owner USING (true)',tbl);
        EXECUTE format('CREATE POLICY lineage_owner_append ON nova_meta.%I FOR INSERT '
            'TO nova_meta_owner WITH CHECK (true)',tbl);
        EXECUTE format('CREATE POLICY lineage_admin_read ON nova_meta.%I FOR SELECT '
            'TO nova_meta_web USING (nova_meta.actor_is_administrator())',tbl);
        EXECUTE format('GRANT SELECT ON nova_meta.%I TO nova_meta_web',tbl);
    END LOOP;
END
$policies$;
CREATE FUNCTION nova_meta.catalog_lineage_map_open() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    IF EXISTS (SELECT FROM nova_meta.catalog_lineage_cutover WHERE epoch=NEW.epoch)
        OR NEW.epoch<>(SELECT max(epoch) FROM nova_meta.catalog_lineage_epochs) THEN
        RAISE EXCEPTION 'The lineage identity map is sealed' USING ERRCODE='55000';
    END IF;
    RETURN NEW;
END
$body$;
CREATE TRIGGER catalog_lineage_map_open BEFORE INSERT ON nova_meta.catalog_lineage_identity_map
    FOR EACH ROW EXECUTE FUNCTION nova_meta.catalog_lineage_map_open();

CREATE FUNCTION nova_meta.catalog_lineage_late_arrival() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    IF EXISTS (SELECT FROM nova_meta.catalog_lineage_drain WHERE NEW.event_time<=freeze_time) THEN
        INSERT INTO nova_meta.catalog_lineage_late_audit(event_time,record_id,query_id)
            VALUES(NEW.event_time,NEW.record_id,NEW.query_id);
    END IF;
    RETURN NULL;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.catalog_lineage_late_arrival() FROM PUBLIC;
CREATE TRIGGER catalog_lineage_late_arrival AFTER INSERT ON nova_meta.audit_log
    FOR EACH ROW WHEN (NEW.event_type='query' AND NEW.status='SUCCESS' AND NEW.sql_text IS NOT NULL
       AND (strpos(upper(NEW.sql_text),'INSERT')>0 OR strpos(upper(NEW.sql_text),'CREATE')>0))
    EXECUTE FUNCTION nova_meta.catalog_lineage_late_arrival();

CREATE FUNCTION nova_meta.catalog_lineage_is_drained() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
    SELECT EXISTS (SELECT FROM nova_meta.catalog_lineage_drain WHERE epoch=(SELECT max(epoch) FROM nova_meta.catalog_lineage_epochs));
$body$;
REVOKE ALL ON FUNCTION nova_meta.catalog_lineage_is_drained() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.catalog_lineage_is_drained() TO nova_meta_app;

-- Hold the writer fence while the maintenance transaction pages through the frozen audit
-- and writes its last historical edges. Any concurrent audit insert resumes after commit.
CREATE FUNCTION nova_meta.catalog_lineage_resume_time() RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
    SELECT max(resume_time) FROM nova_meta.catalog_lineage_epochs;
$body$;
REVOKE ALL ON FUNCTION nova_meta.catalog_lineage_resume_time() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.catalog_lineage_resume_time() TO nova_meta_app;
CREATE FUNCTION nova_meta.catalog_lineage_drain_start() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    IF session_user<>'nova_meta_maintenance' OR NOT nova_meta.catalog_actor_bound()
        OR current_setting('nova.principal_type',true) IS DISTINCT FROM 'SERVICE'
        OR current_setting('nova.principal',true) IS DISTINCT FROM 'catalog-refresher'
        OR current_setting('nova.active_role',true) IS DISTINCT FROM 'SECURITYADMIN' THEN
        RAISE EXCEPTION 'Catalog lineage drain refused' USING ERRCODE='42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('catalog-lineage-drain',0));
    LOCK TABLE nova_meta.audit_log IN SHARE ROW EXCLUSIVE MODE;
    IF nova_meta.catalog_lineage_is_drained() THEN
        RAISE EXCEPTION 'Catalog lineage already drained' USING ERRCODE='55000';
    END IF;

END
$body$;
REVOKE ALL ON FUNCTION nova_meta.catalog_lineage_drain_start() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.catalog_lineage_drain_start() TO nova_meta_maintenance;

CREATE FUNCTION nova_meta.catalog_lineage_drain_rows(freeze_time timestamptz,
    after_time timestamptz,after_id uuid,row_limit integer)
RETURNS TABLE(record_id uuid,query_id text,event_time timestamptz,database_name text,sql_text text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    IF session_user<>'nova_meta_maintenance' OR NOT nova_meta.catalog_actor_bound()
        OR current_setting('nova.principal_type',true) IS DISTINCT FROM 'SERVICE'
        OR current_setting('nova.principal',true) IS DISTINCT FROM 'catalog-refresher'
        OR current_setting('nova.active_role',true) IS DISTINCT FROM 'SECURITYADMIN'
        OR nova_meta.catalog_lineage_is_drained() OR row_limit NOT BETWEEN 1 AND 5000
        OR row_limit IS NULL OR freeze_time IS NULL OR freeze_time>clock_timestamp()
        OR (after_time IS NULL)<>(after_id IS NULL) THEN
        RAISE EXCEPTION 'Frozen lineage projection unavailable' USING ERRCODE='42501';
    END IF;
    RETURN QUERY SELECT a.record_id,a.query_id::text,a.event_time,a.database_name::text,a.sql_text
    FROM nova_meta.audit_log a WHERE a.event_type='query' AND a.status='SUCCESS'
        AND a.event_time>=nova_meta.catalog_lineage_resume_time() AND a.event_time<=freeze_time AND a.sql_text IS NOT NULL
        AND (strpos(upper(a.sql_text),'INSERT')>0 OR strpos(upper(a.sql_text),'CREATE')>0)
        AND (after_time IS NULL OR (a.event_time,a.record_id)>(after_time,after_id))
    ORDER BY a.event_time,a.record_id LIMIT row_limit;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.catalog_lineage_drain_rows(timestamptz,timestamptz,uuid,integer)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.catalog_lineage_drain_rows(timestamptz,timestamptz,uuid,integer)
    TO nova_meta_maintenance;

CREATE FUNCTION nova_meta.catalog_lineage_finish_drain(freeze_time timestamptz,drained bigint,
    last_time timestamptz,last_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE actual bigint; terminal record;
BEGIN
    IF session_user<>'nova_meta_maintenance' OR NOT nova_meta.catalog_actor_bound()
        OR current_setting('nova.principal_type',true) IS DISTINCT FROM 'SERVICE'
        OR current_setting('nova.principal',true) IS DISTINCT FROM 'catalog-refresher'
        OR current_setting('nova.active_role',true) IS DISTINCT FROM 'SECURITYADMIN'
        OR freeze_time IS NULL OR freeze_time>clock_timestamp()
        OR NOT EXISTS (SELECT FROM pg_locks WHERE relation='nova_meta.audit_log'::regclass
             AND pid=pg_backend_pid() AND mode='ShareRowExclusiveLock' AND granted) THEN
        RAISE EXCEPTION 'Catalog lineage drain refused' USING ERRCODE='42501';
    END IF;
    SELECT count(*) INTO actual FROM nova_meta.audit_log a WHERE a.event_type='query'
        AND a.status='SUCCESS' AND a.event_time>=nova_meta.catalog_lineage_resume_time() AND a.event_time<=freeze_time AND a.sql_text IS NOT NULL
        AND (strpos(upper(a.sql_text),'INSERT')>0 OR strpos(upper(a.sql_text),'CREATE')>0);
    SELECT a.event_time,a.record_id INTO terminal FROM nova_meta.audit_log a WHERE a.event_type='query'
        AND a.status='SUCCESS' AND a.event_time>=nova_meta.catalog_lineage_resume_time() AND a.event_time<=freeze_time AND a.sql_text IS NOT NULL
        AND (strpos(upper(a.sql_text),'INSERT')>0 OR strpos(upper(a.sql_text),'CREATE')>0)
        ORDER BY a.event_time DESC,a.record_id DESC LIMIT 1;
    IF drained IS DISTINCT FROM actual OR (last_time,last_id) IS DISTINCT FROM
        (terminal.event_time,terminal.record_id) THEN
        RAISE EXCEPTION 'Incomplete catalog lineage drain' USING ERRCODE='55000';
    END IF;
    IF freeze_time<nova_meta.catalog_lineage_resume_time() THEN
        RAISE EXCEPTION 'Freeze predates the rollback' USING ERRCODE='55000';
    END IF;
    INSERT INTO nova_meta.catalog_lineage_drain(epoch,freeze_time,drained_rows,last_event_time,last_record_id)
        SELECT max(epoch),freeze_time,drained,last_time,last_id FROM nova_meta.catalog_lineage_epochs;
    INSERT INTO nova_meta.catalog_lineage_frozen_edges(epoch,id,source_id,target_id,statement_kind,last_seen_at)
        SELECT d.epoch,e.id,e.source_id,e.target_id,e.statement_kind,e.last_seen_at
        FROM nova_meta.catalog_lineage e CROSS JOIN nova_meta.catalog_lineage_epochs d
        WHERE d.epoch=(SELECT max(epoch) FROM nova_meta.catalog_lineage_epochs)
          AND (d.epoch=1 OR e.last_seen_at>=d.resume_time);
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.catalog_lineage_finish_drain(timestamptz,bigint,timestamptz,uuid)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.catalog_lineage_finish_drain(timestamptz,bigint,timestamptz,uuid)
    TO nova_meta_maintenance;

CREATE POLICY lineage_pin_live_endpoints ON nova_meta.catalog_securables
FOR SELECT TO nova_meta_owner USING (session_user='nova_meta_migrator' AND dropped_at IS NULL);
CREATE POLICY lineage_history_projection ON nova_meta.catalog_lineage
FOR SELECT TO nova_meta_owner USING (session_user='nova_meta_migrator' OR nova_meta.catalog_actor_bound());

CREATE FUNCTION nova_meta.catalog_lineage_history(endpoint uuid)
RETURNS TABLE(source_id uuid,target_id uuid,statement_kind text,last_seen_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
    SELECT s.native_id,t.native_id,e.statement_kind::text,e.last_seen_at
    FROM nova_meta.catalog_lineage_frozen_edges e
    JOIN nova_meta.catalog_lineage_identity_map s ON (e.epoch,e.source_id)=(s.epoch,s.legacy_id)
    JOIN nova_meta.catalog_lineage_identity_map t ON (e.epoch,e.target_id)=(t.epoch,t.legacy_id)
    WHERE nova_meta.catalog_actor_bound() AND (s.native_id=endpoint OR t.native_id=endpoint)
    ORDER BY e.last_seen_at DESC NULLS LAST,e.id LIMIT 200;
$body$;
REVOKE ALL ON FUNCTION nova_meta.catalog_lineage_history(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.catalog_lineage_history(uuid) TO nova_meta_web;

CREATE FUNCTION nova_meta.catalog_lineage_unmapped_edges()
RETURNS TABLE(epoch bigint,edge_id text,source_id text,target_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
    SELECT e.epoch,e.id::text,e.source_id::text,e.target_id::text
    FROM nova_meta.catalog_lineage_frozen_edges e
    LEFT JOIN nova_meta.catalog_lineage_identity_map s ON (e.epoch,e.source_id)=(s.epoch,s.legacy_id)
    LEFT JOIN nova_meta.catalog_lineage_identity_map t ON (e.epoch,e.target_id)=(t.epoch,t.legacy_id)
    WHERE (s.native_id IS NULL OR t.native_id IS NULL) AND EXISTS (SELECT FROM nova_meta.catalog_lineage_cutover c WHERE c.epoch=e.epoch)
       AND (session_user='nova_meta_migrator' OR (nova_meta.catalog_actor_bound()
            AND nova_meta.actor_is_administrator())) ORDER BY e.id;
$body$;
REVOKE ALL ON FUNCTION nova_meta.catalog_lineage_unmapped_edges() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.catalog_lineage_unmapped_edges() TO nova_meta_web;

CREATE FUNCTION nova_meta.catalog_lineage_pinned_id(legacy text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
    SELECT min(native_id::text)::uuid FROM nova_meta.catalog_lineage_identity_map
    WHERE legacy_id=legacy AND nova_meta.catalog_actor_bound() HAVING count(DISTINCT native_id)=1;
$body$;
REVOKE ALL ON FUNCTION nova_meta.catalog_lineage_pinned_id(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.catalog_lineage_pinned_id(text) TO nova_meta_web;

ALTER FUNCTION nova_meta.catalog_lineage_statements(timestamptz,integer)
    RENAME TO catalog_lineage_0039_rows;
REVOKE EXECUTE ON FUNCTION nova_meta.catalog_lineage_0039_rows(timestamptz,integer)
    FROM nova_meta_maintenance;
CREATE FUNCTION nova_meta.catalog_lineage_statements(since_time timestamptz,row_limit integer)
RETURNS TABLE(query_id text,event_time timestamptz,database_name text,sql_text text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    IF since_time IS NULL THEN RAISE EXCEPTION 'Missing audit watermark' USING ERRCODE='22023'; END IF;
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('catalog-lineage-drain',0));
    IF nova_meta.catalog_lineage_is_drained() THEN RETURN; END IF;
    RETURN QUERY SELECT * FROM nova_meta.catalog_lineage_0039_rows(
        greatest(since_time,nova_meta.catalog_lineage_resume_time()),row_limit);
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.catalog_lineage_statements(timestamptz,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.catalog_lineage_statements(timestamptz,integer)
    TO nova_meta_maintenance;
