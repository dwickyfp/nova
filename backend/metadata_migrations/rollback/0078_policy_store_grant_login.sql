-- Reverses 0078_policy_store_grant_login.sql. Run only by the metadata
-- migrator (--revert 78), in maintenance, as the schema owner. Restores the
-- guards of 0069 (the web login only). Grants already made stay in the store
-- and the audit log.
REVOKE EXECUTE ON FUNCTION nova_meta.grant_object_privilege(uuid,text,text,text,boolean),
    nova_meta.revoke_object_privilege(uuid,text,text,boolean),
    nova_meta.grant_scope_privilege(text,text,text,text,text,text,boolean),
    nova_meta.revoke_scope_privilege(text,text,text,text,text,text,boolean)
    FROM nova_meta_maintenance;

CREATE OR REPLACE FUNCTION nova_meta.policy_store_may_grant_on(p_object uuid, p_privilege text)
RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT session_user='nova_meta_web' AND (
        nova_meta.user_store_administrator()
        OR (nova_meta.actor_context_valid()
            AND current_setting('nova.principal_type',true)='USER'
            AND (EXISTS(SELECT 1 FROM nova_meta.nova_object_ownership o
                         WHERE o.object_id=p_object
                           AND o.owner_role=lower(current_setting('nova.active_role',true)))
                 OR EXISTS(SELECT 1 FROM nova_meta.nova_object_privileges g
                            WHERE g.object_id=p_object AND g.privilege=p_privilege
                              AND g.grant_option
                              AND g.grantee_role=lower(current_setting('nova.active_role',true))))))
$body$;

CREATE OR REPLACE FUNCTION nova_meta.grant_scope_privilege(p_scope text, p_database text, p_schema text,
                                                p_kind text, p_privilege text, p_role text,
                                                p_grant_option boolean)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE v_privilege text; v_role text; changed integer;
BEGIN
    IF NOT (session_user='nova_meta_web' AND nova_meta.user_store_administrator()) THEN
        RAISE EXCEPTION 'Privilege change is not authorized' USING ERRCODE='42501';
    END IF;
    v_privilege:=nova_meta.policy_store_privilege_name(p_privilege);
    v_role:=nova_meta.policy_store_role_name(p_role);
    INSERT INTO nova_meta.nova_scope_privileges AS g
        (scope,database_name,schema_name,object_kind,privilege,grantee_role,grant_option,
         granted_by)
    VALUES (p_scope,p_database,p_schema,p_kind,v_privilege,v_role,coalesce(p_grant_option,false),
            current_setting('nova.principal',true))
    ON CONFLICT ON CONSTRAINT nova_scope_privileges_grant DO UPDATE
       SET grant_option=true, granted_by=EXCLUDED.granted_by, granted_at=clock_timestamp()
     WHERE EXCLUDED.grant_option AND NOT g.grant_option;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed=0 THEN
        RETURN 'already_granted';
    END IF;
    PERFORM nova_meta.policy_store_bump();
    RETURN 'granted';
END
$body$;

CREATE OR REPLACE FUNCTION nova_meta.revoke_scope_privilege(p_scope text, p_database text, p_schema text,
                                                 p_kind text, p_privilege text, p_role text,
                                                 p_grant_option_only boolean)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE v_privilege text; v_role text; changed integer;
BEGIN
    IF NOT (session_user='nova_meta_web' AND nova_meta.user_store_administrator()) THEN
        RAISE EXCEPTION 'Privilege change is not authorized' USING ERRCODE='42501';
    END IF;
    v_privilege:=nova_meta.policy_store_privilege_name(p_privilege);
    v_role:=nova_meta.policy_store_role_name(p_role);
    PERFORM nova_meta.policy_store_revocable(v_role);
    IF coalesce(p_grant_option_only,false) THEN
        UPDATE nova_meta.nova_scope_privileges s SET grant_option=false
         WHERE s.scope=p_scope AND s.database_name IS NOT DISTINCT FROM p_database
           AND s.schema_name IS NOT DISTINCT FROM p_schema
           AND s.object_kind IS NOT DISTINCT FROM p_kind
           AND s.privilege=v_privilege AND s.grantee_role=v_role
           AND s.grant_option;
    ELSE
        DELETE FROM nova_meta.nova_scope_privileges s
         WHERE s.scope=p_scope AND s.database_name IS NOT DISTINCT FROM p_database
           AND s.schema_name IS NOT DISTINCT FROM p_schema
           AND s.object_kind IS NOT DISTINCT FROM p_kind
           AND s.privilege=v_privilege AND s.grantee_role=v_role;
    END IF;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed=0 THEN
        RETURN 'not_granted';
    END IF;
    PERFORM nova_meta.policy_store_bump();
    RETURN 'revoked';
END
$body$;
