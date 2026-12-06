-- Where each Semantic View metric is used (LakeSpace frames 15 "Used in" and
-- 15f "Used by"). Coordinator decision, 6 December 2026: a place uses a metric
-- when its definition references it, whether or not anyone ran it lately.
--
-- semantic_metric_references holds one row per (view, metric, place):
--   agent      an agent answering from the view (config_agents.semantic_view_ids
--              and semantic_model_ids). It may use every metric of the view, so
--              its row has no metric_name and counts for each metric.
--   dashboard  a native dashboard whose current draft reaches, through its
--              charts, a dataset with a semantic source that selects the metric
--   sql_file   a workspace SQL file whose saved text names the metric in a
--              SEMANTIC_VIEW(...) or FROM SEMANTIC clause; the web process
--              writes these rows in the same transaction that saves the file
--
-- Triggers keep agent and dashboard rows current from their own definitions,
-- so no writer keeps a second copy: an agent's rows change with its view list,
-- a dashboard's when its draft changes (checked at commit, after its revision
-- and dependency rows exist) and both disappear when the agent is deleted or
-- the dashboard removed. Deleting a workspace file removes its rows. Agents
-- and dashboards that exist when this runs are indexed below; SQL files are
-- indexed when next saved and by the one-time job in
-- app.modules.intelligence.metric_references.
--
-- Reading:
--   semantic_metric_reference_counts(view_id, metrics) counts every place for
--   each metric, for everyone, and returns nothing else (no id, no name). It
--   counts only views the caller may see (semantic_view_counted, 0091).
--   semantic_metric_places(view_id, metric) lists only the places the caller
--   can open, by name: agents they may use, dashboards they may view, files in
--   workspaces they belong to.

CREATE TABLE nova_meta.semantic_metric_references (
    view_id varchar(64) NOT NULL CHECK (octet_length(view_id)<=64),
    metric_name varchar(128) CHECK (octet_length(metric_name)<=128),
    place_kind varchar(16) NOT NULL CHECK (place_kind IN ('agent','dashboard','sql_file')),
    place_id varchar(128) NOT NULL CHECK (octet_length(place_id)<=128),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((place_kind='agent')=(metric_name IS NULL))
);
CREATE UNIQUE INDEX semantic_metric_references_key ON nova_meta.semantic_metric_references
    (view_id,coalesce(metric_name,''),place_kind,place_id);
CREATE INDEX semantic_metric_references_place ON nova_meta.semantic_metric_references
    (place_kind,place_id);
ALTER TABLE nova_meta.semantic_metric_references ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.semantic_metric_references FORCE ROW LEVEL SECURITY;

-- The owner writes only through the triggers and this migration; no workload
-- logs in as the owner.
CREATE POLICY semantic_metric_references_owner ON nova_meta.semantic_metric_references
    FOR ALL TO nova_meta_owner USING (true) WITH CHECK (true);
-- A file's rows, written by whoever may edit the file.
CREATE POLICY semantic_metric_references_file_insert ON nova_meta.semantic_metric_references
    FOR INSERT TO nova_meta_web WITH CHECK (nova_meta.intelligence_actor_bound()
        AND place_kind='sql_file' AND EXISTS (SELECT 1 FROM nova_meta.config_workspace_entries e
            WHERE e.id=place_id AND NOT e.is_deleted
              AND nova_meta.workspace_namespace_permission(e.user_name) IN ('owner','edit')));
CREATE POLICY semantic_metric_references_file_delete ON nova_meta.semantic_metric_references
    FOR DELETE TO nova_meta_web USING (nova_meta.intelligence_actor_bound()
        AND place_kind='sql_file' AND EXISTS (SELECT 1 FROM nova_meta.config_workspace_entries e
            WHERE e.id=place_id AND NOT e.is_deleted
              AND nova_meta.workspace_namespace_permission(e.user_name) IN ('owner','edit')));
-- A DELETE that names columns needs SELECT; the same rows, a file's own.
CREATE POLICY semantic_metric_references_file_select ON nova_meta.semantic_metric_references
    FOR SELECT TO nova_meta_web USING (nova_meta.intelligence_actor_bound()
        AND place_kind='sql_file' AND EXISTS (SELECT 1 FROM nova_meta.config_workspace_entries e
            WHERE e.id=place_id AND NOT e.is_deleted
              AND nova_meta.workspace_namespace_permission(e.user_name) IN ('owner','edit')));
GRANT SELECT,INSERT,DELETE ON nova_meta.semantic_metric_references TO nova_meta_web;

-- ── Agents ──────────────────────────────────────────────────────────────────
CREATE FUNCTION nova_meta.semantic_agent_views(view_ids jsonb, model_ids jsonb)
RETURNS SETOF varchar LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $body$
    SELECT DISTINCT left(value,64)::varchar FROM (
        SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(view_ids)='array' THEN view_ids ELSE '[]' END)
        UNION ALL
        SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(model_ids)='array' THEN model_ids ELSE '[]' END)
    ) AS ids(value) WHERE value<>''
$body$;
REVOKE ALL ON FUNCTION nova_meta.semantic_agent_views(jsonb,jsonb) FROM PUBLIC;

CREATE FUNCTION nova_meta.semantic_agent_references() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    IF TG_OP IN ('UPDATE','DELETE') THEN
        DELETE FROM nova_meta.semantic_metric_references
            WHERE place_kind='agent' AND place_id=OLD.agent_id;
    END IF;
    IF TG_OP IN ('INSERT','UPDATE') THEN
        INSERT INTO nova_meta.semantic_metric_references (view_id,metric_name,place_kind,place_id)
        SELECT v,NULL,'agent',NEW.agent_id
        FROM nova_meta.semantic_agent_views(NEW.semantic_view_ids,NEW.semantic_model_ids) v
        ON CONFLICT DO NOTHING;
    END IF;
    RETURN NULL;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.semantic_agent_references() FROM PUBLIC;
CREATE TRIGGER semantic_agent_references
    AFTER INSERT OR DELETE OR UPDATE OF agent_id,semantic_view_ids,semantic_model_ids
    ON nova_meta.config_agents FOR EACH ROW EXECUTE FUNCTION nova_meta.semantic_agent_references();

-- ── Dashboards ──────────────────────────────────────────────────────────────
-- The (view, metric) pairs a dashboard's current draft reaches: its charts,
-- their datasets, and each semantic source's metrics.
CREATE FUNCTION nova_meta.semantic_dashboard_metrics(dashboard uuid)
RETURNS TABLE(view_id varchar, metric_name varchar)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
    WITH RECURSIVE reached(resource_id,revision,depth) AS (
        SELECT r.resource_id,r.draft_revision,0 FROM nova_meta.viz_resources r
        WHERE r.resource_id=dashboard AND r.kind='dashboard' AND r.deleted_at IS NULL
        UNION
        SELECT d.depends_on,d.depends_revision,reached.depth+1
        FROM nova_meta.viz_revision_dependencies d
        JOIN reached ON d.resource_id=reached.resource_id AND d.revision=reached.revision
        WHERE reached.depth<4
    )
    SELECT DISTINCT left(src->>'model_id',64)::varchar,left(metric,128)::varchar
    FROM reached
    JOIN nova_meta.viz_revisions v ON v.resource_id=reached.resource_id AND v.revision=reached.revision
    CROSS JOIN LATERAL jsonb_path_query(v.definition,'$.** ? (@.kind == "semantic_model")') AS s(src)
    CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(src->'metrics')='array' THEN src->'metrics' ELSE '[]' END) AS m(metric)
    WHERE coalesce(src->>'model_id','')<>''
$body$;
REVOKE ALL ON FUNCTION nova_meta.semantic_dashboard_metrics(uuid) FROM PUBLIC;

CREATE FUNCTION nova_meta.semantic_dashboard_references() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    DELETE FROM nova_meta.semantic_metric_references
        WHERE place_kind='dashboard' AND place_id=NEW.resource_id::text;
    INSERT INTO nova_meta.semantic_metric_references (view_id,metric_name,place_kind,place_id)
    SELECT m.view_id,m.metric_name,'dashboard',NEW.resource_id::text
    FROM nova_meta.semantic_dashboard_metrics(NEW.resource_id) m
    ON CONFLICT DO NOTHING;
    RETURN NULL;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.semantic_dashboard_references() FROM PUBLIC;
-- At commit: a new draft's revision and dependency rows are written in the
-- same transaction, after the resource row moves to it.
CREATE CONSTRAINT TRIGGER semantic_dashboard_references
    AFTER INSERT OR UPDATE OF draft_revision,deleted_at ON nova_meta.viz_resources
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.kind='dashboard')
    EXECUTE FUNCTION nova_meta.semantic_dashboard_references();

-- ── Workspace files ─────────────────────────────────────────────────────────
CREATE FUNCTION nova_meta.semantic_file_references_removed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    DELETE FROM nova_meta.semantic_metric_references
        WHERE place_kind='sql_file' AND place_id=NEW.id;
    RETURN NULL;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.semantic_file_references_removed() FROM PUBLIC;
CREATE TRIGGER semantic_file_references_removed
    AFTER UPDATE OF is_deleted ON nova_meta.config_workspace_entries
    FOR EACH ROW WHEN (NEW.is_deleted AND NOT OLD.is_deleted)
    EXECUTE FUNCTION nova_meta.semantic_file_references_removed();

-- ── Counting ────────────────────────────────────────────────────────────────
CREATE FUNCTION nova_meta.semantic_metric_reference_counts(counted_view varchar, metrics varchar[])
RETURNS TABLE(metric_name varchar, places bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
DECLARE visible boolean;
BEGIN
    IF session_user<>'nova_meta_web' OR NOT nova_meta.intelligence_actor_bound() THEN
        RAISE EXCEPTION 'Metric references unavailable' USING ERRCODE='42501';
    END IF;
    IF metrics IS NULL OR cardinality(metrics)>500 THEN
        RAISE EXCEPTION 'Between none and 500 metrics are required' USING ERRCODE='22023';
    END IF;
    PERFORM set_config('nova.semantic_query_count','on',true);
    visible := nova_meta.semantic_view_counted(counted_view);
    PERFORM set_config('nova.semantic_query_count','off',true);
    IF NOT visible THEN RETURN; END IF;
    RETURN QUERY
    SELECT m,(SELECT count(DISTINCT (r.place_kind,r.place_id))
              FROM nova_meta.semantic_metric_references r
              WHERE r.view_id=counted_view AND (r.metric_name=m OR r.metric_name IS NULL))
    FROM unnest(metrics) AS m
    ORDER BY m;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.semantic_metric_reference_counts(varchar,varchar[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.semantic_metric_reference_counts(varchar,varchar[]) TO nova_meta_web;

-- ── Listing ─────────────────────────────────────────────────────────────────
-- The places using one metric that the caller can open, by name: agents they
-- may use, dashboards they may view (the published title, else the draft's),
-- SQL files in workspaces they belong to. Workspace entries are read past
-- their row policy only while this function has the setting on.
CREATE POLICY config_workspace_entries_metric_places ON nova_meta.config_workspace_entries
    FOR SELECT TO nova_meta_owner USING (session_user='nova_meta_web'
        AND current_setting('nova.semantic_reference_list',true)='on');

CREATE FUNCTION nova_meta.semantic_metric_places(listed_view varchar, listed_metric varchar)
RETURNS TABLE(place_kind varchar, place_id varchar, place_name text, place_owner varchar,
              widgets integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
DECLARE visible boolean;
BEGIN
    IF session_user<>'nova_meta_web' OR NOT nova_meta.intelligence_actor_bound() THEN
        RAISE EXCEPTION 'Metric references unavailable' USING ERRCODE='42501';
    END IF;
    PERFORM set_config('nova.semantic_query_count','on',true);
    visible := nova_meta.semantic_view_counted(listed_view);
    PERFORM set_config('nova.semantic_query_count','off',true);
    IF NOT visible THEN RETURN; END IF;
    PERFORM set_config('nova.semantic_reference_list','on',true);
    RETURN QUERY
    WITH refs AS (
        SELECT DISTINCT r.place_kind,r.place_id FROM nova_meta.semantic_metric_references r
        WHERE r.view_id=listed_view AND (r.metric_name=listed_metric OR r.metric_name IS NULL)
    ), dashboards AS (
        SELECT refs.place_id,v.definition,res.owner_name FROM refs
        JOIN nova_meta.viz_resources res ON res.resource_id::text=refs.place_id AND res.deleted_at IS NULL
        LEFT JOIN nova_meta.viz_publications p ON p.publication_id=res.current_publication_id
        JOIN nova_meta.viz_revisions v ON v.resource_id=res.resource_id
            AND v.revision=coalesce(p.revision,res.draft_revision)
        WHERE refs.place_kind='dashboard' AND refs.place_id ~ '^[0-9a-f-]{36}$'
          AND nova_meta.viz_can(res.resource_id,'view')
    )
    SELECT 'agent'::varchar,a.agent_id,a.name::text,a.owner_name,NULL::integer
    FROM refs JOIN nova_meta.config_agents a ON a.agent_id=refs.place_id
    WHERE refs.place_kind='agent' AND nova_meta.agent_memory_agent_visible(a.agent_id)
    UNION ALL
    SELECT 'dashboard'::varchar,d.place_id,coalesce(d.definition->>'title',''),d.owner_name,
        jsonb_array_length(jsonb_path_query_array(d.definition,'$.** ? (exists(@.chart_id))'))
    FROM dashboards d
    UNION ALL
    SELECT 'sql_file'::varchar,e.id,e.name::text,e.user_name,NULL::integer
    FROM refs JOIN nova_meta.config_workspace_entries e ON e.id=refs.place_id AND NOT e.is_deleted
    WHERE refs.place_kind='sql_file' AND nova_meta.workspace_namespace_permission(e.user_name) IS NOT NULL
    ORDER BY 1,3,2;
    PERFORM set_config('nova.semantic_reference_list','off',true);
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.semantic_metric_places(varchar,varchar) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.semantic_metric_places(varchar,varchar) TO nova_meta_web;

-- ── Existing agents and dashboards ──────────────────────────────────────────
INSERT INTO nova_meta.semantic_metric_references (view_id,metric_name,place_kind,place_id)
SELECT v,NULL,'agent',a.agent_id FROM nova_meta.config_agents a
CROSS JOIN LATERAL nova_meta.semantic_agent_views(a.semantic_view_ids,a.semantic_model_ids) v
ON CONFLICT DO NOTHING;
INSERT INTO nova_meta.semantic_metric_references (view_id,metric_name,place_kind,place_id)
SELECT m.view_id,m.metric_name,'dashboard',r.resource_id::text FROM nova_meta.viz_resources r
CROSS JOIN LATERAL nova_meta.semantic_dashboard_metrics(r.resource_id) m
WHERE r.kind='dashboard' AND r.deleted_at IS NULL
ON CONFLICT DO NOTHING;
