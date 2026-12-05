-- The Nova policy store's object privileges (ADR-003 D1.1), and user role
-- grants tied to the store's roles. Prepared for the Nova engine; Ranger and
-- StarRocks keep governing the product until the W5 cutover, and nothing in
-- the product path reads these tables yet.
--
-- * Privileges on one object are keyed by the engine object catalog's object
--   ID (nova_engine.engine_objects.object_id), as ownership is in 0066
--   (decided 2026-12-05): an object that takes a dropped object's name never
--   inherits its grants, and RENAME or UNDROP keeps them.
-- * Privileges on the account and on a database, and the ALL and FUTURE
--   scopes (ALL TABLES IN SCHEMA s, FUTURE TABLES IN DATABASE d, ...), are
--   keyed by name: they cover objects that do not exist yet.
-- * Which privilege applies to which kind follows the parser's table
--   (nova-sql statements.rs privileges_for / create_privileges_for,
--   grammar/governance.md section 2). ALL is stored as written.
-- * A grant names a role of nova_roles (0068). Dropping the role drops its
--   grants, each audited. Nothing is ever revoked from accountadmin.
-- * Who grants: an administrator (accountadmin, securityadmin, user_admin or
--   security_admin) on the web login, or, on one object, a user whose active
--   role owns the object (0066) or holds the privilege with grant option.
--   Scope, database and account privileges: administrators only.
-- * Every change bumps the store revision (0066) and is audited in the same
--   transaction. The engine's policy reader (SERVICE 'nova-policy' on the
--   maintenance login) reads them with policy_store_privileges(); the
--   ownership reconciler (SERVICE 'nova-object-ownership') retires the
--   grants of objects the catalog no longer has.
-- * nova_user_roles.role_name now references nova_roles: a user is granted
--   only a role the store has. The migration refuses (23503) while a user
--   holds a role the store lacks; an administrator creates it first.
--
-- Reversal: rollback/0069_nova_policy_privileges.sql (metadata migrator --revert 69).

-- Kinds and privileges (nova-sql privileges_for and create_privileges_for).
CREATE FUNCTION nova_meta.policy_store_privilege_valid(p_kind text, p_privilege text)
RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $body$
    SELECT p_privilege='ALL' OR CASE p_kind
        WHEN 'account' THEN p_privilege IN ('MONITOR','CREATE DATABASE','CREATE ROLE',
                                            'CREATE USER','CREATE CONNECTION')
        WHEN 'database' THEN p_privilege IN ('USAGE','MONITOR','CREATE SCHEMA')
        WHEN 'schema' THEN p_privilege IN ('USAGE','MONITOR','CREATE TABLE','CREATE VIEW',
            'CREATE DYNAMIC TABLE','CREATE STREAM','CREATE TASK','CREATE STAGE','CREATE PIPE',
            'CREATE MODEL','CREATE ROW ACCESS POLICY','CREATE MASKING POLICY')
        WHEN 'table' THEN p_privilege IN ('SELECT','INSERT','UPDATE','DELETE')
        WHEN 'view' THEN p_privilege='SELECT'
        WHEN 'stream' THEN p_privilege='SELECT'
        WHEN 'semantic_view' THEN p_privilege='SELECT'
        WHEN 'secure_view' THEN p_privilege='SELECT'
        WHEN 'dynamic_table' THEN p_privilege IN ('SELECT','OPERATE','MONITOR')
        WHEN 'stage' THEN p_privilege IN ('READ','WRITE','USAGE')
        WHEN 'task' THEN p_privilege IN ('OPERATE','MONITOR')
        WHEN 'pipe' THEN p_privilege IN ('OPERATE','MONITOR')
        WHEN 'connection' THEN p_privilege='USAGE'
        WHEN 'model' THEN p_privilege='USAGE'
        WHEN 'row_access_policy' THEN p_privilege='APPLY'
        WHEN 'masking_policy' THEN p_privilege='APPLY'
        ELSE false
    END
$body$;

-- Grants on one object, by object ID.
CREATE TABLE nova_meta.nova_object_privileges (
    object_id uuid NOT NULL,
    object_kind varchar(32) NOT NULL
        CHECK (object_kind IN ('schema','table','view','stream','semantic_view','secure_view',
                               'dynamic_table','stage','task','pipe','connection','model',
                               'row_access_policy','masking_policy')),
    privilege varchar(64) NOT NULL,
    grantee_role varchar(128) NOT NULL
        REFERENCES nova_meta.nova_roles(role_name) ON DELETE CASCADE,
    grant_option boolean NOT NULL DEFAULT false,
    granted_by varchar(128) NOT NULL,
    granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (object_id, privilege, grantee_role),
    CHECK (nova_meta.policy_store_privilege_valid(object_kind, privilege))
);
CREATE INDEX nova_object_privileges_by_role ON nova_meta.nova_object_privileges(grantee_role);

-- Grants by name: the account, a database, and ALL or FUTURE <kinds> IN a
-- database or schema.
CREATE TABLE nova_meta.nova_scope_privileges (
    scope_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    scope varchar(16) NOT NULL CHECK (scope IN ('account','database','all','future')),
    database_name varchar(256)
        CHECK (database_name IS NULL OR (database_name<>'' AND database_name !~ '[[:cntrl:]]')),
    schema_name varchar(256)
        CHECK (schema_name IS NULL OR (schema_name<>'' AND schema_name !~ '[[:cntrl:]]')),
    -- ALL and FUTURE: the kind of the objects covered.
    object_kind varchar(32),
    privilege varchar(64) NOT NULL,
    grantee_role varchar(128) NOT NULL
        REFERENCES nova_meta.nova_roles(role_name) ON DELETE CASCADE,
    grant_option boolean NOT NULL DEFAULT false,
    granted_by varchar(128) NOT NULL,
    granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (CASE scope
        WHEN 'account' THEN database_name IS NULL AND schema_name IS NULL AND object_kind IS NULL
        WHEN 'database' THEN database_name IS NOT NULL AND schema_name IS NULL
                             AND object_kind IS NULL
        ELSE database_name IS NOT NULL AND object_kind IS NOT NULL
             AND object_kind NOT IN ('account','database','schema')
    END),
    CHECK (nova_meta.policy_store_privilege_valid(
        CASE WHEN scope IN ('account','database') THEN scope ELSE object_kind END, privilege)),
    CONSTRAINT nova_scope_privileges_grant
        UNIQUE NULLS NOT DISTINCT (scope, database_name, schema_name, object_kind, privilege,
                                   grantee_role)
);
CREATE INDEX nova_scope_privileges_by_role ON nova_meta.nova_scope_privileges(grantee_role);

ALTER TABLE nova_meta.nova_object_privileges ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.nova_object_privileges FORCE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.nova_scope_privileges ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.nova_scope_privileges FORCE ROW LEVEL SECURITY;
-- Only the owner, inside the functions below, touches the rows.
CREATE POLICY nova_object_privileges_owner ON nova_meta.nova_object_privileges
    TO nova_meta_owner USING (true) WITH CHECK (true);
CREATE POLICY nova_scope_privileges_owner ON nova_meta.nova_scope_privileges
    TO nova_meta_owner USING (true) WITH CHECK (true);

-- May the actor grant or revoke p_privilege on one object: an administrator
-- on the web login, the object's owner, or a holder of the privilege with
-- grant option, by the active role.
CREATE FUNCTION nova_meta.policy_store_may_grant_on(p_object uuid, p_privilege text)
RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT session_user='nova_meta_web' AND (
        nova_meta.user_store_administrator()
        OR (nova_meta.actor_context_valid()
            AND current_setting('nova.principal_type',true)='USER'
            AND (EXISTS(SELECT 1 FROM nova_meta.nova_object_ownership o
                         WHERE o.object_id=p_object
                           AND o.owner_role=lower(current_setting('nova.active_role',true)))
                 OR EXISTS(SELECT 1 FROM nova_meta.nova_object_privileges g
                            WHERE g.object_id=p_object AND g.privilege=p_privilege
                              AND g.grant_option
                              AND g.grantee_role=lower(current_setting('nova.active_role',true))))))
$body$;

CREATE FUNCTION nova_meta.policy_store_privilege_name(p_privilege text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $body$
BEGIN
    IF p_privilege IS NULL OR btrim(p_privilege)='' THEN
        RAISE EXCEPTION 'A privilege is required' USING ERRCODE='22023';
    END IF;
    RETURN regexp_replace(upper(btrim(p_privilege)),'\s+',' ','g');
END
$body$;

-- Nothing is ever revoked from accountadmin.
CREATE FUNCTION nova_meta.policy_store_revocable(p_role text) RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $body$
BEGIN
    IF p_role='accountadmin' THEN
        RAISE EXCEPTION 'protected role' USING ERRCODE='42501';
    END IF;
END
$body$;

CREATE FUNCTION nova_meta.audit_nova_privilege() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
DECLARE row_data jsonb; action text; target text;
BEGIN
    row_data:=to_jsonb(CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END)
              - 'granted_at' - 'granted_by' - 'scope_id';
    action:=CASE TG_OP WHEN 'INSERT' THEN 'GRANT_PRIVILEGE'
                       WHEN 'UPDATE' THEN 'ALTER_GRANT'
                       ELSE 'REVOKE_PRIVILEGE' END;
    IF TG_TABLE_NAME='nova_object_privileges' THEN
        target:=row_data->>'object_id';
    ELSE
        target:=concat_ws('.',row_data->>'database_name',row_data->>'schema_name');
        IF target='' THEN
            target:='account';
        END IF;
    END IF;
    INSERT INTO nova_meta.audit_log (query_id,event_type,object_type,object_name,action,status,
        decision,metadata_table,metadata_key,metadata_revision)
    VALUES (gen_random_uuid()::text,'metadata','nova_privilege',target,action,'SUCCESS','ALLOW',
        TG_TABLE_NAME,row_data,1);
    RETURN NULL;
END
$body$;
CREATE TRIGGER nova_object_privileges_audit
    AFTER INSERT OR UPDATE OR DELETE ON nova_meta.nova_object_privileges
    FOR EACH ROW EXECUTE FUNCTION nova_meta.audit_nova_privilege();
CREATE TRIGGER nova_scope_privileges_audit
    AFTER INSERT OR UPDATE OR DELETE ON nova_meta.nova_scope_privileges
    FOR EACH ROW EXECUTE FUNCTION nova_meta.audit_nova_privilege();

-- GRANT p ON <kind> <object> TO ROLE r [WITH GRANT OPTION]: 'granted', or
-- 'already_granted' when nothing changes. Granting with grant option a
-- privilege held without it adds the option.
CREATE FUNCTION nova_meta.grant_object_privilege(p_object uuid, p_kind text, p_privilege text,
                                                 p_role text, p_grant_option boolean)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE v_privilege text; v_role text; changed integer;
BEGIN
    v_privilege:=nova_meta.policy_store_privilege_name(p_privilege);
    v_role:=nova_meta.policy_store_role_name(p_role);
    IF p_object IS NULL OR NOT nova_meta.policy_store_may_grant_on(p_object, v_privilege) THEN
        RAISE EXCEPTION 'Privilege change is not authorized' USING ERRCODE='42501';
    END IF;
    -- One object has one kind.
    IF EXISTS(SELECT 1 FROM nova_meta.nova_object_privileges
               WHERE object_id=p_object AND object_kind<>p_kind) THEN
        RAISE EXCEPTION 'The object is granted under another kind' USING ERRCODE='22023';
    END IF;
    INSERT INTO nova_meta.nova_object_privileges AS g
        (object_id,object_kind,privilege,grantee_role,grant_option,granted_by)
    VALUES (p_object,p_kind,v_privilege,v_role,coalesce(p_grant_option,false),
            current_setting('nova.principal',true))
    ON CONFLICT (object_id,privilege,grantee_role) DO UPDATE
       SET grant_option=true, granted_by=EXCLUDED.granted_by, granted_at=clock_timestamp()
     WHERE EXCLUDED.grant_option AND NOT g.grant_option;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed=0 THEN
        RETURN 'already_granted';
    END IF;
    PERFORM nova_meta.policy_store_bump();
    RETURN 'granted';
END
$body$;

-- REVOKE [GRANT OPTION FOR] p ON <object> FROM ROLE r: 'revoked' or
-- 'not_granted'.
CREATE FUNCTION nova_meta.revoke_object_privilege(p_object uuid, p_privilege text, p_role text,
                                                  p_grant_option_only boolean)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE v_privilege text; v_role text;
BEGIN
    v_privilege:=nova_meta.policy_store_privilege_name(p_privilege);
    v_role:=nova_meta.policy_store_role_name(p_role);
    IF p_object IS NULL OR NOT nova_meta.policy_store_may_grant_on(p_object, v_privilege) THEN
        RAISE EXCEPTION 'Privilege change is not authorized' USING ERRCODE='42501';
    END IF;
    PERFORM nova_meta.policy_store_revocable(v_role);
    IF coalesce(p_grant_option_only,false) THEN
        UPDATE nova_meta.nova_object_privileges SET grant_option=false
         WHERE object_id=p_object AND privilege=v_privilege AND grantee_role=v_role
           AND grant_option;
    ELSE
        DELETE FROM nova_meta.nova_object_privileges
         WHERE object_id=p_object AND privilege=v_privilege AND grantee_role=v_role;
    END IF;
    IF NOT FOUND THEN
        RETURN 'not_granted';
    END IF;
    PERFORM nova_meta.policy_store_bump();
    RETURN 'revoked';
END
$body$;

-- Grants by name. p_scope is 'account', 'database', 'all' or 'future'.
CREATE FUNCTION nova_meta.grant_scope_privilege(p_scope text, p_database text, p_schema text,
                                                p_kind text, p_privilege text, p_role text,
                                                p_grant_option boolean)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE v_privilege text; v_role text; changed integer;
BEGIN
    IF NOT (session_user='nova_meta_web' AND nova_meta.user_store_administrator()) THEN
        RAISE EXCEPTION 'Privilege change is not authorized' USING ERRCODE='42501';
    END IF;
    v_privilege:=nova_meta.policy_store_privilege_name(p_privilege);
    v_role:=nova_meta.policy_store_role_name(p_role);
    INSERT INTO nova_meta.nova_scope_privileges AS g
        (scope,database_name,schema_name,object_kind,privilege,grantee_role,grant_option,
         granted_by)
    VALUES (p_scope,p_database,p_schema,p_kind,v_privilege,v_role,coalesce(p_grant_option,false),
            current_setting('nova.principal',true))
    ON CONFLICT ON CONSTRAINT nova_scope_privileges_grant DO UPDATE
       SET grant_option=true, granted_by=EXCLUDED.granted_by, granted_at=clock_timestamp()
     WHERE EXCLUDED.grant_option AND NOT g.grant_option;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed=0 THEN
        RETURN 'already_granted';
    END IF;
    PERFORM nova_meta.policy_store_bump();
    RETURN 'granted';
END
$body$;

CREATE FUNCTION nova_meta.revoke_scope_privilege(p_scope text, p_database text, p_schema text,
                                                 p_kind text, p_privilege text, p_role text,
                                                 p_grant_option_only boolean)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE v_privilege text; v_role text; changed integer;
BEGIN
    IF NOT (session_user='nova_meta_web' AND nova_meta.user_store_administrator()) THEN
        RAISE EXCEPTION 'Privilege change is not authorized' USING ERRCODE='42501';
    END IF;
    v_privilege:=nova_meta.policy_store_privilege_name(p_privilege);
    v_role:=nova_meta.policy_store_role_name(p_role);
    PERFORM nova_meta.policy_store_revocable(v_role);
    IF coalesce(p_grant_option_only,false) THEN
        UPDATE nova_meta.nova_scope_privileges s SET grant_option=false
         WHERE s.scope=p_scope AND s.database_name IS NOT DISTINCT FROM p_database
           AND s.schema_name IS NOT DISTINCT FROM p_schema
           AND s.object_kind IS NOT DISTINCT FROM p_kind
           AND s.privilege=v_privilege AND s.grantee_role=v_role
           AND s.grant_option;
    ELSE
        DELETE FROM nova_meta.nova_scope_privileges s
         WHERE s.scope=p_scope AND s.database_name IS NOT DISTINCT FROM p_database
           AND s.schema_name IS NOT DISTINCT FROM p_schema
           AND s.object_kind IS NOT DISTINCT FROM p_kind
           AND s.privilege=v_privilege AND s.grantee_role=v_role;
    END IF;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed=0 THEN
        RETURN 'not_granted';
    END IF;
    PERFORM nova_meta.policy_store_bump();
    RETURN 'revoked';
END
$body$;

-- Removes the grants of objects the engine catalog no longer has (the
-- ownership reconciler's purge); returns the objects that had grants.
CREATE FUNCTION nova_meta.retire_object_privileges(p_objects uuid[]) RETURNS uuid[]
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE retired uuid[];
BEGIN
    IF NOT nova_meta.policy_store_ownership_actor() THEN
        RAISE EXCEPTION 'Privilege change is not authorized' USING ERRCODE='42501';
    END IF;
    WITH gone AS (
        DELETE FROM nova_meta.nova_object_privileges
         WHERE object_id=ANY(coalesce(p_objects,'{}'::uuid[]))
        RETURNING object_id)
    SELECT coalesce(array_agg(DISTINCT object_id ORDER BY object_id),'{}'::uuid[])
      INTO retired FROM gone;
    IF cardinality(retired)>0 THEN
        PERFORM nova_meta.policy_store_bump();
    END IF;
    RETURN retired;
END
$body$;

-- Every grant with the store revision it was read at. object_id is NULL for
-- a grant by name, and scope is 'object' for a grant on one object.
CREATE FUNCTION nova_meta.policy_store_privileges()
RETURNS TABLE (scope text, object_id uuid, object_kind text, database_name text,
               schema_name text, privilege text, grantee_role text, grant_option boolean,
               store_revision bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
BEGIN
    IF NOT (nova_meta.policy_store_role_administrator() OR nova_meta.policy_store_reader()) THEN
        RAISE EXCEPTION 'Privilege access is not authorized' USING ERRCODE='42501';
    END IF;
    RETURN QUERY
        WITH revision AS (SELECT revision FROM nova_meta.nova_policy_revision)
        SELECT 'object'::text, o.object_id, o.object_kind::text, NULL::text, NULL::text,
               o.privilege::text, o.grantee_role::text, o.grant_option,
               (SELECT revision FROM revision)
          FROM nova_meta.nova_object_privileges o
        UNION ALL
        SELECT s.scope::text, NULL::uuid, s.object_kind::text, s.database_name::text,
               s.schema_name::text, s.privilege::text, s.grantee_role::text, s.grant_option,
               (SELECT revision FROM revision)
          FROM nova_meta.nova_scope_privileges s
        ORDER BY 7, 1, 2, 4, 5, 3, 6;
END
$body$;

-- User role grants name a role the store has. The migration creates no
-- role: a migrator cannot audit once the epoch is published, so a user who
-- holds a role the store lacks fails the key (23503) and an administrator
-- creates that role first (create_role, audited), then reruns the migration.
ALTER TABLE nova_meta.nova_user_roles
    ADD CONSTRAINT nova_user_roles_role_exists
    FOREIGN KEY (role_name) REFERENCES nova_meta.nova_roles(role_name);

REVOKE ALL ON FUNCTION nova_meta.policy_store_privilege_valid(text,text),
    nova_meta.policy_store_may_grant_on(uuid,text), nova_meta.policy_store_privilege_name(text),
    nova_meta.policy_store_revocable(text), nova_meta.audit_nova_privilege(),
    nova_meta.grant_object_privilege(uuid,text,text,text,boolean),
    nova_meta.revoke_object_privilege(uuid,text,text,boolean),
    nova_meta.grant_scope_privilege(text,text,text,text,text,text,boolean),
    nova_meta.revoke_scope_privilege(text,text,text,text,text,text,boolean),
    nova_meta.retire_object_privileges(uuid[]), nova_meta.policy_store_privileges() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.grant_object_privilege(uuid,text,text,text,boolean),
    nova_meta.revoke_object_privilege(uuid,text,text,boolean),
    nova_meta.grant_scope_privilege(text,text,text,text,text,text,boolean),
    nova_meta.revoke_scope_privilege(text,text,text,text,text,text,boolean),
    nova_meta.policy_store_privileges() TO nova_meta_web;
GRANT EXECUTE ON FUNCTION nova_meta.retire_object_privileges(uuid[]),
    nova_meta.policy_store_privileges() TO nova_meta_maintenance;
