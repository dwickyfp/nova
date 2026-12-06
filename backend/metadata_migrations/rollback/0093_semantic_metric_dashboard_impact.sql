-- Reverses 0093_semantic_metric_dashboard_impact.sql. Run only by the metadata
-- migrator (--revert 93), in maintenance, as the schema owner.
DROP FUNCTION nova_meta.semantic_metric_dashboard_impact(varchar,varchar[]);
