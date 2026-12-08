-- The creator of a LakeSpace (internal) database may use it. CREATE DATABASE
-- makes the database, then the gateway grants the creating role USAGE and
-- CREATE SCHEMA on it. A grant on a database is an administrator's
-- (grant_scope_privilege, 0080), so a creator that is not an administrator
-- role made a database it could not see.
--
-- * grant_database_creator(database, role) records those two grants. Only the
--   gateway's login calls it, for a bound USER actor whose active role is the
--   grantee and holds CREATE DATABASE on the account (or ALL), directly or
--   through the role hierarchy, and only for a database with no grant yet:
--   it never adds to a database someone already governs.
-- * Each grant is audited by the scope privileges trigger (0069) and bumps
--   the store revision, as grant_scope_privilege does.
-- * accountadmin holds CREATE DATABASE on the account, so the administrator
--   creates databases as Snowflake's does. Like the role seeds of 0068 and
--   0118, the seed is not a governed action and writes no audit event: the
--   audit trigger refuses a row without an actor, so it is off for this
--   statement only, inside the migration's transaction.
--
-- Reversal: rollback/0127_database_creator_grant.sql (metadata migrator --revert 127).

CREATE FUNCTION lakespace_meta.grant_database_creator(p_database text, p_role text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE v_role text;
BEGIN
    IF NOT (session_user='lakespace_meta_engine' AND lakespace_meta.actor_context_valid()
            AND current_setting('nova.principal_type',true)='USER') THEN
        RAISE EXCEPTION 'Privilege change is not authorized' USING ERRCODE='42501';
    END IF;
    IF p_database IS NULL OR p_database='' OR p_database ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION 'A database name is required' USING ERRCODE='22023';
    END IF;
    v_role:=lakespace_meta.policy_store_role_name(p_role);
    IF v_role IS DISTINCT FROM lower(current_setting('nova.active_role',true)) THEN
        RAISE EXCEPTION 'Privilege change is not authorized' USING ERRCODE='42501';
    END IF;
    IF NOT EXISTS (
        WITH RECURSIVE held(role_name) AS (
            SELECT v_role::varchar
            UNION
            SELECT g.granted_role FROM lakespace_meta.nova_role_grants g
              JOIN held h ON g.grantee_role=h.role_name)
        SELECT 1 FROM lakespace_meta.nova_scope_privileges s
          JOIN held h ON s.grantee_role=h.role_name
         WHERE s.scope='account' AND s.privilege IN ('CREATE DATABASE','ALL')) THEN
        RAISE EXCEPTION 'Privilege change is not authorized' USING ERRCODE='42501';
    END IF;
    IF EXISTS (SELECT 1 FROM lakespace_meta.nova_scope_privileges s
                WHERE s.database_name=p_database) THEN
        RAISE EXCEPTION 'Privilege change is not authorized' USING ERRCODE='42501';
    END IF;
    INSERT INTO lakespace_meta.nova_scope_privileges
        (scope,database_name,schema_name,object_kind,privilege,grantee_role,grant_option,
         granted_by)
    VALUES ('database',p_database,NULL,NULL,'USAGE',v_role,false,
            current_setting('nova.principal',true)),
           ('database',p_database,NULL,NULL,'CREATE SCHEMA',v_role,false,
            current_setting('nova.principal',true));
    PERFORM lakespace_meta.policy_store_bump();
    RETURN 'granted';
END
$body$;

REVOKE ALL ON FUNCTION lakespace_meta.grant_database_creator(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lakespace_meta.grant_database_creator(text,text)
    TO lakespace_meta_engine;

ALTER TABLE lakespace_meta.nova_scope_privileges DISABLE TRIGGER nova_scope_privileges_audit;
INSERT INTO lakespace_meta.nova_scope_privileges
    (scope,database_name,schema_name,object_kind,privilege,grantee_role,grant_option,granted_by)
VALUES ('account',NULL,NULL,NULL,'CREATE DATABASE','accountadmin',false,'lakespace-migration')
ON CONFLICT ON CONSTRAINT nova_scope_privileges_grant DO NOTHING;
ALTER TABLE lakespace_meta.nova_scope_privileges ENABLE TRIGGER nova_scope_privileges_audit;
PERFORM lakespace_meta.policy_store_bump();
