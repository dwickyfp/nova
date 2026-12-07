-- Reverses 0098_semantic_metric_dashboard_impact.sql. Run only by the metadata
-- migrator (--revert 98), in maintenance, as the schema owner.
DROP FUNCTION nova_meta.semantic_metric_dashboard_impact(varchar,varchar[]);
