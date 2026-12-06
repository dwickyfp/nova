-- Who a task graph notifies when a run fails, and the failure events kept for
-- them (LakeSpace frame 04o, "#revenue · Notifies on failure").
--
-- LakeSpace stores the notification and shows it in the app; it does not send
-- anything to Slack or email (owner decision, 2026-12-05). A target is a Slack
-- style channel ("#revenue") or an email address; the row guard derives the
-- channel kind from it. Only the web workload changes targets, after the
-- service checked the caller may see the graph.
--
-- When a graph run becomes failed, the trigger on config_task_graph_runs
-- appends one event per target of that graph, in the same transaction as the
-- state change, whichever workload (web, scheduler or task) moved the run. The
-- trigger runs as that workload: its insert policy accepts only an event whose
-- run is failed and whose target is configured for the run's graph, so a
-- workload cannot invent an event. Events are history: no workload updates or
-- deletes them, and removing a target keeps its past events.
CREATE TABLE nova_meta.config_task_notifications (
    graph_id varchar(514) NOT NULL CHECK (octet_length(graph_id)<=514),
    target varchar(256) NOT NULL CHECK (octet_length(target)<=256),
    channel varchar(16) NOT NULL DEFAULT 'slack' CHECK (channel IN ('slack','email')),
    on_event varchar(16) NOT NULL DEFAULT 'failure' CHECK (on_event IN ('failure')),
    created_by varchar(128) CHECK (octet_length(created_by)<=128),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (graph_id,target,on_event)
);

CREATE TABLE nova_meta.audit_task_failure_events (
    graph_run_id varchar(64) NOT NULL CHECK (octet_length(graph_run_id)<=64),
    graph_id varchar(514) NOT NULL CHECK (octet_length(graph_id)<=514),
    target varchar(256) NOT NULL CHECK (octet_length(target)<=256),
    channel varchar(16) NOT NULL CHECK (channel IN ('slack','email')),
    failed_at timestamptz NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (graph_run_id,target)
);
CREATE INDEX audit_task_failure_events_graph ON nova_meta.audit_task_failure_events
    (graph_id,failed_at DESC);

ALTER TABLE nova_meta.config_task_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.config_task_notifications FORCE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.audit_task_failure_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.audit_task_failure_events FORCE ROW LEVEL SECURITY;

CREATE POLICY config_task_notifications_read ON nova_meta.config_task_notifications FOR SELECT
    TO nova_meta_web,nova_meta_query,nova_meta_scheduler,nova_meta_task
    USING (nova_meta.task_actor_bound());
CREATE POLICY config_task_notifications_insert ON nova_meta.config_task_notifications FOR INSERT
    TO nova_meta_web WITH CHECK (nova_meta.task_actor_bound());
CREATE POLICY config_task_notifications_delete ON nova_meta.config_task_notifications FOR DELETE
    TO nova_meta_web USING (nova_meta.task_actor_bound());
CREATE POLICY config_task_notifications_import ON nova_meta.config_task_notifications FOR ALL
    TO nova_meta_owner
    USING ((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton))
    WITH CHECK ((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton));

CREATE POLICY audit_task_failure_events_read ON nova_meta.audit_task_failure_events FOR SELECT
    TO nova_meta_web,nova_meta_query,nova_meta_scheduler,nova_meta_task
    USING (nova_meta.task_actor_bound());
CREATE POLICY audit_task_failure_events_insert ON nova_meta.audit_task_failure_events FOR INSERT
    TO nova_meta_web,nova_meta_scheduler,nova_meta_task
    WITH CHECK (nova_meta.task_actor_bound()
        AND EXISTS (SELECT 1 FROM nova_meta.config_task_graph_runs r
            WHERE r.id=audit_task_failure_events.graph_run_id
              AND r.graph_id=audit_task_failure_events.graph_id AND r.state='failed')
        AND EXISTS (SELECT 1 FROM nova_meta.config_task_notifications n
            WHERE n.graph_id=audit_task_failure_events.graph_id
              AND n.target=audit_task_failure_events.target
              AND n.channel=audit_task_failure_events.channel AND n.on_event='failure'));
CREATE POLICY audit_task_failure_events_import ON nova_meta.audit_task_failure_events FOR ALL
    TO nova_meta_owner
    USING ((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton))
    WITH CHECK ((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton));

GRANT SELECT ON nova_meta.config_task_notifications,nova_meta.audit_task_failure_events
    TO nova_meta_web,nova_meta_query,nova_meta_scheduler,nova_meta_task;
GRANT INSERT (graph_id,target,on_event) ON nova_meta.config_task_notifications TO nova_meta_web;
GRANT DELETE ON nova_meta.config_task_notifications TO nova_meta_web;
GRANT INSERT (graph_run_id,graph_id,target,channel,failed_at)
    ON nova_meta.audit_task_failure_events TO nova_meta_web,nova_meta_scheduler,nova_meta_task;

-- Writes need an active epoch, as for every other task table (0016).
CREATE TRIGGER config_task_notifications_write_guard
    BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON nova_meta.config_task_notifications
    FOR EACH STATEMENT EXECUTE FUNCTION nova_meta.task_write_guard();
CREATE TRIGGER audit_task_failure_events_write_guard
    BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON nova_meta.audit_task_failure_events
    FOR EACH STATEMENT EXECUTE FUNCTION nova_meta.task_write_guard();

CREATE FUNCTION nova_meta.task_notification_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    IF current_user='nova_meta_owner' AND session_user='nova_meta_migrator' THEN
        RETURN NEW;
    END IF;
    IF TG_TABLE_NAME='config_task_notifications' THEN
        IF NEW.target ~ '^#[a-z0-9][a-z0-9._-]{0,79}$' THEN
            NEW.channel:='slack';
        ELSIF NEW.target ~ '^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$'
              AND octet_length(NEW.target)<=254 THEN
            NEW.channel:='email';
        ELSE
            RAISE EXCEPTION 'A notification target is a #channel or an email address'
                USING ERRCODE='23514';
        END IF;
        NEW.created_by:=current_setting('nova.principal',true);
        NEW.created_at:=clock_timestamp();
    ELSE
        NEW.recorded_at:=clock_timestamp();
    END IF;
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.task_notification_guard() FROM PUBLIC;
CREATE TRIGGER config_task_notifications_row_guard
    BEFORE INSERT ON nova_meta.config_task_notifications
    FOR EACH ROW EXECUTE FUNCTION nova_meta.task_notification_guard();
CREATE TRIGGER audit_task_failure_events_row_guard
    BEFORE INSERT ON nova_meta.audit_task_failure_events
    FOR EACH ROW EXECUTE FUNCTION nova_meta.task_notification_guard();

-- A run that becomes failed records one event per target of its graph.
CREATE FUNCTION nova_meta.task_run_failure_events() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    INSERT INTO nova_meta.audit_task_failure_events
        (graph_run_id,graph_id,target,channel,failed_at)
    SELECT NEW.id,NEW.graph_id,n.target,n.channel,coalesce(NEW.finished_at,clock_timestamp())
    FROM nova_meta.config_task_notifications n
    WHERE n.graph_id=NEW.graph_id AND n.on_event='failure'
    ON CONFLICT DO NOTHING;
    RETURN NULL;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.task_run_failure_events() FROM PUBLIC;
CREATE TRIGGER config_task_graph_runs_failure_events
    AFTER UPDATE OF state ON nova_meta.config_task_graph_runs
    FOR EACH ROW WHEN (NEW.state='failed' AND OLD.state IS DISTINCT FROM 'failed')
    EXECUTE FUNCTION nova_meta.task_run_failure_events();
