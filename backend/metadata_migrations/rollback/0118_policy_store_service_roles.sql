-- Reverses 0118_policy_store_service_roles.sql. Run only by the metadata
-- migrator (--revert 118), in maintenance, as the schema owner. The roles stay
-- with their grants and become ordinary roles an administrator may drop; as
-- in the forward migration, the change writes no audit event.
ALTER TABLE nova_meta.nova_roles DISABLE TRIGGER nova_roles_audit;
UPDATE nova_meta.nova_roles SET built_in=false
 WHERE role_name IN ('syntax_analysis','ai_search');
ALTER TABLE nova_meta.nova_roles ENABLE TRIGGER nova_roles_audit;
PERFORM nova_meta.policy_store_bump();
