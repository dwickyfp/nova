-- GRANT ROLE, REVOKE ROLE and GRANT OWNERSHIP ... DROP CURRENT GRANTS as SQL
-- statements in a gateway session (NSQL-GOV-004, NSQL-GOV-005). The gateway
-- calls these on its own login (lakespace_meta_engine, 0080) as the signed-in
-- USER and that user's active role; the store decides who may.
--
-- * change_role_grant(grant, role, grantee_kind, grantee) grants a role to a
--   role (the hierarchy, 0068) or to a user (the user's roles, 0065), or
--   revokes it. The authorization is the app's role administration
--   (LakeSpaceRoleAdmin): an administrator role (accountadmin,
--   securityadmin, user_admin, security_admin) on the engine login, as a bound
--   USER actor. Services on that login change nothing.
-- * ACCOUNTADMIN, as the app refuses it: nothing is granted to or revoked
--   from accountadmin in the hierarchy, and accountadmin is not granted to
--   or revoked from a role, in either direction ('protected role', 42501).
--   accountadmin is not revoked from a user here. Granting accountadmin to
--   a user, and any change to the roles of a user who holds accountadmin,
--   needs an accountadmin actor (the user store's guard, 0065).
-- * A grant that makes a cycle in the hierarchy is refused (23514,
--   grant_role_to_role). An unknown role or user is 42704. Revoking a user's
--   default role is refused (2BP01): change the default role first.
-- * Every change takes the role-change lock, bumps the store revision (so
--   the gateway's next read installs it, never an older read) and is audited
--   in the same transaction: GRANT_ROLE and REVOKE_ROLE, under the grantee
--   role (object type lakespace_role) or the user (lakespace_user). The user
--   store's guard and audit trigger admit the engine login for role
--   assignments only, and the engine audit policy (0080) admits the
--   lakespace_user object type; the engine login still has no grant on any
--   table, so it reaches these rows only through this function.
-- * transfer_ownership_dropping_grants(object, role, revision) is GRANT
--   OWNERSHIP ... DROP CURRENT GRANTS: transfer_ownership (0066, 0071) and the
--   removal of every privilege granted on that one object, in one
--   transaction. The same actors may transfer (an administrator role or the
--   current owner). Each removed grant is audited (REVOKE_PRIVILEGE) and
--   the store revision bumped. Grants by name (ALL, FUTURE, a database, the
--   account) are not grants on the object and stay.
--
-- Open web sessions: the app fences them in its session store when its own
-- API takes a role away (auth/session_roles.py). The gateway cannot reach
-- that store; see POLICY_STORE.md, "Roles granted in SQL".
--
-- Reversal: rollback/0136_policy_store_sql_role_grants.sql (metadata migrator --revert 136).

-- The role-change check (0068) admits an administrator role on the engine
-- login. The engine login executes only change_role_grant among the role
-- functions, so create_role, set_role_comment and drop_role stay the web's.
CREATE OR REPLACE FUNCTION lakespace_meta.policy_store_role_change() RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $body$
BEGIN
    IF NOT (lakespace_meta.policy_store_role_administrator()
            OR (session_user='lakespace_meta_engine'
                AND lakespace_meta.user_store_administrator())) THEN
        RAISE EXCEPTION 'Role change is not authorized' USING ERRCODE='42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('lakespace_meta.lakespace_roles',0));
END
$body$;

-- The user store's role-assignment guard (0065) admits the engine login, with
-- the same administrator and accountadmin checks.
CREATE OR REPLACE FUNCTION lakespace_meta.lakespace_user_role_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
DECLARE target text; holder boolean;
BEGIN
    IF current_user='lakespace_meta_owner' AND TG_OP='DELETE' AND pg_trigger_depth()>1 THEN
        RETURN OLD;  -- the cascade from a removed user, checked by lakespace_user_guard
    END IF;
    IF session_user NOT IN ('lakespace_meta_web','lakespace_meta_engine')
       OR NOT lakespace_meta.user_store_administrator()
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

-- The user store's audit trigger (0065, 0067) admits the engine login for a
-- role assignment only.
CREATE OR REPLACE FUNCTION lakespace_meta.audit_lakespace_user() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE changed jsonb := '[]'::jsonb; action text; revision bigint; target text;
        -- current_user is always the owner here; who acted is the bound actor.
        bookkeeping boolean := lakespace_meta.user_store_sign_in_actor();
BEGIN
    IF NOT lakespace_meta.actor_context_valid()
       OR NOT (session_user='lakespace_meta_web'
               OR (session_user='lakespace_meta_proxy' AND bookkeeping AND TG_OP='UPDATE'
                   AND TG_TABLE_NAME='lakespace_users')
               OR (session_user='lakespace_meta_engine' AND TG_TABLE_NAME='lakespace_user_roles'))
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

-- The engine login's audit rows (0080) include role assignments.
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
                            'lakespace_impersonation','lakespace_data_policy','lakespace_user'));

-- GRANT ROLE r TO ROLE p | USER u (p_grant) and REVOKE ROLE r FROM ROLE p |
-- USER u: 'granted', 'already_granted', 'revoked' or 'not_granted'.
CREATE FUNCTION lakespace_meta.change_role_grant(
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

-- GRANT OWNERSHIP ... DROP CURRENT GRANTS: the transfer and the removal of
-- the object's grants commit together. Returns the new ownership revision.
CREATE FUNCTION lakespace_meta.transfer_ownership_dropping_grants(
    p_object uuid, p_role text, p_revision bigint)
RETURNS bigint
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE revision bigint;
BEGIN
    IF session_user<>'lakespace_meta_engine' THEN
        RAISE EXCEPTION 'Ownership change is not authorized' USING ERRCODE='42501';
    END IF;
    -- Checks the actor (an administrator role or the current owner) and the
    -- revision, moves the owner, bumps the store revision and audits.
    revision:=lakespace_meta.transfer_ownership(p_object, p_role, p_revision);
    DELETE FROM lakespace_meta.lakespace_object_privileges WHERE object_id=p_object;
    IF FOUND THEN
        PERFORM lakespace_meta.policy_store_bump();
    END IF;
    RETURN revision;
END
$body$;

REVOKE ALL ON FUNCTION lakespace_meta.change_role_grant(boolean,text,text,text),
    lakespace_meta.transfer_ownership_dropping_grants(uuid,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lakespace_meta.change_role_grant(boolean,text,text,text),
    lakespace_meta.transfer_ownership_dropping_grants(uuid,text,bigint) TO lakespace_meta_engine;
