-- Reverses 0082_semantic_view_query_counts.sql. Run only by the metadata
-- migrator (--revert 82), in maintenance, as the schema owner. No usage is
-- stored by it, so none is lost; the list shows no query counts again.
DROP FUNCTION nova_meta.semantic_view_query_counts(varchar[]);
DROP POLICY audit_semantic_query_usage_view_counts ON nova_meta.audit_semantic_query_usage;
DROP POLICY config_semantic_views_query_counts ON nova_meta.config_semantic_views;
DROP FUNCTION nova_meta.semantic_view_counted(varchar);
