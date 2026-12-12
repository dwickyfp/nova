-- Reverses 0136_policy_store_sql_role_grants.sql. Run only by the metadata
-- migrator (--revert 136), in maintenance, as the schema owner. Role grants,
-- role assignments and ownership transfers made through the functions stay:
-- they are ordinary store rows an administrator may change through the app.
-- After the reversal the gateway refuses GRANT ROLE, REVOKE ROLE and DROP
-- CURRENT GRANTS again, and only the web login assigns roles.
DROP FUNCTION lakespace_meta.change_role_grant(boolean,text,text,text);
DROP FUNCTION lakespace_meta.transfer_ownership_dropping_grants(uuid,text,bigint);

CREATE OR REPLACE FUNCTION lakespace_meta.policy_store_role_change()
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $body$
BEGIN
    IF NOT lakespace_meta.policy_store_role_administrator() THEN
        RAISE EXCEPTION 'Role change is not authorized' USING ERRCODE='42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('lakespace_meta.lakespace_roles',0));
END
$body$;

CREATE OR REPLACE FUNCTION lakespace_meta.lakespace_user_role_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $body$
DECLARE target text; holder boolean;
BEGIN
    IF current_user='lakespace_meta_owner' AND TG_OP='DELETE' AND pg_trigger_depth()>1 THEN
        RETURN OLD;  -- the cascade from a removed user, checked by lakespace_user_guard
    END IF;
    IF session_user<>'lakespace_meta_web' OR NOT lakespace_meta.user_store_administrator()
       OR TG_OP='UPDATE' THEN
        RAISE EXCEPTION 'Role assignment is not authorized' USING ERRCODE='42501';
    END IF;
    target:=CASE WHEN TG_OP='INSERT' THEN NEW.user_name ELSE OLD.user_name END;
    holder:=lakespace_meta.user_store_holds_accountadmin(target);
    IF (holder OR (CASE WHEN TG_OP='INSERT' THEN NEW.role_name ELSE OLD.role_name END)='accountadmin')
       AND NOT lakespace_meta.user_store_accountadmin() THEN
        RAISE EXCEPTION 'Role assignment is not authorized' USING ERRCODE='42501';
    END IF;
    IF TG_OP='DELETE' THEN
        IF OLD.role_name='accountadmin'
           AND NOT lakespace_meta.user_store_other_accountadmin(OLD.user_name) THEN
            RAISE EXCEPTION 'The last accountadmin user cannot lose the role' USING ERRCODE='42501';
        END IF;
        RETURN OLD;
    END IF;
    NEW.granted_by:=current_setting('lakespace.principal',true);
    NEW.granted_at:=clock_timestamp();
    RETURN NEW;
END
$body$;

CREATE OR REPLACE FUNCTION lakespace_meta.audit_lakespace_user()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET row_security TO 'on'
AS $body$
DECLARE changed jsonb := '[]'::jsonb; action text; revision bigint; target text;
        -- current_user is always the owner here; who acted is the bound actor.
        bookkeeping boolean := lakespace_meta.user_store_sign_in_actor();
BEGIN
    IF NOT lakespace_meta.actor_context_valid()
       OR NOT (session_user='lakespace_meta_web'
               OR (session_user='lakespace_meta_proxy' AND bookkeeping AND TG_OP='UPDATE'
                   AND TG_TABLE_NAME='lakespace_users'))
       OR TG_TABLE_SCHEMA<>'lakespace_meta' OR TG_TABLE_NAME NOT IN ('lakespace_users','lakespace_user_roles') THEN
        RAISE EXCEPTION 'Invalid user audit source' USING ERRCODE='42501';
    END IF;
    IF TG_TABLE_NAME='lakespace_user_roles' THEN
        IF TG_OP='DELETE'
           AND NOT EXISTS(SELECT 1 FROM lakespace_meta.lakespace_users WHERE user_name=OLD.user_name) THEN
            RETURN NULL;  -- the removal of the user is the audited event
        END IF;
        INSERT INTO lakespace_meta.audit_log (query_id,event_type,object_type,object_name,action,status,
            decision,metadata_table,metadata_key,metadata_revision)
        VALUES (gen_random_uuid()::text,'metadata','lakespace_user',
            CASE WHEN TG_OP='INSERT' THEN NEW.user_name ELSE OLD.user_name END,
            CASE WHEN TG_OP='INSERT' THEN 'GRANT_ROLE' ELSE 'REVOKE_ROLE' END,'SUCCESS','ALLOW',
            'lakespace_user_roles',jsonb_build_object(
                'user_name',CASE WHEN TG_OP='INSERT' THEN NEW.user_name ELSE OLD.user_name END,
                'role_name',CASE WHEN TG_OP='INSERT' THEN NEW.role_name ELSE OLD.role_name END),1);
        RETURN NULL;
    END IF;
    IF TG_OP='INSERT' THEN
        action:='CREATE_USER'; revision:=NEW.revision; target:=NEW.user_name;
    ELSIF TG_OP='DELETE' THEN
        action:='DROP_USER'; revision:=OLD.revision; target:=OLD.user_name;
    ELSE
        target:=NEW.user_name; revision:=NEW.revision;
        action:=CASE WHEN bookkeeping THEN 'SIGN_IN_STATE' ELSE 'ALTER_USER' END;
        -- Which facts changed; the hash itself is never recorded.
        IF NEW.password_hash IS DISTINCT FROM OLD.password_hash THEN
            changed:=changed||to_jsonb(CASE WHEN bookkeeping
                                            THEN 'password_rehashed' ELSE 'password' END);
        END IF;
        IF NEW.must_change_password<>OLD.must_change_password THEN
            changed:=changed||to_jsonb('must_change_password'::text);
        END IF;
        IF NEW.locked<>OLD.locked THEN
            changed:=changed||to_jsonb(CASE WHEN NEW.locked THEN 'locked' ELSE 'unlocked' END);
        END IF;
        IF NEW.failed_sign_ins<>OLD.failed_sign_ins THEN
            changed:=changed||to_jsonb('failed_sign_ins'::text);
        END IF;
        IF NEW.default_role<>OLD.default_role THEN
            changed:=changed||to_jsonb('default_role'::text);
        END IF;
    END IF;
    INSERT INTO lakespace_meta.audit_log (query_id,event_type,object_type,object_name,action,status,
        decision,metadata_table,metadata_key,metadata_revision)
    VALUES (gen_random_uuid()::text,'metadata','lakespace_user',target,action,'SUCCESS','ALLOW',
        'lakespace_users',jsonb_build_object('user_name',target,'changed',changed),revision);
    RETURN NULL;
END
$body$;

DROP POLICY audit_engine_trigger_insert ON lakespace_meta.audit_log;
CREATE POLICY audit_engine_trigger_insert ON lakespace_meta.audit_log
    FOR INSERT TO lakespace_meta_owner
    WITH CHECK (
        session_user='lakespace_meta_engine'
        AND lakespace_meta.actor_context_valid()
        AND user_name=current_setting('lakespace.principal',true)
        AND active_role=current_setting('lakespace.active_role',true)
        AND security_context_version=current_setting('lakespace.security_context_version',true)::bigint
        AND principal_type=current_setting('lakespace.principal_type',true)
        AND writer_role=session_user
        AND event_type='metadata'
        AND metadata_table IS NOT NULL
        AND object_type IN ('engine_object','lakespace_role','lakespace_privilege',
                            'lakespace_impersonation','lakespace_data_policy'));
