-- Reverses 0068_nova_policy_roles.sql. Run only by the metadata migrator
-- (--revert 68), in maintenance, as the schema owner. The role audit history
-- stays in nova_meta.audit_log, and the store revision (0066) keeps its value.
DROP POLICY nova_policy_revision_reader ON nova_meta.nova_policy_revision;
DROP TABLE nova_meta.nova_role_grants;
DROP TABLE nova_meta.nova_roles;
DROP FUNCTION nova_meta.policy_store_roles();
DROP FUNCTION nova_meta.revoke_role_from_role(text,text);
DROP FUNCTION nova_meta.grant_role_to_role(text,text);
DROP FUNCTION nova_meta.drop_role(text,bigint);
DROP FUNCTION nova_meta.set_role_comment(text,text,bigint);
DROP FUNCTION nova_meta.create_role(text,text);
DROP FUNCTION nova_meta.audit_nova_role();
DROP FUNCTION nova_meta.policy_store_role_name(text);
DROP FUNCTION nova_meta.policy_store_role_change();
DROP FUNCTION nova_meta.policy_store_reader();
DROP FUNCTION nova_meta.policy_store_role_administrator();
