-- Reverses 0093_semantic_version_authors.sql. Run only by the metadata
-- migrator (--revert 93), in maintenance, as the schema owner. The author,
-- note and restore link of each version are dropped; definitions are kept.
DROP TRIGGER config_semantic_view_versions_author ON nova_meta.config_semantic_view_versions;
DROP FUNCTION nova_meta.semantic_version_author();
REVOKE INSERT (change_note,restored_from)
    ON nova_meta.config_semantic_view_versions FROM nova_meta_web,nova_meta_agent;
ALTER TABLE nova_meta.config_semantic_view_versions
    DROP COLUMN restored_from,
    DROP COLUMN change_note,
    DROP COLUMN created_by;
