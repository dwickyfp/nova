-- Administrator roles in any case (W5, LakeSpace only engine). A LakeSpace
-- session carries its active role folded to lower case (ADR-002 Q1,
-- auth/user_store.py), so the 0024 checks that compare ACCOUNTADMIN,
-- SECURITYADMIN and security_admin exactly refused every LakeSpace
-- administrator in the access-control, agent tool-policy and skill-sharing
-- rules. The checks now compare the folded name, as
-- user_store_administrator() (0065) does. The same roles qualify; none is
-- added.
--
-- Reversal: rollback/0121_admin_roles_any_case.sql (metadata migrator --revert 121).

CREATE OR REPLACE FUNCTION nova_meta.apb_security_admin() RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT nova_meta.apb_actor_bound()
        AND current_setting('nova.principal_type',true)='USER'
        AND lower(current_setting('nova.active_role',true))
            IN ('accountadmin','securityadmin','security_admin')
$body$;
CREATE OR REPLACE FUNCTION nova_meta.apb_account_admin() RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT nova_meta.apb_actor_bound()
        AND current_setting('nova.principal_type',true)='USER'
        AND lower(current_setting('nova.active_role',true))='accountadmin'
$body$;
