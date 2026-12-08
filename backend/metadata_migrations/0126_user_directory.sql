-- The names a signed-in person may look up to share with or hand over to
-- (W5 B2, no StarRocks). Workspace and dashboard sharing, the LakeStudio role
-- picker and agent transfer check that a person or role exists, show how many
-- people hold a shared role, and check which roles a transfer recipient holds.
-- They read StarRocks as root before; the user store (0065) and the policy
-- store (0068) show other people and every role to administrators only.
--
-- directory_users() returns every user name, directory_roles() every role
-- name with the number of people granted it directly, and
-- directory_user_roles(name) the roles granted to one named person. No
-- password material, lock state, default role or grant is returned. Only a
-- bound USER actor on the web login may call them.
--
-- Reversal: rollback/0126_user_directory.sql (metadata migrator --revert 126).

CREATE FUNCTION nova_meta.directory_users() RETURNS TABLE (user_name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
BEGIN
    IF NOT (session_user='nova_meta_web' AND nova_meta.actor_context_valid()
            AND current_setting('nova.principal_type',true)='USER') THEN
        RAISE EXCEPTION 'Directory access is not authorized' USING ERRCODE='42501';
    END IF;
    RETURN QUERY SELECT u.user_name::text FROM nova_meta.nova_users u ORDER BY u.user_name;
END
$body$;

CREATE FUNCTION nova_meta.directory_roles() RETURNS TABLE (role_name text, member_count bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
BEGIN
    IF NOT (session_user='nova_meta_web' AND nova_meta.actor_context_valid()
            AND current_setting('nova.principal_type',true)='USER') THEN
        RAISE EXCEPTION 'Directory access is not authorized' USING ERRCODE='42501';
    END IF;
    RETURN QUERY
        SELECT r.role_name::text, count(u.user_name)
        FROM nova_meta.nova_roles r
        LEFT JOIN nova_meta.nova_user_roles u ON u.role_name=r.role_name
        GROUP BY r.role_name ORDER BY r.role_name;
END
$body$;

CREATE FUNCTION nova_meta.directory_user_roles(p_user_name text) RETURNS TABLE (role_name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
BEGIN
    IF NOT (session_user='nova_meta_web' AND nova_meta.actor_context_valid()
            AND current_setting('nova.principal_type',true)='USER') THEN
        RAISE EXCEPTION 'Directory access is not authorized' USING ERRCODE='42501';
    END IF;
    RETURN QUERY SELECT u.role_name::text FROM nova_meta.nova_user_roles u
        WHERE u.user_name=p_user_name ORDER BY u.role_name;
END
$body$;

REVOKE ALL ON FUNCTION nova_meta.directory_users() FROM PUBLIC;
REVOKE ALL ON FUNCTION nova_meta.directory_roles() FROM PUBLIC;
REVOKE ALL ON FUNCTION nova_meta.directory_user_roles(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.directory_users() TO nova_meta_web;
GRANT EXECUTE ON FUNCTION nova_meta.directory_roles() TO nova_meta_web;
GRANT EXECUTE ON FUNCTION nova_meta.directory_user_roles(text) TO nova_meta_web;
