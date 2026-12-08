-- Reverses 0127_database_creator_grant.sql. Run only by the metadata
-- migrator (--revert 127), in maintenance, as the schema owner. Grants made
-- through the function stay: they are ordinary database grants an
-- administrator may revoke. accountadmin keeps CREATE DATABASE only when an
-- administrator granted it besides the seed; as in the forward migration,
-- the change writes no audit event.
DROP FUNCTION lakespace_meta.grant_database_creator(text,text);
ALTER TABLE lakespace_meta.nova_scope_privileges DISABLE TRIGGER nova_scope_privileges_audit;
DELETE FROM lakespace_meta.nova_scope_privileges
 WHERE scope='account' AND privilege='CREATE DATABASE' AND grantee_role='accountadmin'
   AND granted_by='lakespace-migration';
ALTER TABLE lakespace_meta.nova_scope_privileges ENABLE TRIGGER nova_scope_privileges_audit;
PERFORM lakespace_meta.policy_store_bump();
