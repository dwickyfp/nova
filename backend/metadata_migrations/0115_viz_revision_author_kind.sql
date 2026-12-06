-- D10b "By Astro": who drafted a dashboard or chart revision. The number is
-- local to this branch and is renumbered when the branch is rebased.
--
-- A revision is always saved under the signed-in person's principal
-- (author_name). author_kind only records whether the person saved their own
-- edit or accepted a change Astro drafted, so Version history can filter
-- "By Astro". It grants nothing and is not used for authorization.
ALTER TABLE nova_meta.viz_revisions
    ADD COLUMN author_kind varchar(16) NOT NULL DEFAULT 'person'
        CHECK (author_kind IN ('person', 'astro'));

GRANT INSERT (author_kind) ON nova_meta.viz_revisions TO nova_meta_web;
