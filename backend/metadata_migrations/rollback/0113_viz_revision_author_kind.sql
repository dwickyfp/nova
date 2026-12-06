REVOKE INSERT (author_kind) ON nova_meta.viz_revisions FROM nova_meta_web;
ALTER TABLE nova_meta.viz_revisions DROP COLUMN author_kind;
