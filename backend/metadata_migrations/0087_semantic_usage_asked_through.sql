-- Where a semantic question came from (LakeSpace frame 04q, "Asked through").
--
-- audit_semantic_query_usage gains two nullable columns the writer names:
-- asked_via is the channel (astro: the Astro assistant; chat: a Studio agent;
-- dashboard: a question asked from a dashboard on screen; sql: SEMANTIC_VIEW
-- SQL) and asked_via_id the agent or dashboard id. Names are not stored: the
-- reader resolves them as the caller, so a renamed agent shows its current
-- name and an agent or dashboard the caller cannot open is not named. Existing
-- rows keep NULL, read as "not recorded". The row guard from 0025 still binds
-- each row to the caller; the column grants add the two columns to the
-- existing writers (web, agent).
ALTER TABLE nova_meta.audit_semantic_query_usage
    ADD COLUMN asked_via varchar(16) CHECK (asked_via IN ('astro','chat','dashboard','sql')),
    ADD COLUMN asked_via_id varchar(128) CHECK (octet_length(asked_via_id)<=128),
    ADD CONSTRAINT audit_semantic_query_usage_asked_via_id
        CHECK (asked_via_id IS NULL OR asked_via IN ('chat','dashboard'));

GRANT INSERT (asked_via,asked_via_id) ON nova_meta.audit_semantic_query_usage
    TO nova_meta_web,nova_meta_agent;
