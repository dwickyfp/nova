-- What a caller who is not an administrator may read from the policy store
-- (W5, LakeSpace only engine). Access
-- Control, the Explorer access panel and the role list read the role graph
-- through policy_store_roles() (0068), which only an administrator or the
-- engine's policy reader may call. A person who is not an administrator
-- still needs the roles their own session reaches to describe their roles
-- and to show which grants reach them through inheritance.
--
-- policy_store_session_roles() returns, in policy_store_roles()'s shape, the
-- roles the calling person holds (nova_user_roles) and their active role,
-- with every role these inherit over any number of levels. A role the
-- session does not reach is never returned, and only a bound USER actor on
-- the web login may call it.
--
-- policy_store_revision() returns the store revision (0066) to any bound
-- actor of the product workloads. Query Autopilot records it with an
-- enrollment and replays a captured query only while it is unchanged, so a
-- grant or policy change since then stops the replay; its telemetry and
-- jobs run as SERVICE principals that may not read the role graph. The
-- number reveals nothing about any role or grant.
--
-- Reversal: rollback/0122_policy_store_session_reads.sql (metadata migrator --revert 122).

CREATE FUNCTION nova_meta.policy_store_session_roles()
RETURNS TABLE (role_name text, comment text, built_in boolean, role_revision bigint,
               inherits text[], store_revision bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
BEGIN
    IF NOT (session_user='nova_meta_web' AND nova_meta.actor_context_valid()
            AND current_setting('nova.principal_type',true)='USER') THEN
        RAISE EXCEPTION 'Role graph access is not authorized' USING ERRCODE='42501';
    END IF;
    RETURN QUERY
        WITH RECURSIVE reached(name) AS (
            SELECT u.role_name::text FROM nova_meta.nova_user_roles u
            WHERE u.user_name=current_setting('nova.principal',true)
            UNION
            SELECT lower(current_setting('nova.active_role',true))
            UNION
            SELECT g.granted_role::text FROM nova_meta.nova_role_grants g
            JOIN reached ON g.grantee_role=reached.name
        )
        SELECT r.role_name::text, r.comment::text, r.built_in, r.revision,
               coalesce(array_agg(g.granted_role::text ORDER BY g.granted_role)
                        FILTER (WHERE g.granted_role IS NOT NULL), '{}'::text[]),
               (SELECT revision FROM nova_meta.nova_policy_revision)
        FROM nova_meta.nova_roles r
        JOIN reached ON reached.name=r.role_name
        LEFT JOIN nova_meta.nova_role_grants g ON g.grantee_role=r.role_name
        GROUP BY r.role_name
        ORDER BY r.role_name;
END
$body$;

REVOKE ALL ON FUNCTION nova_meta.policy_store_session_roles() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.policy_store_session_roles() TO nova_meta_web;

CREATE FUNCTION nova_meta.policy_store_revision() RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    IF nova_meta.actor_context_valid() IS NOT TRUE THEN
        RAISE EXCEPTION 'Policy store access is not authorized' USING ERRCODE='42501';
    END IF;
    RETURN (SELECT revision FROM nova_meta.nova_policy_revision);
END
$body$;

REVOKE ALL ON FUNCTION nova_meta.policy_store_revision() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.policy_store_revision()
    TO nova_meta_web,nova_meta_query,nova_meta_proxy,nova_meta_scheduler,nova_meta_automation;
