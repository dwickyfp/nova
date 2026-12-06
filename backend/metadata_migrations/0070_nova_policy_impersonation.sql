-- Who may act as which user (ADR-003 D1.1, R7): the policy store's
-- IMPERSONATE grants. The task worker acts as a task's owner only when its
-- role holds IMPERSONATE on that user (IDENTITY_ASSERTION.md); the gateway
-- reads these grants from here, and from nowhere else. Prepared for the Nova
-- engine; StarRocks keeps running tasks until the W5 cutover.
--
-- * A grant names a role of nova_roles (0068) and a user of nova_users
--   (0065). Dropping the role or the user drops its grants, each audited.
-- * Who grants: an administrator (accountadmin, securityadmin, user_admin or
--   security_admin) on the web login. Acting as a user who holds
--   accountadmin is granted and revoked by an accountadmin actor only.
-- * Every change bumps the store revision (0066) and is audited in the same
--   transaction (GRANT_IMPERSONATION, REVOKE_IMPERSONATION). The engine's
--   policy reader (SERVICE 'nova-policy' on the maintenance login) and
--   administrators read them with policy_store_impersonations().
--
-- Reversal: rollback/0070_nova_policy_impersonation.sql (metadata migrator --revert 70).

CREATE TABLE nova_meta.nova_impersonation_grants (
    grantee_role varchar(128) NOT NULL
        REFERENCES nova_meta.nova_roles(role_name) ON DELETE CASCADE,
    user_name varchar(128) NOT NULL
        REFERENCES nova_meta.nova_users(user_name) ON DELETE CASCADE,
    granted_by varchar(128) NOT NULL,
    granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (grantee_role, user_name)
);
CREATE INDEX nova_impersonation_grants_by_user
    ON nova_meta.nova_impersonation_grants(user_name);

ALTER TABLE nova_meta.nova_impersonation_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.nova_impersonation_grants FORCE ROW LEVEL SECURITY;
-- Only the owner, inside the functions below, touches the rows.
CREATE POLICY nova_impersonation_grants_owner ON nova_meta.nova_impersonation_grants
    TO nova_meta_owner USING (true) WITH CHECK (true);

CREATE FUNCTION nova_meta.audit_nova_impersonation() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
DECLARE row_data jsonb;
BEGIN
    row_data:=to_jsonb(CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END)
              - 'granted_at' - 'granted_by';
    INSERT INTO nova_meta.audit_log (query_id,event_type,object_type,object_name,action,status,
        decision,metadata_table,metadata_key,metadata_revision)
    VALUES (gen_random_uuid()::text,'metadata','nova_impersonation',row_data->>'user_name',
        CASE TG_OP WHEN 'INSERT' THEN 'GRANT_IMPERSONATION' ELSE 'REVOKE_IMPERSONATION' END,
        'SUCCESS','ALLOW',TG_TABLE_NAME,row_data,1);
    RETURN NULL;
END
$body$;
CREATE TRIGGER nova_impersonation_grants_audit
    AFTER INSERT OR DELETE ON nova_meta.nova_impersonation_grants
    FOR EACH ROW EXECUTE FUNCTION nova_meta.audit_nova_impersonation();

-- Refuses an actor that may not change who acts as p_user, and serialises
-- the change with the role changes of 0068.
CREATE FUNCTION nova_meta.policy_store_impersonation_change(p_user text) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $body$
BEGIN
    PERFORM nova_meta.policy_store_role_change();
    IF EXISTS(SELECT 1 FROM nova_meta.nova_user_roles
               WHERE user_name=p_user AND role_name='accountadmin')
       AND NOT nova_meta.user_store_accountadmin() THEN
        RAISE EXCEPTION 'protected role' USING ERRCODE='42501';
    END IF;
END
$body$;

-- GRANT IMPERSONATE ON USER u TO ROLE r: 'granted', or 'already_granted'.
CREATE FUNCTION nova_meta.grant_impersonation(p_user text, p_role text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE v_role text; changed integer;
BEGIN
    v_role:=nova_meta.policy_store_role_name(p_role);
    IF p_user IS NULL OR btrim(p_user)='' THEN
        RAISE EXCEPTION 'A user name is required' USING ERRCODE='22023';
    END IF;
    PERFORM nova_meta.policy_store_impersonation_change(p_user);
    INSERT INTO nova_meta.nova_impersonation_grants (grantee_role,user_name,granted_by)
    VALUES (v_role,p_user,current_setting('nova.principal',true))
    ON CONFLICT (grantee_role,user_name) DO NOTHING;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed=0 THEN
        RETURN 'already_granted';
    END IF;
    PERFORM nova_meta.policy_store_bump();
    RETURN 'granted';
END
$body$;

-- REVOKE IMPERSONATE ON USER u FROM ROLE r: 'revoked' or 'not_granted'.
CREATE FUNCTION nova_meta.revoke_impersonation(p_user text, p_role text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE v_role text; changed integer;
BEGIN
    v_role:=nova_meta.policy_store_role_name(p_role);
    IF p_user IS NULL OR btrim(p_user)='' THEN
        RAISE EXCEPTION 'A user name is required' USING ERRCODE='22023';
    END IF;
    PERFORM nova_meta.policy_store_impersonation_change(p_user);
    DELETE FROM nova_meta.nova_impersonation_grants
     WHERE grantee_role=v_role AND user_name=p_user;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed=0 THEN
        RETURN 'not_granted';
    END IF;
    PERFORM nova_meta.policy_store_bump();
    RETURN 'revoked';
END
$body$;

-- Every grant with the store revision it was read at.
CREATE FUNCTION nova_meta.policy_store_impersonations()
RETURNS TABLE (grantee_role text, user_name text, store_revision bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
BEGIN
    IF NOT (nova_meta.policy_store_role_administrator() OR nova_meta.policy_store_reader()) THEN
        RAISE EXCEPTION 'Impersonation access is not authorized' USING ERRCODE='42501';
    END IF;
    RETURN QUERY
        SELECT g.grantee_role::text, g.user_name::text,
               (SELECT revision FROM nova_meta.nova_policy_revision)
          FROM nova_meta.nova_impersonation_grants g
         ORDER BY 1, 2;
END
$body$;

REVOKE ALL ON FUNCTION nova_meta.audit_nova_impersonation(),
    nova_meta.policy_store_impersonation_change(text),
    nova_meta.grant_impersonation(text,text), nova_meta.revoke_impersonation(text,text),
    nova_meta.policy_store_impersonations() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.grant_impersonation(text,text),
    nova_meta.revoke_impersonation(text,text),
    nova_meta.policy_store_impersonations() TO nova_meta_web;
GRANT EXECUTE ON FUNCTION nova_meta.policy_store_impersonations() TO nova_meta_maintenance;
