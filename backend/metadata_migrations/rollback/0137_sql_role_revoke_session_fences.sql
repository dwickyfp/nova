-- Reverses 0137_sql_role_revoke_session_fences.sql. Run only by the metadata
-- migrator (--revert 137), in maintenance, as the schema owner. Events not yet
-- applied are dropped with the table: after the reversal a REVOKE ROLE run in
-- SQL no longer fences open web sessions (they keep their cached roles until
-- sign-in or expiry, as at 0136). Apply events first by letting the outbox
-- worker drain the table, or have the affected users sign in again.
DROP TABLE lakespace_meta.lakespace_session_role_fences;
DROP FUNCTION lakespace_meta.lakespace_session_role_fence_lease();

-- change_role_grant as 0136 created it.
CREATE OR REPLACE FUNCTION lakespace_meta.change_role_grant(
    p_grant boolean, p_role text, p_grantee_kind text, p_grantee text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE v_role text; v_user text; v_role_grantee text; changed integer;
BEGIN
    IF NOT (session_user='lakespace_meta_engine'
            AND lakespace_meta.user_store_administrator()) THEN
        RAISE EXCEPTION 'Role change is not authorized' USING ERRCODE='42501';
    END IF;
    IF p_grant IS NULL OR p_grantee_kind IS NULL OR p_grantee_kind NOT IN ('role','user') THEN
        RAISE EXCEPTION 'A grantee kind is required' USING ERRCODE='22023';
    END IF;
    -- The administrator check again, and the lock every role change takes.
    PERFORM lakespace_meta.policy_store_role_change();
    v_role:=lakespace_meta.policy_store_role_name(p_role);
    IF p_grantee_kind='role' THEN
        v_role_grantee:=lakespace_meta.policy_store_role_name(p_grantee);
        IF 'accountadmin' IN (v_role, v_role_grantee) THEN
            RAISE EXCEPTION 'protected role' USING ERRCODE='42501';
        END IF;
        IF NOT EXISTS(SELECT 1 FROM lakespace_meta.lakespace_roles WHERE role_name=v_role)
           OR NOT EXISTS(SELECT 1 FROM lakespace_meta.lakespace_roles
                          WHERE role_name=v_role_grantee) THEN
            RAISE EXCEPTION 'Role does not exist' USING ERRCODE='42704';
        END IF;
        IF p_grant THEN
            RETURN lakespace_meta.grant_role_to_role(v_role, v_role_grantee);
        END IF;
        RETURN lakespace_meta.revoke_role_from_role(v_role, v_role_grantee);
    END IF;
    v_user:=p_grantee;
    IF v_user IS NULL OR v_user='' THEN
        RAISE EXCEPTION 'A user name is required' USING ERRCODE='22023';
    END IF;
    IF NOT EXISTS(SELECT 1 FROM lakespace_meta.lakespace_roles WHERE role_name=v_role)
       OR NOT EXISTS(SELECT 1 FROM lakespace_meta.lakespace_users WHERE user_name=v_user) THEN
        RAISE EXCEPTION 'Role or user does not exist' USING ERRCODE='42704';
    END IF;
    IF p_grant THEN
        -- The guard (0065) refuses accountadmin and an accountadmin holder's
        -- roles to anyone but an accountadmin actor.
        INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name)
        VALUES (v_user,v_role) ON CONFLICT DO NOTHING;
        GET DIAGNOSTICS changed = ROW_COUNT;
        IF changed=0 THEN
            RETURN 'already_granted';
        END IF;
        PERFORM lakespace_meta.policy_store_bump();
        RETURN 'granted';
    END IF;
    IF v_role='accountadmin' THEN
        RAISE EXCEPTION 'protected role' USING ERRCODE='42501';
    END IF;
    IF EXISTS(SELECT 1 FROM lakespace_meta.lakespace_users
               WHERE user_name=v_user AND default_role=v_role) THEN
        RAISE EXCEPTION 'The role is the user''s default role' USING ERRCODE='2BP01';
    END IF;
    DELETE FROM lakespace_meta.lakespace_user_roles WHERE user_name=v_user AND role_name=v_role;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed=0 THEN
        RETURN 'not_granted';
    END IF;
    PERFORM lakespace_meta.policy_store_bump();
    RETURN 'revoked';
END
$body$;
