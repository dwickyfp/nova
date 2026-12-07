-- The app's service roles in the policy store (W5 R2): with policy_store the
-- store is the gateway's only source of grants, so the roles the gateway
-- configuration names for the app's service principals exist here and are
-- built in, as accountadmin is (0068).
--
-- * syntax_analysis: the syntax analysis service (svc_syntax, W5 R11). It
--   holds no privilege; the gateway lets it ask only for analysis that reads
--   no catalog and no data.
-- * ai_search: the AI Search service (svc_ai_search, W5 R1). It owns the AI
--   Search projection schema and its tables. USAGE and CREATE SCHEMA on the
--   engine database, and SELECT on each indexed source, are granted by an
--   administrator: the database names are the deployment's (W5 step 6).
-- * Built in: never dropped or commented on (0068's guards). A role of either
--   name an administrator created before this migration becomes built in and
--   keeps its grants and inheritance.
-- * Like accountadmin in 0068, the seed is not a governed action and writes
--   no audit event: the audit trigger refuses a row without an actor, so it
--   is off for this statement only, inside the migration's transaction.
-- * The store revision is bumped so a running gateway reads the roles again.
--
-- Reversal: rollback/0118_policy_store_service_roles.sql (metadata migrator --revert 118).
ALTER TABLE nova_meta.nova_roles DISABLE TRIGGER nova_roles_audit;
INSERT INTO nova_meta.nova_roles (role_name,built_in,created_by,updated_by)
VALUES ('syntax_analysis',true,'nova-migration','nova-migration'),
       ('ai_search',true,'nova-migration','nova-migration')
ON CONFLICT (role_name) DO UPDATE SET built_in=true;
ALTER TABLE nova_meta.nova_roles ENABLE TRIGGER nova_roles_audit;
PERFORM nova_meta.policy_store_bump();
