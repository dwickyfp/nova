-- Reverses 0065_nova_users.sql. Run only by the metadata migrator
-- (--revert 65), in maintenance, as the schema owner. The user store's audit
-- history stays in nova_meta.audit_log.
DROP TABLE nova_meta.nova_user_roles;
DROP TABLE nova_meta.nova_users;
DROP FUNCTION nova_meta.user_sign_in_recorded(text,bigint,boolean,text);
DROP FUNCTION nova_meta.user_sign_in_credential(text);
DROP FUNCTION nova_meta.audit_nova_user();
DROP FUNCTION nova_meta.nova_user_default_role_check();
DROP FUNCTION nova_meta.nova_user_role_guard();
DROP FUNCTION nova_meta.nova_user_guard();
DROP FUNCTION nova_meta.user_store_other_accountadmin(text);
DROP FUNCTION nova_meta.user_store_holds_accountadmin(text);
DROP FUNCTION nova_meta.user_store_sign_in_actor();
DROP FUNCTION nova_meta.user_store_self(text);
DROP FUNCTION nova_meta.user_store_accountadmin();
DROP FUNCTION nova_meta.user_store_administrator();
