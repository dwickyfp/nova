-- Reverses 0069_nova_policy_privileges.sql. Run only by the metadata migrator
-- (--revert 69), in maintenance, as the schema owner. The privilege audit
-- history stays in nova_meta.audit_log and the store revision (0066) keeps
-- its value.
ALTER TABLE nova_meta.nova_user_roles DROP CONSTRAINT nova_user_roles_role_exists;
DROP FUNCTION nova_meta.policy_store_privileges();
DROP FUNCTION nova_meta.retire_object_privileges(uuid[]);
DROP FUNCTION nova_meta.revoke_scope_privilege(text,text,text,text,text,text,boolean);
DROP FUNCTION nova_meta.grant_scope_privilege(text,text,text,text,text,text,boolean);
DROP FUNCTION nova_meta.revoke_object_privilege(uuid,text,text,boolean);
DROP FUNCTION nova_meta.grant_object_privilege(uuid,text,text,text,boolean);
DROP TABLE nova_meta.nova_scope_privileges;
DROP TABLE nova_meta.nova_object_privileges;
DROP FUNCTION nova_meta.audit_nova_privilege();
DROP FUNCTION nova_meta.policy_store_revocable(text);
DROP FUNCTION nova_meta.policy_store_privilege_name(text);
DROP FUNCTION nova_meta.policy_store_may_grant_on(uuid,text);
DROP FUNCTION nova_meta.policy_store_privilege_valid(text,text);
