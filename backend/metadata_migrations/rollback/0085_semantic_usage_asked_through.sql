-- Reverses 0085_semantic_usage_asked_through.sql. Run only by the metadata
-- migrator (--revert 85), in maintenance, as the schema owner. Usage rows stay;
-- only where each question came from is lost.
REVOKE INSERT (asked_via,asked_via_id) ON nova_meta.audit_semantic_query_usage
    FROM nova_meta_web,nova_meta_agent;
ALTER TABLE nova_meta.audit_semantic_query_usage
    DROP CONSTRAINT audit_semantic_query_usage_asked_via_id,
    DROP COLUMN asked_via_id,
    DROP COLUMN asked_via;
