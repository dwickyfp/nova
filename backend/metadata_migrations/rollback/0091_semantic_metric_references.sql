-- Reverses 0091_semantic_metric_references.sql. Run only by the metadata
-- migrator (--revert 91), in maintenance, as the schema owner. The index is
-- derived from agents, dashboards and saved files, so nothing is lost; the
-- Semantic View page shows no "Used in" figures again.
DROP FUNCTION nova_meta.semantic_metric_places(varchar,varchar);
DROP POLICY config_workspace_entries_metric_places ON nova_meta.config_workspace_entries;
DROP FUNCTION nova_meta.semantic_metric_reference_counts(varchar,varchar[]);
DROP TRIGGER semantic_file_references_removed ON nova_meta.config_workspace_entries;
DROP FUNCTION nova_meta.semantic_file_references_removed();
DROP TRIGGER semantic_dashboard_references ON nova_meta.viz_resources;
DROP FUNCTION nova_meta.semantic_dashboard_references();
DROP FUNCTION nova_meta.semantic_dashboard_metrics(uuid);
DROP TRIGGER semantic_agent_references ON nova_meta.config_agents;
DROP FUNCTION nova_meta.semantic_agent_references();
DROP FUNCTION nova_meta.semantic_agent_views(jsonb,jsonb);
DROP TABLE nova_meta.semantic_metric_references;
