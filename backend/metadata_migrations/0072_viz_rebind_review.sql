-- A window belongs to one frozen catalog. Rehearsal receipts cannot be reused
-- in the final window; production object IDs exist only after W5 step 6.
CREATE TABLE nova_meta.viz_rebind_windows (
    window_id uuid PRIMARY KEY,
    purpose text NOT NULL CHECK (purpose IN ('rehearsal','cutover')),
    deadline timestamptz NOT NULL,
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    outcome text CHECK (outcome IN ('approved','rollback')),
    CHECK (deadline > started_at)
);
CREATE UNIQUE INDEX viz_rebind_one_open ON nova_meta.viz_rebind_windows ((true))
    WHERE outcome IS NULL;

-- Read as the metadata owner by the one-shot inventory command. Include
-- all retained publications of live roots, even when a newer publication exists.
CREATE VIEW nova_meta.viz_rebind_live_pins AS
WITH RECURSIVE pins(resource_id,revision,root_id,publication_id,chart_id) AS (
    SELECT resource_id,draft_revision,resource_id,NULL::uuid,
           CASE WHEN kind='chart' THEN resource_id END
    FROM nova_meta.viz_resources WHERE deleted_at IS NULL
    UNION
    SELECT p.resource_id,p.revision,p.resource_id,p.publication_id,
           CASE WHEN r.kind='chart' THEN r.resource_id END
    FROM nova_meta.viz_publications p JOIN nova_meta.viz_resources r USING(resource_id)
    WHERE r.deleted_at IS NULL
    UNION
    SELECT e.depends_on,e.depends_revision,p.root_id,p.publication_id,
           CASE WHEN child.kind='chart' THEN child.resource_id ELSE p.chart_id END
    FROM pins p JOIN nova_meta.viz_revision_dependencies e USING(resource_id,revision)
    JOIN nova_meta.viz_resources child ON child.resource_id=e.depends_on
)
SELECT * FROM pins;

CREATE VIEW nova_meta.viz_rebind_archival AS
SELECT p.publication_id,p.resource_id,p.revision,r.owner_name
FROM nova_meta.viz_publications p JOIN nova_meta.viz_resources r USING(resource_id)
WHERE r.deleted_at IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM nova_meta.viz_rebind_live_pins live
    WHERE (live.resource_id,live.revision)=(p.resource_id,p.revision)
);

CREATE VIEW nova_meta.viz_rebind_inventory AS
SELECT DISTINCT p.resource_id AS dataset_id,p.revision,d.owner_name AS dataset_owner,
       p.root_id AS resource_id,r.kind,r.owner_name,p.publication_id,p.chart_id,c.owner_name AS chart_owner
FROM nova_meta.viz_rebind_live_pins p JOIN nova_meta.viz_resources d ON d.resource_id=p.resource_id
JOIN nova_meta.viz_resources r ON r.resource_id=p.root_id
LEFT JOIN nova_meta.viz_resources c ON c.resource_id=p.chart_id
JOIN nova_meta.viz_revisions v ON (v.resource_id,v.revision)=(p.resource_id,p.revision)
WHERE d.kind='dataset'
AND v.definition->'source'->>'kind' IS DISTINCT FROM 'dashboard_local_metric_view';

CREATE TABLE nova_meta.viz_rebind_receipts (
    window_id uuid NOT NULL REFERENCES nova_meta.viz_rebind_windows,
    dataset_id uuid NOT NULL,
    revision bigint NOT NULL,
    metadata_revision bigint NOT NULL CHECK (metadata_revision>0),
    proposal_digest text NOT NULL CHECK (proposal_digest ~ '^[0-9a-f]{64}$'),
    field_index integer NOT NULL CHECK (field_index BETWEEN 0 AND 1023),
    field_count integer NOT NULL CHECK (field_count BETWEEN 1 AND 1024 AND field_index<field_count),
    exact_match boolean NOT NULL,
    actor_name varchar(128) NOT NULL DEFAULT current_setting('nova.principal'),
    actor_role varchar(128) NOT NULL DEFAULT current_setting('nova.active_role'),
    session_id text NOT NULL DEFAULT current_setting('nova.session_id'),
    security_context_version bigint NOT NULL DEFAULT current_setting('nova.security_context_version')::bigint,
    approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY(window_id,dataset_id,revision,proposal_digest,field_index),
    FOREIGN KEY(dataset_id,revision) REFERENCES nova_meta.viz_revisions(resource_id,revision)
);
ALTER TABLE nova_meta.viz_rebind_windows ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.viz_rebind_windows FORCE ROW LEVEL SECURITY;
CREATE POLICY viz_rebind_window_operator ON nova_meta.viz_rebind_windows TO nova_meta_owner
    USING (true) WITH CHECK (true);
CREATE POLICY viz_rebind_window_read ON nova_meta.viz_rebind_windows FOR SELECT TO nova_meta_web
    USING (nova_meta.viz_actor_valid());
GRANT SELECT ON nova_meta.viz_rebind_windows TO nova_meta_web;
ALTER TABLE nova_meta.viz_rebind_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.viz_rebind_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY viz_rebind_receipt_operator ON nova_meta.viz_rebind_receipts FOR SELECT
    TO nova_meta_owner USING (true);
CREATE POLICY viz_rebind_receipt_read ON nova_meta.viz_rebind_receipts FOR SELECT TO nova_meta_web
    USING (nova_meta.viz_actor_valid() AND actor_name=current_setting('nova.principal',true));
CREATE POLICY viz_rebind_receipt_write ON nova_meta.viz_rebind_receipts FOR INSERT TO nova_meta_web
    WITH CHECK (nova_meta.viz_actor_valid() AND EXISTS (
        SELECT 1 FROM nova_meta.viz_resources r WHERE r.resource_id=dataset_id
            AND r.metadata_revision=viz_rebind_receipts.metadata_revision
            AND r.kind='dataset' AND r.owner_name=current_setting('nova.principal',true)
    ) AND EXISTS (SELECT 1 FROM nova_meta.viz_rebind_windows w
        WHERE w.window_id=viz_rebind_receipts.window_id AND w.outcome IS NULL
            AND w.deadline>clock_timestamp()));
GRANT SELECT ON nova_meta.viz_rebind_receipts TO nova_meta_web;
GRANT INSERT(window_id,dataset_id,revision,metadata_revision,proposal_digest,field_index,field_count,exact_match)
    ON nova_meta.viz_rebind_receipts TO nova_meta_web;

-- The step 9 receipt keeps archival status after an administrative restore.
-- Editors may inspect the retired definition to author a reviewed replacement.
CREATE TABLE nova_meta.viz_archival_publications (
    publication_id uuid PRIMARY KEY REFERENCES nova_meta.viz_publications(publication_id),
    resource_id uuid NOT NULL,
    revision bigint NOT NULL,
    window_id uuid NOT NULL REFERENCES nova_meta.viz_rebind_windows,
    FOREIGN KEY(resource_id,revision) REFERENCES nova_meta.viz_revisions(resource_id,revision)
);
CREATE INDEX viz_archival_revision ON nova_meta.viz_archival_publications(resource_id,revision);
ALTER TABLE nova_meta.viz_archival_publications ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.viz_archival_publications FORCE ROW LEVEL SECURITY;
CREATE POLICY viz_archive_operator ON nova_meta.viz_archival_publications TO nova_meta_owner
    USING (true) WITH CHECK (true);
CREATE POLICY viz_archive_read ON nova_meta.viz_archival_publications FOR SELECT
    TO nova_meta_web,nova_meta_query,nova_meta_agent
    USING (nova_meta.viz_can(resource_id,'view') OR nova_meta.viz_can(resource_id,'edit'));
GRANT SELECT ON nova_meta.viz_archival_publications TO nova_meta_web,nova_meta_query,nova_meta_agent;
