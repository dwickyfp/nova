-- The engine's own metadata login (ADR-003 D3, W5 R2 and R12): the gateway
-- reads and changes the policy store as nova_meta_engine instead of the
-- nova_meta_maintenance login it shared with the app's maintenance process
-- since 0066. The metadata bootstrap creates the login (LOGIN, no
-- membership in nova_meta_app); this migration gives it exactly what the
-- gateway calls and takes the same from the maintenance login.
--
-- * Actors do not change: SERVICE 'nova-object-ownership' (0066) and
--   SERVICE 'nova-policy' (0068) for the reconciler and the policy reader,
--   and the signed-in USER with its active role for GRANT, REVOKE, GRANT
--   OWNERSHIP and row access and masking policy changes (0071, 0078, 0079).
--   Each guard now names nova_meta_engine where it named
--   nova_meta_maintenance; the web login keeps what it had.
-- * The login gets USAGE on the schema, the schema revision and deployment
--   state every metadata connection checks before it serves,
--   actor_context_valid() for the row policies it reads under, and the
--   functions below. It holds no app table.
-- * The policy store's audit triggers write as the schema owner, and
--   audit_trigger_insert (0009) admits only sessions of nova_meta_app
--   members. audit_engine_trigger_insert admits the engine login's rows
--   with the same actor checks, for the policy store's object types only.
-- * The maintenance login keeps nothing of the policy store.
-- * Signatures, results, revisions and audit records do not change.
--
-- Reversal: rollback/0080_policy_store_engine_login.sql (metadata migrator --revert 80).

GRANT USAGE ON SCHEMA nova_meta TO nova_meta_engine;
GRANT SELECT ON nova_meta.schema_migrations, nova_meta.deployment_state TO nova_meta_engine;
GRANT EXECUTE ON FUNCTION nova_meta.actor_context_valid() TO nova_meta_engine;

CREATE OR REPLACE FUNCTION nova_meta.policy_store_ownership_actor() RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT session_user='nova_meta_engine'
       AND nova_meta.actor_context_valid()
       AND current_setting('nova.principal_type',true)='SERVICE'
       AND current_setting('nova.principal',true)='nova-object-ownership'
$body$;
CREATE OR REPLACE FUNCTION nova_meta.policy_store_reader() RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT session_user='nova_meta_engine'
       AND nova_meta.actor_context_valid()
       AND current_setting('nova.principal_type',true)='SERVICE'
       AND current_setting('nova.principal',true)='nova-policy'
$body$;

CREATE OR REPLACE FUNCTION nova_meta.policy_store_may_grant_on(p_object uuid, p_privilege text)
RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT session_user IN ('nova_meta_web','nova_meta_engine') AND (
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
    IF NOT (session_user IN ('nova_meta_web','nova_meta_engine') AND nova_meta.user_store_administrator()) THEN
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
    IF NOT (session_user IN ('nova_meta_web','nova_meta_engine') AND nova_meta.user_store_administrator()) THEN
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


-- The data-policy changes of 0079, as the signed-in USER on the engine login.
CREATE OR REPLACE FUNCTION nova_meta.policy_store_data_policy_change() RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $body$
BEGIN
    IF NOT (session_user IN ('nova_meta_web','nova_meta_engine')
            AND nova_meta.user_store_administrator()) THEN
        RAISE EXCEPTION 'Policy change is not authorized' USING ERRCODE='42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('nova_meta.nova_data_policies',0));
END
$body$;
-- The audit rows of the policy store's triggers, written on the engine login.
CREATE POLICY audit_engine_trigger_insert ON nova_meta.audit_log FOR INSERT TO nova_meta_owner
    WITH CHECK (session_user='nova_meta_engine'
        AND nova_meta.actor_context_valid()
        AND user_name=current_setting('nova.principal',true)
        AND active_role=current_setting('nova.active_role',true)
        AND security_context_version=current_setting('nova.security_context_version',true)::bigint
        AND principal_type=current_setting('nova.principal_type',true)
        AND writer_role=session_user AND event_type='metadata' AND metadata_table IS NOT NULL
        AND object_type IN ('engine_object','nova_role','nova_privilege','nova_impersonation',
                            'nova_data_policy'));

ALTER POLICY nova_object_ownership_read ON nova_meta.nova_object_ownership TO nova_meta_engine;
ALTER POLICY nova_policy_revision_read ON nova_meta.nova_policy_revision TO nova_meta_engine;
ALTER POLICY nova_policy_revision_reader ON nova_meta.nova_policy_revision TO nova_meta_engine;

REVOKE SELECT ON nova_meta.nova_object_ownership, nova_meta.nova_policy_revision
    FROM nova_meta_maintenance;
GRANT SELECT ON nova_meta.nova_object_ownership, nova_meta.nova_policy_revision
    TO nova_meta_engine;

REVOKE EXECUTE ON FUNCTION nova_meta.policy_store_ownership_actor(),
    nova_meta.grant_ownership_if_unowned(uuid,text,text),
    nova_meta.retire_ownership(uuid[]),
    nova_meta.transfer_ownership(uuid,text,bigint),
    nova_meta.policy_store_reader(),
    nova_meta.policy_store_roles(),
    nova_meta.policy_store_privileges(),
    nova_meta.retire_object_privileges(uuid[]),
    nova_meta.policy_store_impersonations(),
    nova_meta.policy_store_user_roles(),
    nova_meta.grant_object_privilege(uuid,text,text,text,boolean),
    nova_meta.revoke_object_privilege(uuid,text,text,boolean),
    nova_meta.grant_scope_privilege(text,text,text,text,text,text,boolean),
    nova_meta.revoke_scope_privilege(text,text,text,text,text,text,boolean),
    nova_meta.create_data_policy(text,text,text,boolean),
    nova_meta.drop_data_policy(text,text),
    nova_meta.attach_data_policy(text,text,text,text,text,text,text[]),
    nova_meta.detach_data_policy(text,text,text,text,text,text),
    nova_meta.policy_store_data_policies()
    FROM nova_meta_maintenance;
GRANT EXECUTE ON FUNCTION nova_meta.policy_store_ownership_actor(),
    nova_meta.grant_ownership_if_unowned(uuid,text,text),
    nova_meta.retire_ownership(uuid[]),
    nova_meta.transfer_ownership(uuid,text,bigint),
    nova_meta.policy_store_reader(),
    nova_meta.policy_store_roles(),
    nova_meta.policy_store_privileges(),
    nova_meta.retire_object_privileges(uuid[]),
    nova_meta.policy_store_impersonations(),
    nova_meta.policy_store_user_roles(),
    nova_meta.grant_object_privilege(uuid,text,text,text,boolean),
    nova_meta.revoke_object_privilege(uuid,text,text,boolean),
    nova_meta.grant_scope_privilege(text,text,text,text,text,text,boolean),
    nova_meta.revoke_scope_privilege(text,text,text,text,text,text,boolean),
    nova_meta.create_data_policy(text,text,text,boolean),
    nova_meta.drop_data_policy(text,text),
    nova_meta.attach_data_policy(text,text,text,text,text,text,text[]),
    nova_meta.detach_data_policy(text,text,text,text,text,text),
    nova_meta.policy_store_data_policies()
    TO nova_meta_engine;
