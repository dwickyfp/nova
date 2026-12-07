-- Reverses 0121_admin_roles_any_case.sql. Run only by the metadata migrator
-- (--revert 121), in maintenance, as the schema owner: the checks compare the
-- role names exactly again, as 0024 defined them.
CREATE OR REPLACE FUNCTION nova_meta.apb_security_admin() RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT nova_meta.apb_actor_bound()
        AND current_setting('nova.principal_type',true)='USER'
        AND current_setting('nova.active_role',true) IN ('ACCOUNTADMIN','SECURITYADMIN','security_admin')
$body$;
CREATE OR REPLACE FUNCTION nova_meta.apb_account_admin() RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT nova_meta.apb_actor_bound()
        AND current_setting('nova.principal_type',true)='USER'
        AND current_setting('nova.active_role',true)='ACCOUNTADMIN'
$body$;
