-- Nova's own user store (ADR-003 D3): who may sign in, with what password, and
-- which roles each user holds. It is prepared for the Nova engine; StarRocks
-- keeps authenticating product sign-ins until the W5 cutover.
--
-- * A password is stored only as an Argon2id PHC string. The string records
--   its own parameters (m, t, p), so they can be raised later and older hashes
--   are rehashed at the next successful sign-in. The application can write a
--   hash but never select one: sign-in reads it through
--   nova_meta.user_sign_in_credential, which only the sign-in service actor
--   (or the user themself, to confirm a password change) may call.
-- * A user without a password (one carried over from StarRocks, whose hashes
--   cannot be reused) cannot sign in until an administrator sets one.
-- * Role names are folded to lowercase, as Nova stores them (ADR-002 Q1), and
--   the default role must be one of the user's roles at commit.
-- * Ten failed sign-ins in a row lock a user; an administrator unlocks.
-- * ACCOUNTADMIN protections: only an ACCOUNTADMIN actor can grant or revoke
--   accountadmin, or change, lock or remove a user who holds it, and the last
--   usable accountadmin holder can never be locked, removed or lose the role.
-- * Every change and every sign-in state change is audited; a hash never is.
--
-- Reversal: rollback/0065_nova_users.sql (metadata migrator --revert 65).
CREATE TABLE nova_meta.nova_users (
    user_name varchar(128) PRIMARY KEY
        CHECK (user_name=btrim(user_name) AND user_name<>'' AND lower(user_name)<>'root'
               AND user_name !~ '[[:cntrl:]]'),
    password_hash varchar(512)
        CHECK (password_hash ~ '^\$argon2id\$v=19\$m=[0-9]{1,7},t=[0-9]{1,3},p=[0-9]{1,3}\$[A-Za-z0-9+/]{11,}\$[A-Za-z0-9+/]{22,}$'),
    has_password boolean GENERATED ALWAYS AS (password_hash IS NOT NULL) STORED,
    must_change_password boolean NOT NULL DEFAULT true,
    locked boolean NOT NULL DEFAULT false,
    failed_sign_ins integer NOT NULL DEFAULT 0 CHECK (failed_sign_ins BETWEEN 0 AND 1000000),
    default_role varchar(128) NOT NULL
        CHECK (default_role=lower(btrim(default_role)) AND default_role<>''),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
    password_changed_at timestamptz,
    created_by varchar(128) NOT NULL DEFAULT current_setting('nova.principal',true),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_by varchar(128) NOT NULL DEFAULT current_setting('nova.principal',true),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE nova_meta.nova_user_roles (
    user_name varchar(128) NOT NULL REFERENCES nova_meta.nova_users(user_name) ON DELETE CASCADE,
    role_name varchar(128) NOT NULL
        CHECK (role_name=lower(btrim(role_name)) AND role_name<>'' AND position(',' IN role_name)=0
               AND role_name NOT IN ('all','none','default') AND role_name !~ '[[:cntrl:]]'),
    granted_by varchar(128) NOT NULL DEFAULT current_setting('nova.principal',true),
    granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (user_name, role_name)
);
CREATE INDEX nova_user_roles_by_role ON nova_meta.nova_user_roles(role_name);
ALTER TABLE nova_meta.nova_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.nova_users FORCE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.nova_user_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.nova_user_roles FORCE ROW LEVEL SECURITY;

-- Who is acting. Role names compare folded, as the user store stores them.
CREATE FUNCTION nova_meta.user_store_administrator() RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT nova_meta.actor_context_valid()
       AND current_setting('nova.principal_type',true)='USER'
       AND lower(current_setting('nova.active_role',true)) IN
           ('accountadmin','securityadmin','user_admin','security_admin')
$body$;
CREATE FUNCTION nova_meta.user_store_accountadmin() RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT nova_meta.actor_context_valid()
       AND current_setting('nova.principal_type',true)='USER'
       AND lower(current_setting('nova.active_role',true))='accountadmin'
$body$;
CREATE FUNCTION nova_meta.user_store_self(p_user text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT nova_meta.actor_context_valid()
       AND current_setting('nova.principal_type',true)='USER'
       AND current_setting('nova.principal',true)=p_user
$body$;
CREATE FUNCTION nova_meta.user_store_sign_in_actor() RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT nova_meta.actor_context_valid()
       AND current_setting('nova.principal_type',true)='SERVICE'
       AND current_setting('nova.principal',true)='nova-sign-in'
$body$;

-- Facts about accountadmin holders that row security would hide from the
-- user themself. Read as the owner; booleans only, and only for an
-- administrator, the user themself or sign-in, so nobody else can probe who
-- holds accountadmin.
CREATE FUNCTION nova_meta.user_store_holds_accountadmin(p_user text) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    IF NOT (nova_meta.user_store_administrator() OR nova_meta.user_store_self(p_user)
            OR nova_meta.user_store_sign_in_actor()) THEN
        RAISE EXCEPTION 'User store access is not authorized' USING ERRCODE='42501';
    END IF;
    RETURN EXISTS(SELECT 1 FROM nova_meta.nova_user_roles
                  WHERE user_name=p_user AND role_name='accountadmin');
END
$body$;
-- Serialises every change that can remove a usable holder, then looks with a
-- fresh snapshot, so two concurrent removals cannot both pass.
CREATE FUNCTION nova_meta.user_store_other_accountadmin(p_user text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    IF NOT (nova_meta.user_store_administrator() OR nova_meta.user_store_sign_in_actor()) THEN
        RAISE EXCEPTION 'User store access is not authorized' USING ERRCODE='42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('nova_meta.nova_users.accountadmin',0));
    RETURN EXISTS(SELECT 1 FROM nova_meta.nova_users u
                  JOIN nova_meta.nova_user_roles r ON r.user_name=u.user_name
                  WHERE r.role_name='accountadmin' AND u.user_name<>p_user
                    AND NOT u.locked AND u.password_hash IS NOT NULL);
END
$body$;

CREATE POLICY nova_users_read ON nova_meta.nova_users FOR SELECT TO nova_meta_web
    USING (nova_meta.user_store_administrator() OR nova_meta.user_store_self(user_name));
CREATE POLICY nova_users_create ON nova_meta.nova_users FOR INSERT TO nova_meta_web
    WITH CHECK (nova_meta.user_store_administrator());
CREATE POLICY nova_users_change ON nova_meta.nova_users FOR UPDATE TO nova_meta_web
    USING (nova_meta.user_store_administrator() OR nova_meta.user_store_self(user_name))
    WITH CHECK (nova_meta.user_store_administrator() OR nova_meta.user_store_self(user_name));
CREATE POLICY nova_users_remove ON nova_meta.nova_users FOR DELETE TO nova_meta_web
    USING (nova_meta.user_store_administrator());
-- The owner acts only inside the fixed functions below (sign-in reads and
-- bookkeeping, holder checks) and for the cascade from a removed user.
CREATE POLICY nova_users_owner ON nova_meta.nova_users TO nova_meta_owner
    USING (true) WITH CHECK (true);
CREATE POLICY nova_user_roles_read ON nova_meta.nova_user_roles FOR SELECT TO nova_meta_web
    USING (nova_meta.user_store_administrator() OR nova_meta.user_store_self(user_name));
CREATE POLICY nova_user_roles_grant ON nova_meta.nova_user_roles FOR INSERT TO nova_meta_web
    WITH CHECK (nova_meta.user_store_administrator());
CREATE POLICY nova_user_roles_revoke ON nova_meta.nova_user_roles FOR DELETE TO nova_meta_web
    USING (nova_meta.user_store_administrator());
CREATE POLICY nova_user_roles_owner ON nova_meta.nova_user_roles TO nova_meta_owner
    USING (true) WITH CHECK (true);

-- The hash is write-only: no SELECT on password_hash for any login.
GRANT SELECT (user_name,has_password,must_change_password,locked,failed_sign_ins,default_role,
              revision,password_changed_at,created_by,created_at,updated_by,updated_at)
    ON nova_meta.nova_users TO nova_meta_web;
GRANT INSERT (user_name,password_hash,must_change_password,locked,default_role)
    ON nova_meta.nova_users TO nova_meta_web;
GRANT UPDATE (password_hash,must_change_password,locked,failed_sign_ins,default_role)
    ON nova_meta.nova_users TO nova_meta_web;
GRANT DELETE ON nova_meta.nova_users TO nova_meta_web;
GRANT SELECT, DELETE ON nova_meta.nova_user_roles TO nova_meta_web;
GRANT INSERT (user_name,role_name) ON nova_meta.nova_user_roles TO nova_meta_web;

CREATE FUNCTION nova_meta.nova_user_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
DECLARE administrator boolean; holder boolean;
BEGIN
    IF current_user='nova_meta_owner' THEN
        -- Sign-in bookkeeping (user_sign_in_recorded): the counter, a lock and
        -- a rehash of the same password, nothing else.
        IF TG_OP<>'UPDATE' OR NOT nova_meta.user_store_sign_in_actor()
           OR NEW.user_name<>OLD.user_name OR NEW.default_role<>OLD.default_role
           OR NEW.must_change_password<>OLD.must_change_password
           OR (OLD.locked AND NOT NEW.locked)
           OR (NEW.password_hash IS DISTINCT FROM OLD.password_hash AND NEW.password_hash IS NULL) THEN
            RAISE EXCEPTION 'User change is not authorized' USING ERRCODE='42501';
        END IF;
        NEW.revision:=OLD.revision+1;
        NEW.updated_by:=current_setting('nova.principal',true);
        NEW.updated_at:=clock_timestamp();
        RETURN NEW;
    END IF;
    IF session_user<>'nova_meta_web' OR NOT nova_meta.actor_context_valid() THEN
        RAISE EXCEPTION 'User change is not authorized' USING ERRCODE='42501';
    END IF;
    administrator:=nova_meta.user_store_administrator();
    IF TG_OP='INSERT' THEN
        IF NOT administrator THEN
            RAISE EXCEPTION 'User change is not authorized' USING ERRCODE='42501';
        END IF;
        NEW.failed_sign_ins:=0;
        NEW.revision:=1;
        NEW.password_changed_at:=CASE WHEN NEW.password_hash IS NOT NULL THEN clock_timestamp() END;
        NEW.created_by:=current_setting('nova.principal',true);
        NEW.created_at:=clock_timestamp();
        NEW.updated_by:=NEW.created_by;
        NEW.updated_at:=NEW.created_at;
        RETURN NEW;
    END IF;
    holder:=nova_meta.user_store_holds_accountadmin(OLD.user_name);
    IF TG_OP='DELETE' THEN
        IF NOT administrator OR (holder AND NOT nova_meta.user_store_accountadmin()) THEN
            RAISE EXCEPTION 'User change is not authorized' USING ERRCODE='42501';
        END IF;
        IF holder AND NOT nova_meta.user_store_other_accountadmin(OLD.user_name) THEN
            RAISE EXCEPTION 'The last accountadmin user cannot be removed' USING ERRCODE='42501';
        END IF;
        RETURN OLD;
    END IF;
    IF NEW.user_name<>OLD.user_name THEN
        RAISE EXCEPTION 'A user cannot be renamed' USING ERRCODE='42501';
    END IF;
    IF NOT administrator THEN
        -- The user themself: a new password, which clears the forced change.
        IF OLD.locked OR NEW.locked OR NEW.default_role<>OLD.default_role
           OR NEW.failed_sign_ins<>OLD.failed_sign_ins OR NEW.must_change_password
           OR NEW.password_hash IS NULL OR NEW.password_hash=OLD.password_hash THEN
            RAISE EXCEPTION 'User change is not authorized' USING ERRCODE='42501';
        END IF;
    ELSIF holder AND NOT nova_meta.user_store_accountadmin()
          AND NOT nova_meta.user_store_self(OLD.user_name) THEN
        RAISE EXCEPTION 'User change is not authorized' USING ERRCODE='42501';
    ELSIF holder AND ((NEW.locked AND NOT OLD.locked)
                      OR (NEW.password_hash IS NULL AND OLD.password_hash IS NOT NULL))
          AND NOT nova_meta.user_store_other_accountadmin(OLD.user_name) THEN
        RAISE EXCEPTION 'The last accountadmin user cannot be locked' USING ERRCODE='42501';
    END IF;
    IF OLD.locked AND NOT NEW.locked THEN
        NEW.failed_sign_ins:=0;
    END IF;
    IF NEW.password_hash IS DISTINCT FROM OLD.password_hash THEN
        NEW.password_changed_at:=CASE WHEN NEW.password_hash IS NOT NULL THEN clock_timestamp() END;
        NEW.failed_sign_ins:=0;
    END IF;
    NEW.revision:=OLD.revision+1;
    NEW.created_by:=OLD.created_by;
    NEW.created_at:=OLD.created_at;
    NEW.updated_by:=current_setting('nova.principal',true);
    NEW.updated_at:=clock_timestamp();
    RETURN NEW;
END
$body$;
CREATE TRIGGER nova_user_rows BEFORE INSERT OR UPDATE OR DELETE ON nova_meta.nova_users
    FOR EACH ROW EXECUTE FUNCTION nova_meta.nova_user_guard();

CREATE FUNCTION nova_meta.nova_user_role_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
DECLARE target text; holder boolean;
BEGIN
    IF current_user='nova_meta_owner' AND TG_OP='DELETE' AND pg_trigger_depth()>1 THEN
        RETURN OLD;  -- the cascade from a removed user, checked by nova_user_guard
    END IF;
    IF session_user<>'nova_meta_web' OR NOT nova_meta.user_store_administrator()
       OR TG_OP='UPDATE' THEN
        RAISE EXCEPTION 'Role assignment is not authorized' USING ERRCODE='42501';
    END IF;
    target:=CASE WHEN TG_OP='INSERT' THEN NEW.user_name ELSE OLD.user_name END;
    holder:=nova_meta.user_store_holds_accountadmin(target);
    IF (holder OR (CASE WHEN TG_OP='INSERT' THEN NEW.role_name ELSE OLD.role_name END)='accountadmin')
       AND NOT nova_meta.user_store_accountadmin() THEN
        RAISE EXCEPTION 'Role assignment is not authorized' USING ERRCODE='42501';
    END IF;
    IF TG_OP='DELETE' THEN
        IF OLD.role_name='accountadmin'
           AND NOT nova_meta.user_store_other_accountadmin(OLD.user_name) THEN
            RAISE EXCEPTION 'The last accountadmin user cannot lose the role' USING ERRCODE='42501';
        END IF;
        RETURN OLD;
    END IF;
    NEW.granted_by:=current_setting('nova.principal',true);
    NEW.granted_at:=clock_timestamp();
    RETURN NEW;
END
$body$;
CREATE TRIGGER nova_user_role_rows BEFORE INSERT OR UPDATE OR DELETE ON nova_meta.nova_user_roles
    FOR EACH ROW EXECUTE FUNCTION nova_meta.nova_user_role_guard();

-- At commit, a user's default role is one of their roles.
CREATE FUNCTION nova_meta.nova_user_default_role_check() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE target text;
BEGIN
    target:=CASE WHEN TG_OP='DELETE' THEN OLD.user_name ELSE NEW.user_name END;
    IF EXISTS(SELECT 1 FROM nova_meta.nova_users u WHERE u.user_name=target
              AND NOT EXISTS(SELECT 1 FROM nova_meta.nova_user_roles r
                             WHERE r.user_name=u.user_name AND r.role_name=u.default_role)) THEN
        RAISE EXCEPTION 'A default role must be one of the user''s roles' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
END
$body$;
CREATE CONSTRAINT TRIGGER nova_user_default_role AFTER INSERT OR UPDATE ON nova_meta.nova_users
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    EXECUTE FUNCTION nova_meta.nova_user_default_role_check();
CREATE CONSTRAINT TRIGGER nova_user_role_default AFTER DELETE ON nova_meta.nova_user_roles
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    EXECUTE FUNCTION nova_meta.nova_user_default_role_check();

CREATE FUNCTION nova_meta.audit_nova_user() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE changed jsonb := '[]'::jsonb; action text; revision bigint; target text;
        -- current_user is always the owner here; who acted is the bound actor.
        bookkeeping boolean := nova_meta.user_store_sign_in_actor();
BEGIN
    IF session_user<>'nova_meta_web' OR NOT nova_meta.actor_context_valid()
       OR TG_TABLE_SCHEMA<>'nova_meta' OR TG_TABLE_NAME NOT IN ('nova_users','nova_user_roles') THEN
        RAISE EXCEPTION 'Invalid user audit source' USING ERRCODE='42501';
    END IF;
    IF TG_TABLE_NAME='nova_user_roles' THEN
        IF TG_OP='DELETE'
           AND NOT EXISTS(SELECT 1 FROM nova_meta.nova_users WHERE user_name=OLD.user_name) THEN
            RETURN NULL;  -- the removal of the user is the audited event
        END IF;
        INSERT INTO nova_meta.audit_log (query_id,event_type,object_type,object_name,action,status,
            decision,metadata_table,metadata_key,metadata_revision)
        VALUES (gen_random_uuid()::text,'metadata','nova_user',
            CASE WHEN TG_OP='INSERT' THEN NEW.user_name ELSE OLD.user_name END,
            CASE WHEN TG_OP='INSERT' THEN 'GRANT_ROLE' ELSE 'REVOKE_ROLE' END,'SUCCESS','ALLOW',
            'nova_user_roles',jsonb_build_object(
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
    INSERT INTO nova_meta.audit_log (query_id,event_type,object_type,object_name,action,status,
        decision,metadata_table,metadata_key,metadata_revision)
    VALUES (gen_random_uuid()::text,'metadata','nova_user',target,action,'SUCCESS','ALLOW',
        'nova_users',jsonb_build_object('user_name',target,'changed',changed),revision);
    RETURN NULL;
END
$body$;
CREATE TRIGGER nova_user_audit AFTER INSERT OR UPDATE OR DELETE ON nova_meta.nova_users
    FOR EACH ROW EXECUTE FUNCTION nova_meta.audit_nova_user();
CREATE TRIGGER nova_user_role_audit AFTER INSERT OR DELETE ON nova_meta.nova_user_roles
    FOR EACH ROW EXECUTE FUNCTION nova_meta.audit_nova_user();

-- Sign-in reads one user's credential and roles. Only the sign-in service
-- actor, or the signed-in user for their own row (to confirm the current
-- password before a change), may call it.
CREATE FUNCTION nova_meta.user_sign_in_credential(p_user text)
RETURNS TABLE (password_hash text, must_change_password boolean, locked boolean,
               default_role text, roles text[], revision bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
BEGIN
    IF session_user<>'nova_meta_web'
       OR NOT (nova_meta.user_store_sign_in_actor() OR nova_meta.user_store_self(p_user)) THEN
        RAISE EXCEPTION 'Sign-in is not authorized' USING ERRCODE='42501';
    END IF;
    RETURN QUERY
        SELECT u.password_hash::text, u.must_change_password, u.locked, u.default_role::text,
               coalesce(array_agg(r.role_name::text ORDER BY r.role_name)
                        FILTER (WHERE r.role_name IS NOT NULL), '{}'::text[]),
               u.revision
        FROM nova_meta.nova_users u
        LEFT JOIN nova_meta.nova_user_roles r ON r.user_name=u.user_name
        WHERE u.user_name=p_user
        GROUP BY u.user_name;
END
$body$;

-- Sign-in records its outcome against the revision it verified. A success
-- clears the counter and stores a stronger rehash of the same password; a
-- failure counts, and the tenth in a row locks the user, except the last
-- usable accountadmin holder, who stays reachable. A changed row means the
-- verified password may no longer be current: 'stale', and no sign-in.
CREATE FUNCTION nova_meta.user_sign_in_recorded(
    p_user text, p_revision bigint, p_succeeded boolean, p_rehash text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE existing nova_meta.nova_users%ROWTYPE; lock_now boolean;
BEGIN
    IF session_user<>'nova_meta_web' OR NOT nova_meta.user_store_sign_in_actor() THEN
        RAISE EXCEPTION 'Sign-in is not authorized' USING ERRCODE='42501';
    END IF;
    SELECT * INTO existing FROM nova_meta.nova_users WHERE user_name=p_user FOR UPDATE;
    IF NOT FOUND THEN
        RETURN 'unknown';
    END IF;
    IF existing.revision<>p_revision THEN
        RETURN 'stale';
    END IF;
    IF p_succeeded THEN
        IF existing.locked OR existing.password_hash IS NULL THEN
            RETURN 'refused';
        END IF;
        IF p_rehash IS NOT NULL OR existing.failed_sign_ins<>0 THEN
            UPDATE nova_meta.nova_users
               SET failed_sign_ins=0, password_hash=coalesce(p_rehash,password_hash)
             WHERE user_name=p_user;
        END IF;
        RETURN 'signed_in';
    END IF;
    lock_now:=NOT existing.locked AND existing.failed_sign_ins+1>=10;
    IF lock_now AND nova_meta.user_store_holds_accountadmin(p_user)
       AND NOT nova_meta.user_store_other_accountadmin(p_user) THEN
        lock_now:=false;
    END IF;
    UPDATE nova_meta.nova_users
       SET failed_sign_ins=least(failed_sign_ins+1,1000000), locked=locked OR lock_now
     WHERE user_name=p_user;
    RETURN CASE WHEN lock_now THEN 'locked' ELSE 'refused' END;
END
$body$;

REVOKE ALL ON FUNCTION nova_meta.user_store_administrator(), nova_meta.user_store_accountadmin(),
    nova_meta.user_store_self(text), nova_meta.user_store_sign_in_actor(),
    nova_meta.user_store_holds_accountadmin(text), nova_meta.user_store_other_accountadmin(text),
    nova_meta.nova_user_guard(), nova_meta.nova_user_role_guard(),
    nova_meta.nova_user_default_role_check(), nova_meta.audit_nova_user(),
    nova_meta.user_sign_in_credential(text),
    nova_meta.user_sign_in_recorded(text,bigint,boolean,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.user_store_administrator(), nova_meta.user_store_accountadmin(),
    nova_meta.user_store_self(text), nova_meta.user_store_sign_in_actor(),
    nova_meta.user_store_holds_accountadmin(text), nova_meta.user_store_other_accountadmin(text),
    nova_meta.user_sign_in_credential(text),
    nova_meta.user_sign_in_recorded(text,bigint,boolean,text) TO nova_meta_web;
