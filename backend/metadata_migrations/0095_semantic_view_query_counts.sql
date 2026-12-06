-- How often each Semantic View is queried (LakeSpace frame 14, "Queries · 7 d").
--
-- audit_semantic_query_usage rows stay personal: their row policy shows each
-- person only their own queries under the active role (0025). The Semantic
-- Views list shows how much each view is used by everyone, so
-- semantic_view_query_counts(view_ids) returns one count per view and nothing
-- else: never a person, a metric, a dimension or a filter shape.
--
-- It counts only views the caller may see in the metadata: a view that is not
-- deprecated and is either not private or the caller's own. The web process
-- passes only ids its own visibility check (source and entity access) already
-- returned, so the function never names a view the list would not show.
--   queries_7d: semantic queries of the view in the last seven days
-- A semantic query records the view id as its semantic_model_id.

-- Called only inside semantic_view_query_counts, as the schema owner, while the
-- setting below is on.
CREATE FUNCTION nova_meta.semantic_view_counted(view_id varchar) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT EXISTS (SELECT 1 FROM nova_meta.config_semantic_views v
        WHERE v.id=view_id AND v.status<>'DEPRECATED'
          AND (v.visibility IS DISTINCT FROM 'PRIVATE'
               OR v.owner_name=current_setting('nova.principal',true)))
$body$;
REVOKE ALL ON FUNCTION nova_meta.semantic_view_counted(varchar) FROM PUBLIC;

-- The function reads past the row policies through these owner-only policies.
-- They match only while the function itself has turned
-- nova.semantic_query_count on for an actor-bound web session, and usage only
-- for views that actor may see; no workload login runs as the schema owner.
CREATE POLICY config_semantic_views_query_counts ON nova_meta.config_semantic_views
    FOR SELECT TO nova_meta_owner USING (session_user='nova_meta_web'
        AND current_setting('nova.semantic_query_count',true)='on');
CREATE POLICY audit_semantic_query_usage_view_counts ON nova_meta.audit_semantic_query_usage
    FOR SELECT TO nova_meta_owner USING (session_user='nova_meta_web'
        AND current_setting('nova.semantic_query_count',true)='on'
        AND nova_meta.semantic_view_counted(semantic_model_id));

CREATE FUNCTION nova_meta.semantic_view_query_counts(view_ids varchar[])
RETURNS TABLE(view_id varchar, queries_7d bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
DECLARE visible varchar[]; now_at timestamptz := clock_timestamp();
BEGIN
    IF session_user<>'nova_meta_web' OR NOT nova_meta.intelligence_actor_bound() THEN
        RAISE EXCEPTION 'Semantic View usage unavailable' USING ERRCODE='42501';
    END IF;
    IF view_ids IS NULL OR cardinality(view_ids)>500 THEN
        RAISE EXCEPTION 'Between none and 500 views are required' USING ERRCODE='22023';
    END IF;
    PERFORM set_config('nova.semantic_query_count','on',true);
    SELECT coalesce(array_agg(DISTINCT v),'{}') INTO visible FROM unnest(view_ids) v
        WHERE nova_meta.semantic_view_counted(v);
    RETURN QUERY
    SELECT one,
        (SELECT count(*) FROM nova_meta.audit_semantic_query_usage u
            WHERE u.semantic_model_id=one AND u.created_at>=now_at-interval '7 days')
    FROM unnest(visible) AS one
    ORDER BY one;
    PERFORM set_config('nova.semantic_query_count','off',true);
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.semantic_view_query_counts(varchar[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.semantic_view_query_counts(varchar[]) TO nova_meta_web;
