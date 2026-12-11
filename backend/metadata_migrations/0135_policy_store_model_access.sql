-- Model grants for the ML API (decision B, docs/roadmap/DECISIONS_2026-12-11.md):
-- the application checks the caller's ownership of a model, or USAGE on it
-- from the policy store, before it lists, reads or scores the model.
--
-- * The store already records USAGE on one model (lakespace_object_privileges,
--   object_kind 'model', keyed by the ML registry's model ID) and USAGE on
--   ALL or FUTURE MODELS IN a database or schema (lakespace_scope_privileges,
--   object_kind 'model'). ALL privileges count as USAGE. The gateway reads
--   these and grants nothing with them; models are not engine objects.
-- * policy_store_privileges() (0069) is for administrators and the engine's
--   policy reader. A person who uses a model shared with their role is
--   neither, so policy_store_session_model_grants() returns only the model
--   grants that reach the caller's active role, directly or through the role
--   hierarchy over any number of levels, with the store revision. Grants to
--   roles the active role does not reach, grants with no model kind and who
--   granted them are never returned. Other roles the person holds do not
--   count: authorization is the one active role.
-- * Callers: a bound actor (USER or SERVICE) of the workloads that read
--   models for a person: the web, query, proxy, agent and automation logins,
--   each bound as its own service identity. Anything else is refused (42501).
-- * Nothing is written, so nothing is audited here; the application audits
--   its refusals.
--
-- Reversal: rollback/0135_policy_store_model_access.sql (metadata migrator --revert 135).

CREATE FUNCTION lakespace_meta.policy_store_session_model_grants()
RETURNS TABLE (scope text, object_id uuid, database_name text, schema_name text,
               privilege text, grantee_role text, store_revision bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
BEGIN
    IF lakespace_meta.actor_context_valid() IS NOT TRUE
       OR current_setting('lakespace.service_identity',true) IS DISTINCT FROM session_user
       OR session_user NOT IN ('lakespace_meta_web','lakespace_meta_query','lakespace_meta_proxy',
                               'lakespace_meta_agent','lakespace_meta_automation') THEN
        RAISE EXCEPTION 'Model grant access is not authorized' USING ERRCODE='42501';
    END IF;
    RETURN QUERY
        WITH RECURSIVE reached(name) AS (
            SELECT lower(current_setting('lakespace.active_role',true))
            UNION
            SELECT g.granted_role::text FROM lakespace_meta.lakespace_role_grants g
            JOIN reached ON g.grantee_role=reached.name
        ), revision AS (
            SELECT revision FROM lakespace_meta.lakespace_policy_revision
        )
        SELECT 'object'::text, o.object_id, NULL::text, NULL::text, o.privilege::text,
               o.grantee_role::text, (SELECT revision FROM revision)
          FROM lakespace_meta.lakespace_object_privileges o
          JOIN reached ON reached.name=o.grantee_role
         WHERE o.object_kind='model' AND o.privilege IN ('USAGE','ALL')
        UNION ALL
        SELECT s.scope::text, NULL::uuid, s.database_name::text, s.schema_name::text,
               s.privilege::text, s.grantee_role::text, (SELECT revision FROM revision)
          FROM lakespace_meta.lakespace_scope_privileges s
          JOIN reached ON reached.name=s.grantee_role
         WHERE s.scope IN ('all','future') AND s.object_kind='model'
           AND s.privilege IN ('USAGE','ALL')
        ORDER BY 1, 2, 3, 4, 6;
END
$body$;

REVOKE ALL ON FUNCTION lakespace_meta.policy_store_session_model_grants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lakespace_meta.policy_store_session_model_grants()
    TO lakespace_meta_web, lakespace_meta_query, lakespace_meta_proxy, lakespace_meta_agent,
       lakespace_meta_automation;
