-- Frame 15d (Semantic View · Versions): "Changed 1 metric · 6 dashboards
-- affected". A version's impact is the number of distinct dashboards that use
-- any of the metrics it changed, for everyone, from the 0092 reference index.
--
-- Like semantic_metric_reference_counts this is content free: it returns one
-- number, only for a view the caller may see, and never names a dashboard.
-- A dashboard that reads the whole view (metric_name NULL) uses every metric.

CREATE FUNCTION nova_meta.semantic_metric_dashboard_impact(counted_view varchar, metrics varchar[])
RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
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
    IF NOT visible THEN RETURN NULL; END IF;
    IF cardinality(metrics)=0 THEN RETURN 0; END IF;
    RETURN (SELECT count(DISTINCT r.place_id)
            FROM nova_meta.semantic_metric_references r
            WHERE r.view_id=counted_view AND r.place_kind='dashboard'
              AND (r.metric_name=ANY(metrics) OR r.metric_name IS NULL));
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.semantic_metric_dashboard_impact(varchar,varchar[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.semantic_metric_dashboard_impact(varchar,varchar[]) TO nova_meta_web;
