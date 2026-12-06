-- The users' roles for the engine's policy reader (ADR-003 D1.1 and D3,
-- W5 R2). The gateway lets a user activate a role (sign-in and USE ROLE)
-- when the user store grants it, directly or through the role hierarchy of
-- 0068; it reads the grants here, as it reads roles and privileges with
-- policy_store_roles() and policy_store_privileges(). Prepared for the
-- LakeSpace engine; StarRocks keeps signing users in until the W5 cutover.
--
-- * policy_store_user_roles() returns every user's direct role grants and
--   whether the user is locked; nothing else of nova_users (no password
--   material, no sign-in counters). A locked user activates no role.
-- * Callers: the engine's policy reader (SERVICE 'nova-policy' on the
--   maintenance login) only. Administrators read users through the web
--   login's row security (0065).
-- * Read only: nothing is written and the store revision does not move.
--
-- Reversal: rollback/0077_policy_store_user_roles.sql (metadata migrator --revert 77).
CREATE FUNCTION nova_meta.policy_store_user_roles()
RETURNS TABLE (user_name text, role_name text, locked boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
BEGIN
    IF NOT nova_meta.policy_store_reader() THEN
        RAISE EXCEPTION 'User role access is not authorized' USING ERRCODE='42501';
    END IF;
    RETURN QUERY
        SELECT r.user_name::text, r.role_name::text, u.locked
          FROM nova_meta.nova_user_roles r
          JOIN nova_meta.nova_users u ON u.user_name=r.user_name
         ORDER BY 1, 2;
END
$body$;

REVOKE ALL ON FUNCTION nova_meta.policy_store_user_roles() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.policy_store_user_roles() TO nova_meta_maintenance;
