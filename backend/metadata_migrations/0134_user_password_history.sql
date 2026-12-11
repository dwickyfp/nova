-- Password history for the user store: a new password may not be one of the
-- user's last three passwords (USER_STORE.md, "Password history").
--
-- * lakespace_user_password_history keeps, per user, the verifiers of the
--   last three passwords set: the current one and the two before it. A
--   verifier is the Argon2id PHC string, the form lakespace_users.password_hash
--   holds, under the same check. Nothing stores a password.
-- * A trigger on lakespace_users records every new password in the same
--   transaction: creation with a password, an administrator's set or reset and
--   the user's own change. It keeps the newest three and drops the rest. A
--   sign-in rehash of the same password (the sign-in actor's bookkeeping)
--   records nothing. Existing users' current verifiers are carried in here.
-- * PostgreSQL cannot verify Argon2id, so the application compares a new
--   password with the history before it writes one. user_password_history
--   returns the verifiers and the user's revision, on the web login only, to
--   the user themself or to an administrator who may change that user (a user
--   holding accountadmin needs an ACCOUNTADMIN actor). The write that follows
--   names that revision (compare-and-swap), so two concurrent changes cannot
--   both pass against the same history: the second is a conflict.
-- * No login has any privilege on the table, and nothing else returns a
--   verifier. A new verifier identical to one in the history is refused here
--   as well.
--
-- Reversal: rollback/0134_user_password_history.sql (metadata migrator --revert 134).

CREATE TABLE lakespace_meta.lakespace_user_password_history (
    user_name varchar(128) NOT NULL
        REFERENCES lakespace_meta.lakespace_users(user_name) ON DELETE CASCADE,
    sequence bigint GENERATED ALWAYS AS IDENTITY,
    password_hash varchar(512) NOT NULL
        CHECK (password_hash ~ '^\$argon2id\$v=19\$m=[0-9]{1,7},t=[0-9]{1,3},p=[0-9]{1,3}\$[A-Za-z0-9+/]{11,}\$[A-Za-z0-9+/]{22,}$'),
    set_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (user_name, sequence)
);
ALTER TABLE lakespace_meta.lakespace_user_password_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE lakespace_meta.lakespace_user_password_history FORCE ROW LEVEL SECURITY;
-- The owner acts only inside the functions below and for the cascade from a
-- removed user.
CREATE POLICY lakespace_user_password_history_owner
    ON lakespace_meta.lakespace_user_password_history TO lakespace_meta_owner
    USING (true) WITH CHECK (true);
REVOKE ALL ON lakespace_meta.lakespace_user_password_history FROM PUBLIC;

-- Records a new password's verifier and keeps the newest three.
CREATE FUNCTION lakespace_meta.lakespace_user_password_recorded() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    IF TG_TABLE_SCHEMA<>'lakespace_meta' OR TG_TABLE_NAME<>'lakespace_users' THEN
        RAISE EXCEPTION 'Invalid password history source' USING ERRCODE='42501';
    END IF;
    IF NEW.password_hash IS NULL
       OR (TG_OP='UPDATE' AND NEW.password_hash IS NOT DISTINCT FROM OLD.password_hash) THEN
        RETURN NULL;
    END IF;
    IF TG_OP='UPDATE' AND lakespace_meta.user_store_sign_in_actor() THEN
        RETURN NULL;  -- a rehash of the same password at sign-in
    END IF;
    IF EXISTS(SELECT 1 FROM lakespace_meta.lakespace_user_password_history
              WHERE user_name=NEW.user_name AND password_hash=NEW.password_hash) THEN
        RAISE EXCEPTION 'The password is one of the last three' USING ERRCODE='23514';
    END IF;
    INSERT INTO lakespace_meta.lakespace_user_password_history (user_name,password_hash)
    VALUES (NEW.user_name, NEW.password_hash);
    DELETE FROM lakespace_meta.lakespace_user_password_history h
     WHERE h.user_name=NEW.user_name
       AND h.sequence NOT IN (SELECT k.sequence FROM lakespace_meta.lakespace_user_password_history k
                              WHERE k.user_name=NEW.user_name ORDER BY k.sequence DESC LIMIT 3);
    RETURN NULL;
END
$body$;
CREATE TRIGGER lakespace_user_password_history
    AFTER INSERT OR UPDATE OF password_hash ON lakespace_meta.lakespace_users
    FOR EACH ROW EXECUTE FUNCTION lakespace_meta.lakespace_user_password_recorded();

-- The verifiers a new password is compared with, newest first, and the
-- revision the change must name. The user themself, or an administrator who
-- may change that user.
CREATE FUNCTION lakespace_meta.user_password_history(p_user text)
RETURNS TABLE (verifiers text[], revision bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
BEGIN
    IF session_user<>'lakespace_meta_web' OR NOT lakespace_meta.actor_context_valid()
       OR NOT (lakespace_meta.user_store_self(p_user)
               OR (lakespace_meta.user_store_administrator()
                   AND (lakespace_meta.user_store_accountadmin()
                        OR NOT lakespace_meta.user_store_holds_accountadmin(p_user)))) THEN
        RAISE EXCEPTION 'Password history access is not authorized' USING ERRCODE='42501';
    END IF;
    RETURN QUERY
        SELECT array(SELECT h.password_hash::text
                       FROM lakespace_meta.lakespace_user_password_history h
                      WHERE h.user_name=u.user_name
                      ORDER BY h.sequence DESC LIMIT 3),
               u.revision
          FROM lakespace_meta.lakespace_users u
         WHERE u.user_name=p_user;
END
$body$;

INSERT INTO lakespace_meta.lakespace_user_password_history (user_name,password_hash,set_at)
SELECT user_name, password_hash, coalesce(password_changed_at, clock_timestamp())
  FROM lakespace_meta.lakespace_users
 WHERE password_hash IS NOT NULL
 ORDER BY user_name;

REVOKE ALL ON FUNCTION lakespace_meta.lakespace_user_password_recorded(),
    lakespace_meta.user_password_history(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lakespace_meta.user_password_history(text) TO lakespace_meta_web;
