-- Reverses 0070_nova_policy_impersonation.sql. Run only by the metadata
-- migrator (--revert 70), in maintenance, as the schema owner. The
-- impersonation audit history stays in nova_meta.audit_log and the store
-- revision (0066) keeps its value.
DROP FUNCTION nova_meta.policy_store_impersonations();
DROP FUNCTION nova_meta.revoke_impersonation(text,text);
DROP FUNCTION nova_meta.grant_impersonation(text,text);
DROP FUNCTION nova_meta.policy_store_impersonation_change(text);
DROP TABLE nova_meta.nova_impersonation_grants;
DROP FUNCTION nova_meta.audit_nova_impersonation();
