-- Frames 20 and 20b (ML Models): how much each model version is used, how fast
-- it answers, and how far a training run has come.
--
-- ml_prediction_usage holds one row per model version, hour and serving mode:
--   endpoint  single predictions (API, internal channel, SQL ML_PREDICT rows)
--   batch     batch scoring and materialized predictions
-- with the number of calls, the rows predicted and the total time the calls
-- took. Rows are counters only: no feature values, results or callers. The
-- workloads that run predictions add to them; the web API reads them for the
-- model list (Predictions, Calls · 7 d, Latency).
--
-- config_ml_jobs.progress is how far a running training job has come, 0 to
-- 100, written by the ML worker with its lease heartbeat (frame 20 "training
-- 64%"). It is execution state, like the heartbeat, and is not audited.

CREATE TABLE nova_meta.ml_prediction_usage (
    model_id varchar(64) NOT NULL CHECK (octet_length(model_id)<=64),
    version integer NOT NULL CHECK (version>0),
    hour timestamptz NOT NULL CHECK (date_trunc('hour',hour)=hour),
    mode varchar(16) NOT NULL CHECK (mode IN ('endpoint','batch')),
    calls bigint NOT NULL CHECK (calls>=0),
    predictions bigint NOT NULL CHECK (predictions>=0),
    duration_ms bigint NOT NULL CHECK (duration_ms>=0),
    PRIMARY KEY (model_id,version,hour,mode),
    FOREIGN KEY (model_id,version) REFERENCES nova_meta.ml_model_versions (model_id,version)
        ON DELETE CASCADE
);
CREATE INDEX ml_prediction_usage_hour ON nova_meta.ml_prediction_usage (hour);
ALTER TABLE nova_meta.ml_prediction_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.ml_prediction_usage FORCE ROW LEVEL SECURITY;

CREATE POLICY ml_prediction_usage_read ON nova_meta.ml_prediction_usage FOR SELECT
    TO nova_meta_web USING (nova_meta.ml_actor_bound());
CREATE POLICY ml_prediction_usage_insert ON nova_meta.ml_prediction_usage FOR INSERT
    TO nova_meta_web,nova_meta_query,nova_meta_proxy WITH CHECK (nova_meta.ml_actor_bound());
CREATE POLICY ml_prediction_usage_update ON nova_meta.ml_prediction_usage FOR UPDATE
    TO nova_meta_web,nova_meta_query,nova_meta_proxy
    USING (nova_meta.ml_actor_bound()) WITH CHECK (nova_meta.ml_actor_bound());
-- An upsert reads the row it conflicts with.
CREATE POLICY ml_prediction_usage_upsert_read ON nova_meta.ml_prediction_usage FOR SELECT
    TO nova_meta_query,nova_meta_proxy USING (nova_meta.ml_actor_bound());
CREATE POLICY ml_prediction_usage_import ON nova_meta.ml_prediction_usage FOR ALL
    TO nova_meta_owner
    USING ((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton))
    WITH CHECK ((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton));
GRANT SELECT ON nova_meta.ml_prediction_usage TO nova_meta_web,nova_meta_query,nova_meta_proxy;
GRANT INSERT (model_id,version,hour,mode,calls,predictions,duration_ms),
    UPDATE (calls,predictions,duration_ms)
    ON nova_meta.ml_prediction_usage TO nova_meta_web,nova_meta_query,nova_meta_proxy;

-- Counters only grow.
CREATE FUNCTION nova_meta.ml_usage_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    IF current_user='nova_meta_owner' AND session_user='nova_meta_migrator' THEN
        RETURN NEW;
    END IF;
    IF NEW.calls<OLD.calls OR NEW.predictions<OLD.predictions OR NEW.duration_ms<OLD.duration_ms THEN
        RAISE EXCEPTION 'Usage counters only grow' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.ml_usage_guard() FROM PUBLIC;
CREATE TRIGGER ml_prediction_usage_row_guard BEFORE UPDATE ON nova_meta.ml_prediction_usage
    FOR EACH ROW EXECUTE FUNCTION nova_meta.ml_usage_guard();
CREATE TRIGGER ml_prediction_usage_write_guard
    BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON nova_meta.ml_prediction_usage
    FOR EACH STATEMENT EXECUTE FUNCTION nova_meta.ml_write_guard();

ALTER TABLE nova_meta.config_ml_jobs
    ADD COLUMN progress smallint CHECK (progress BETWEEN 0 AND 100);
GRANT SELECT (progress) ON nova_meta.config_ml_jobs TO nova_meta_web,nova_meta_query;
GRANT UPDATE (progress) ON nova_meta.config_ml_jobs TO nova_meta_ml;
