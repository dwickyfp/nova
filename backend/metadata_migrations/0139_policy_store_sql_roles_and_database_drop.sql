-- CREATE ROLE and DROP ROLE as SQL statements in a gateway session, and the
-- grants by name a DROP DATABASE removes with an internal database
-- (POLICY_STORE.md, "Roles created in SQL" and "Grants of a dropped
-- database"). The gateway calls these on its own login (lakespace_meta_engine,
-- 0080) as the signed-in USER and that user's active role, as it calls
-- change_role_grant (0136); the store decides who may.
--
-- * change_role_definition(create, role, comment) creates a role (0068
--   create_role) and returns 'created' or 'exists', or drops one and returns
--   'dropped' or 'missing'. Who may is the store's role administration: a
--   bound USER actor whose active role is an administrator role
--   (accountadmin, securityadmin, user_admin, security_admin), as for
--   change_role_grant and the app's role administration (LakeSpaceRoleAdmin).
--   A role name is a plain name: a letter or underscore, then letters,
--   digits, underscores or dollar signs, at most 128 characters, folded to
--   lower case (the app's _plain rule); anything else is 22023.
-- * ACCOUNTADMIN, and any built-in role, is never dropped ('protected role',
--   42501). A role a user holds is not dropped (2BP01): revoke it from the
--   user first. A role that owns engine objects is not dropped (23503):
--   transfer their ownership first. The role's hierarchy edges and grants go
--   with it, each audited (drop_role, 0068).
-- * Open web sessions are not fenced here: the app fences the users a
--   worksheet's CREATE ROLE or DROP ROLE reaches, before and after the
--   statement, as its own role administration does (auth/session_roles).
-- * drop_database_grants(database) removes every grant by name on an internal
--   database (database scope, ALL and FUTURE in it), each audited, and bumps
--   the store revision, so a database created later under the same name
--   starts without them and its creator is granted its use again (0128). Who
--   may: an administrator role, or an active role that holds CREATE SCHEMA,
--   ALL or OWNERSHIP on that database, directly or through the role
--   hierarchy (the creator's grant, 0128). A database with no grant left
--   returns 0 for anyone, so a drop that stopped half way can be finished.
--   While a row access or masking policy is defined in the database, or
--   attached to a table in it, it refuses (2BP01) and changes nothing: an
--   administrator detaches and drops those first.
-- * Every change takes the lock its kind takes, bumps the store revision and
--   is audited in the same transaction (CREATE_ROLE, DROP_ROLE, REVOKE_ROLE
--   for an edge, REVOKE_PRIVILEGE). The engine login still has no grant on
--   any table and the web login does not get these functions.
--
-- Reversal: rollback/0139_policy_store_sql_roles_and_database_drop.sql
-- (metadata migrator --revert 139).

-- CREATE ROLE r [COMMENT = c] (p_create) and DROP ROLE r: 'created',
-- 'exists', 'dropped' or 'missing'.
CREATE FUNCTION lakespace_meta.change_role_definition(
    p_create boolean, p_role text, p_comment text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE v_role text; existing lakespace_meta.lakespace_roles%ROWTYPE;
BEGIN
    IF NOT (session_user='lakespace_meta_engine'
            AND lakespace_meta.user_store_administrator()) THEN
        RAISE EXCEPTION 'Role change is not authorized' USING ERRCODE='42501';
    END IF;
    IF p_create IS NULL THEN
        RAISE EXCEPTION 'CREATE or DROP is required' USING ERRCODE='22023';
    END IF;
    -- The administrator check again, and the lock every role change takes.
    PERFORM lakespace_meta.policy_store_role_change();
    v_role:=lakespace_meta.policy_store_role_name(p_role);
    IF v_role !~ '^[a-z_][a-z0-9_$]*$' OR length(v_role)>128 THEN
        RAISE EXCEPTION 'A role name is a plain name' USING ERRCODE='22023';
    END IF;
    IF p_create THEN
        RETURN lakespace_meta.create_role(v_role, NULLIF(p_comment,''));
    END IF;
    IF v_role='accountadmin' THEN
        RAISE EXCEPTION 'protected role' USING ERRCODE='42501';
    END IF;
    SELECT * INTO existing FROM lakespace_meta.lakespace_roles WHERE role_name=v_role FOR UPDATE;
    IF NOT FOUND THEN
        RETURN 'missing';
    END IF;
    IF existing.built_in THEN
        RAISE EXCEPTION 'protected role' USING ERRCODE='42501';
    END IF;
    IF EXISTS(SELECT 1 FROM lakespace_meta.lakespace_user_roles WHERE role_name=v_role) THEN
        RAISE EXCEPTION 'The role is still granted to a user' USING ERRCODE='2BP01';
    END IF;
    IF EXISTS(SELECT 1 FROM lakespace_meta.lakespace_object_ownership WHERE owner_role=v_role) THEN
        RAISE EXCEPTION 'The role still owns objects' USING ERRCODE='23503';
    END IF;
    -- Removes the edges and grants (each audited), the role (audited) and
    -- bumps the store revision.
    PERFORM lakespace_meta.drop_role(v_role, existing.revision);
    RETURN 'dropped';
END
$body$;

-- DROP DATABASE d of an internal database: the grants by name on d go.
-- Returns how many were removed.
CREATE FUNCTION lakespace_meta.drop_database_grants(p_database text)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE v_role text; removed integer;
BEGIN
    IF NOT (session_user='lakespace_meta_engine' AND lakespace_meta.actor_context_valid()
            AND current_setting('lakespace.principal_type',true)='USER') THEN
        RAISE EXCEPTION 'Privilege change is not authorized' USING ERRCODE='42501';
    END IF;
    IF p_database IS NULL OR p_database !~ '^[a-z][a-z0-9_]{0,62}$' THEN
        RAISE EXCEPTION 'A database name is required' USING ERRCODE='22023';
    END IF;
    -- The lock every data-policy change takes (0079): no policy is defined
    -- in the database or attached to its tables while this one checks.
    PERFORM pg_advisory_xact_lock(hashtextextended('lakespace_meta.lakespace_data_policies',0));
    IF EXISTS(SELECT 1 FROM lakespace_meta.lakespace_policy_attachments
               WHERE database_name=p_database)
       OR EXISTS(SELECT 1 FROM lakespace_meta.lakespace_data_policies
                  WHERE left(policy_name, length(p_database)+1)=p_database||'.') THEN
        RAISE EXCEPTION 'Policies are defined in or attached to the database' USING ERRCODE='2BP01';
    END IF;
    IF NOT EXISTS(SELECT 1 FROM lakespace_meta.lakespace_scope_privileges
                   WHERE database_name=p_database) THEN
        RETURN 0;
    END IF;
    v_role:=lower(current_setting('lakespace.active_role',true));
    IF NOT (lakespace_meta.user_store_administrator()
            OR EXISTS (
                WITH RECURSIVE held(role_name) AS (
                    SELECT v_role::varchar
                    UNION
                    SELECT g.granted_role FROM lakespace_meta.lakespace_role_grants g
                      JOIN held h ON g.grantee_role=h.role_name)
                SELECT 1 FROM lakespace_meta.lakespace_scope_privileges s
                  JOIN held h ON s.grantee_role=h.role_name
                 WHERE s.scope='database' AND s.database_name=p_database
                   AND s.privilege IN ('CREATE SCHEMA','ALL','OWNERSHIP'))) THEN
        RAISE EXCEPTION 'Privilege change is not authorized' USING ERRCODE='42501';
    END IF;
    DELETE FROM lakespace_meta.lakespace_scope_privileges WHERE database_name=p_database;
    GET DIAGNOSTICS removed = ROW_COUNT;
    PERFORM lakespace_meta.policy_store_bump();
    RETURN removed;
END
$body$;

REVOKE ALL ON FUNCTION lakespace_meta.change_role_definition(boolean,text,text),
    lakespace_meta.drop_database_grants(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lakespace_meta.change_role_definition(boolean,text,text),
    lakespace_meta.drop_database_grants(text) TO lakespace_meta_engine;
