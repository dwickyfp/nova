-- The MySQL proxy signs users in against the user store (ADR-003 D3.4).
-- Its own login, nova_meta_proxy, may run sign-in as the sign-in service
-- actor: read one credential and record the outcome (the failure counter,
-- lockout and a rehash of the same password), audited as on the web login.
-- It reads no user rows directly, has no self path (it cannot confirm or
-- change a user's own password) and administers nothing. The web login keeps
-- every right 0065 gave it.
--
-- The three functions are 0065's with only their caller check widened.
--
-- Reversal: rollback/0067_proxy_sign_in.sql (metadata migrator --revert 67).

CREATE OR REPLACE FUNCTION nova_meta.user_sign_in_credential(p_user text)
RETURNS TABLE (password_hash text, must_change_password boolean, locked boolean,
               default_role text, roles text[], revision bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
BEGIN
    IF NOT ((session_user='nova_meta_web'
             AND (nova_meta.user_store_sign_in_actor() OR nova_meta.user_store_self(p_user)))
            OR (session_user='nova_meta_proxy' AND nova_meta.user_store_sign_in_actor())) THEN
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

CREATE OR REPLACE FUNCTION nova_meta.user_sign_in_recorded(
    p_user text, p_revision bigint, p_succeeded boolean, p_rehash text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE existing nova_meta.nova_users%ROWTYPE; lock_now boolean;
BEGIN
    IF session_user NOT IN ('nova_meta_web','nova_meta_proxy')
       OR NOT nova_meta.user_store_sign_in_actor() THEN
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

CREATE OR REPLACE FUNCTION nova_meta.audit_nova_user() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE changed jsonb := '[]'::jsonb; action text; revision bigint; target text;
        -- current_user is always the owner here; who acted is the bound actor.
        bookkeeping boolean := nova_meta.user_store_sign_in_actor();
BEGIN
    IF NOT nova_meta.actor_context_valid()
       OR NOT (session_user='nova_meta_web'
               OR (session_user='nova_meta_proxy' AND bookkeeping AND TG_OP='UPDATE'
                   AND TG_TABLE_NAME='nova_users'))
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

GRANT EXECUTE ON FUNCTION nova_meta.user_sign_in_credential(text),
    nova_meta.user_sign_in_recorded(text,bigint,boolean,text) TO nova_meta_proxy;
