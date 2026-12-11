-- Open web sessions follow a REVOKE ROLE run in SQL on the gateway
-- (POLICY_STORE.md, "Roles granted in SQL"; USER_STORE.md, "Sessions and
-- role changes").
--
-- The gateway cannot reach the app's session store (Redis), so the store
-- records the intent instead, in the revoke's own transaction:
--
-- * lakespace_session_role_fences holds one event per revoke that took a role
--   away from users: the users whose open sessions must re-read their roles,
--   the revoked role, the grantee (the user, or the role it was revoked from),
--   and the store revision the revoke committed. For REVOKE ROLE r FROM USER u
--   that is u; for REVOKE ROLE r FROM ROLE p it is every user who holds p or a
--   role that inherits p at any depth, read under the role-change lock. A
--   grant, a revoke that changed nothing and a refused revoke write nothing,
--   and the event rolls back with the revoke.
-- * The app's outbox worker (lakespace_meta_outbox, a SERVICE actor) claims
--   events with a lease and fencing token, as it claims job wakeups (0005):
--   claim increments lease_token and attempt; a deferral or receipt must name
--   the current, unexpired lease. It then fences each user's role epoch in the
--   session store and records the receipt (applied_at, applied_lease_token).
--   A receipt is immutable. Redelivery is safe: the fence is idempotent.
-- * Change_role_grant (0136) is the only writer: the owner, inside that
--   SECURITY DEFINER function on the engine's login. No login inserts or
--   deletes rows; the outbox login reads and updates the lease and receipt
--   columns only, under forced RLS (job_worker('outbox')).
--
-- Reversal: rollback/0137_sql_role_revoke_session_fences.sql (metadata migrator --revert 137).

CREATE TABLE lakespace_meta.lakespace_session_role_fences (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_names text[] NOT NULL CHECK (cardinality(user_names) > 0),
    cause varchar(32) NOT NULL CHECK (cause IN ('REVOKE_ROLE_FROM_USER','REVOKE_ROLE_FROM_ROLE')),
    role_name varchar(128) NOT NULL,
    grantee varchar(128) NOT NULL,
    store_revision bigint NOT NULL CHECK (store_revision > 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
    lease_holder uuid,
    lease_token bigint NOT NULL DEFAULT 0 CHECK (lease_token >= 0),
    lease_expires_at timestamptz,
    applied_at timestamptz,
    applied_lease_token bigint,
    CHECK ((lease_holder IS NULL) = (lease_expires_at IS NULL)),
    CHECK ((applied_at IS NULL) = (applied_lease_token IS NULL))
);
CREATE INDEX lakespace_session_role_fences_due
    ON lakespace_meta.lakespace_session_role_fences (next_attempt_at, created_at, id)
    WHERE applied_at IS NULL;

-- Claims, deferrals and receipts follow the lease, as outbox_lease_guard (0005).
CREATE FUNCTION lakespace_meta.lakespace_session_role_fence_lease() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    IF OLD.applied_at IS NOT NULL THEN
        RAISE EXCEPTION 'An applied session fence is immutable' USING ERRCODE='23514';
    END IF;
    IF ROW(NEW.id, NEW.user_names, NEW.cause, NEW.role_name, NEW.grantee, NEW.store_revision,
           NEW.created_at)
       IS DISTINCT FROM ROW(OLD.id, OLD.user_names, OLD.cause, OLD.role_name, OLD.grantee,
           OLD.store_revision, OLD.created_at) THEN
        RAISE EXCEPTION 'A session fence event is immutable' USING ERRCODE='23514';
    END IF;
    IF NEW.lease_token = OLD.lease_token + 1 THEN
        IF (OLD.lease_expires_at IS NOT NULL AND OLD.lease_expires_at > clock_timestamp())
           OR NEW.attempt <> OLD.attempt + 1 OR NEW.lease_holder IS NULL
           OR NEW.lease_expires_at <= clock_timestamp() OR NEW.applied_at IS NOT NULL THEN
            RAISE EXCEPTION 'Invalid session fence claim' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.lease_token <> OLD.lease_token OR NEW.attempt <> OLD.attempt
       OR OLD.lease_holder IS NULL OR OLD.lease_expires_at <= clock_timestamp()
       OR (NEW.lease_holder IS DISTINCT FROM OLD.lease_holder AND NEW.lease_holder IS NOT NULL) THEN
        RAISE EXCEPTION 'Expired or invalid session fence lease' USING ERRCODE='23514';
    END IF;
    IF NEW.applied_at IS NOT NULL
       AND (NEW.applied_lease_token IS DISTINCT FROM OLD.lease_token
            OR NEW.lease_holder IS DISTINCT FROM OLD.lease_holder) THEN
        RAISE EXCEPTION 'A session fence receipt names another lease' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$body$;
CREATE TRIGGER lakespace_session_role_fence_lease
    BEFORE UPDATE ON lakespace_meta.lakespace_session_role_fences
    FOR EACH ROW EXECUTE FUNCTION lakespace_meta.lakespace_session_role_fence_lease();

ALTER TABLE lakespace_meta.lakespace_session_role_fences ENABLE ROW LEVEL SECURITY;
ALTER TABLE lakespace_meta.lakespace_session_role_fences FORCE ROW LEVEL SECURITY;
REVOKE ALL ON lakespace_meta.lakespace_session_role_fences FROM PUBLIC;
-- The owner writes only inside change_role_grant, on the engine's login.
CREATE POLICY lakespace_session_role_fences_record
    ON lakespace_meta.lakespace_session_role_fences FOR INSERT TO lakespace_meta_owner
    WITH CHECK (session_user='lakespace_meta_engine' AND applied_at IS NULL
                AND lease_holder IS NULL AND lease_token=0 AND attempt=0);
CREATE POLICY lakespace_session_role_fences_read
    ON lakespace_meta.lakespace_session_role_fences FOR SELECT TO lakespace_meta_outbox
    USING (lakespace_meta.job_worker('outbox'));
CREATE POLICY lakespace_session_role_fences_lease
    ON lakespace_meta.lakespace_session_role_fences FOR UPDATE TO lakespace_meta_outbox
    USING (lakespace_meta.job_worker('outbox')) WITH CHECK (lakespace_meta.job_worker('outbox'));
GRANT SELECT ON lakespace_meta.lakespace_session_role_fences TO lakespace_meta_outbox;
GRANT UPDATE (next_attempt_at, attempt, lease_holder, lease_token, lease_expires_at,
              applied_at, applied_lease_token)
    ON lakespace_meta.lakespace_session_role_fences TO lakespace_meta_outbox;

-- change_role_grant (0136) with the event: unchanged otherwise.
CREATE OR REPLACE FUNCTION lakespace_meta.change_role_grant(
    p_grant boolean, p_role text, p_grantee_kind text, p_grantee text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE v_role text; v_user text; v_role_grantee text; changed integer; outcome text;
        affected text[];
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
        outcome:=lakespace_meta.revoke_role_from_role(v_role, v_role_grantee);
        IF outcome='revoked' THEN
            -- Users who hold the grantee, or a role that inherits it at any
            -- depth: each may have reached the revoked role through it.
            WITH RECURSIVE reaching(role_name) AS (
                SELECT v_role_grantee
                UNION
                SELECT g.grantee_role::text FROM lakespace_meta.lakespace_role_grants g
                  JOIN reaching r ON g.granted_role::text=r.role_name)
            SELECT array_agg(DISTINCT u.user_name::text ORDER BY u.user_name::text) INTO affected
              FROM lakespace_meta.lakespace_user_roles u
              JOIN reaching r ON u.role_name::text=r.role_name;
            IF affected IS NOT NULL THEN
                INSERT INTO lakespace_meta.lakespace_session_role_fences
                    (user_names, cause, role_name, grantee, store_revision)
                SELECT affected, 'REVOKE_ROLE_FROM_ROLE', v_role, v_role_grantee, p.revision
                  FROM lakespace_meta.lakespace_policy_revision p;
            END IF;
        END IF;
        RETURN outcome;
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
    INSERT INTO lakespace_meta.lakespace_session_role_fences
        (user_names, cause, role_name, grantee, store_revision)
    VALUES (ARRAY[v_user], 'REVOKE_ROLE_FROM_USER', v_role, v_user,
            lakespace_meta.policy_store_bump());
    RETURN 'revoked';
END
$body$;
