-- The Nova policy store's roles and role hierarchy (ADR-003 D1.1). It is
-- prepared for the Nova engine; Ranger and StarRocks keep governing the
-- product until the W5 cutover, and nothing in the product path reads these
-- tables yet. Object privileges come in a later migration, keyed by the
-- engine object ID as ownership is in 0066 (decided 2026-12-05).
--
-- * Role names are folded to lowercase, as Nova stores them (ADR-002 Q1;
--   there is no case-preserving form), with the user store's (0065) rules.
-- * accountadmin is built in: it exists from this migration on and can never
--   be dropped, renamed or commented, and no role can be revoked from it.
--   Only an ACCOUNTADMIN actor grants accountadmin to a role or revokes it
--   from one.
-- * nova_role_grants holds the hierarchy: grantee_role inherits the
--   privileges of granted_role. A grant that would make a cycle is refused.
-- * A role still granted to a user (nova_user_roles) or owning an engine
--   object (nova_object_ownership) cannot be dropped; dropping a role removes
--   its hierarchy edges, each audited.
-- * Every change takes one advisory lock, so a cycle check or a dependency
--   check never races another change, bumps the store revision (0066) in the
--   same transaction and is audited in the same transaction.
-- * Callers: the web login, as an administrator (accountadmin,
--   securityadmin, user_admin or security_admin), through the functions
--   below only; the tables have no direct grants. The engine reads the
--   graph as the SERVICE actor 'nova-policy' on the maintenance login until
--   it gets its own login (nova_meta_engine) at W5.
--
-- Reversal: rollback/0068_nova_policy_roles.sql (metadata migrator --revert 68).
CREATE TABLE nova_meta.nova_roles (
    role_name varchar(128) PRIMARY KEY
        CHECK (role_name=lower(btrim(role_name)) AND role_name<>'' AND position(',' IN role_name)=0
               AND role_name NOT IN ('all','none','default') AND role_name !~ '[[:cntrl:]]'),
    comment varchar(1024) CHECK (comment IS NULL OR comment !~ '[[:cntrl:]]'),
    built_in boolean NOT NULL DEFAULT false,
    revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
    created_by varchar(128) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_by varchar(128) NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO nova_meta.nova_roles (role_name,built_in,created_by,updated_by)
VALUES ('accountadmin',true,'nova-migration','nova-migration');

CREATE TABLE nova_meta.nova_role_grants (
    grantee_role varchar(128) NOT NULL
        REFERENCES nova_meta.nova_roles(role_name) ON DELETE CASCADE,
    granted_role varchar(128) NOT NULL
        REFERENCES nova_meta.nova_roles(role_name) ON DELETE CASCADE,
    granted_by varchar(128) NOT NULL,
    granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (grantee_role, granted_role),
    CHECK (grantee_role<>granted_role)
);
CREATE INDEX nova_role_grants_by_granted ON nova_meta.nova_role_grants(granted_role);
ALTER TABLE nova_meta.nova_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.nova_roles FORCE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.nova_role_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.nova_role_grants FORCE ROW LEVEL SECURITY;
-- Only the owner, inside the functions below, touches the rows.
CREATE POLICY nova_roles_owner ON nova_meta.nova_roles
    TO nova_meta_owner USING (true) WITH CHECK (true);
CREATE POLICY nova_role_grants_owner ON nova_meta.nova_role_grants
    TO nova_meta_owner USING (true) WITH CHECK (true);

-- Who is acting.
CREATE FUNCTION nova_meta.policy_store_role_administrator() RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT session_user='nova_meta_web' AND nova_meta.user_store_administrator()
$body$;
CREATE FUNCTION nova_meta.policy_store_reader() RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT session_user='nova_meta_maintenance'
       AND nova_meta.actor_context_valid()
       AND current_setting('nova.principal_type',true)='SERVICE'
       AND current_setting('nova.principal',true)='nova-policy'
$body$;

-- Refuses an actor that may not change roles, and serialises the change.
CREATE FUNCTION nova_meta.policy_store_role_change() RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $body$
BEGIN
    IF NOT nova_meta.policy_store_role_administrator() THEN
        RAISE EXCEPTION 'Role change is not authorized' USING ERRCODE='42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('nova_meta.nova_roles',0));
END
$body$;

CREATE FUNCTION nova_meta.policy_store_role_name(p_role text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $body$
BEGIN
    IF p_role IS NULL OR btrim(p_role)='' THEN
        RAISE EXCEPTION 'A role name is required' USING ERRCODE='22023';
    END IF;
    RETURN lower(btrim(p_role));
END
$body$;

CREATE FUNCTION nova_meta.audit_nova_role() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
DECLARE action text; target text; key jsonb; revision bigint := 1;
BEGIN
    IF TG_TABLE_NAME='nova_roles' THEN
        IF TG_OP='INSERT' THEN
            action:='CREATE_ROLE'; target:=NEW.role_name; revision:=NEW.revision;
            key:=jsonb_build_object('role_name',NEW.role_name);
        ELSIF TG_OP='UPDATE' THEN
            action:='ALTER_ROLE'; target:=NEW.role_name; revision:=NEW.revision;
            key:=jsonb_build_object('role_name',NEW.role_name,'changed',jsonb_build_array('comment'));
        ELSE
            action:='DROP_ROLE'; target:=OLD.role_name; revision:=OLD.revision;
            key:=jsonb_build_object('role_name',OLD.role_name);
        END IF;
    ELSE
        action:=CASE WHEN TG_OP='INSERT' THEN 'GRANT_ROLE' ELSE 'REVOKE_ROLE' END;
        target:=CASE WHEN TG_OP='INSERT' THEN NEW.grantee_role ELSE OLD.grantee_role END;
        key:=jsonb_build_object(
            'grantee_role',target,
            'granted_role',CASE WHEN TG_OP='INSERT' THEN NEW.granted_role ELSE OLD.granted_role END);
    END IF;
    INSERT INTO nova_meta.audit_log (query_id,event_type,object_type,object_name,action,status,
        decision,metadata_table,metadata_key,metadata_revision)
    VALUES (gen_random_uuid()::text,'metadata','nova_role',target,action,'SUCCESS','ALLOW',
        TG_TABLE_NAME,key,revision);
    RETURN NULL;
END
$body$;
CREATE TRIGGER nova_roles_audit AFTER INSERT OR UPDATE OR DELETE ON nova_meta.nova_roles
    FOR EACH ROW EXECUTE FUNCTION nova_meta.audit_nova_role();
CREATE TRIGGER nova_role_grants_audit AFTER INSERT OR DELETE ON nova_meta.nova_role_grants
    FOR EACH ROW EXECUTE FUNCTION nova_meta.audit_nova_role();

-- CREATE ROLE: 'created', or 'exists' (nothing changes; IF NOT EXISTS is the
-- caller's choice of whether that is an error).
CREATE FUNCTION nova_meta.create_role(p_role text, p_comment text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE name text;
BEGIN
    PERFORM nova_meta.policy_store_role_change();
    name:=nova_meta.policy_store_role_name(p_role);
    INSERT INTO nova_meta.nova_roles (role_name,comment,created_by,updated_by)
    VALUES (name,p_comment,current_setting('nova.principal',true),current_setting('nova.principal',true))
    ON CONFLICT (role_name) DO NOTHING;
    IF NOT FOUND THEN
        RETURN 'exists';
    END IF;
    PERFORM nova_meta.policy_store_bump();
    RETURN 'created';
END
$body$;

-- ALTER ROLE ... SET COMMENT against the revision the caller read: the new
-- revision, 40001 when it changed, 42501 for accountadmin.
CREATE FUNCTION nova_meta.set_role_comment(p_role text, p_comment text, p_revision bigint)
RETURNS bigint
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE existing nova_meta.nova_roles%ROWTYPE;
BEGIN
    PERFORM nova_meta.policy_store_role_change();
    SELECT * INTO existing FROM nova_meta.nova_roles
     WHERE role_name=nova_meta.policy_store_role_name(p_role) FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Role does not exist' USING ERRCODE='42704';
    END IF;
    IF existing.built_in THEN
        RAISE EXCEPTION 'protected role' USING ERRCODE='42501';
    END IF;
    IF existing.revision<>p_revision THEN
        RAISE EXCEPTION 'Role changed since it was read' USING ERRCODE='40001';
    END IF;
    UPDATE nova_meta.nova_roles
       SET comment=p_comment, revision=revision+1,
           updated_by=current_setting('nova.principal',true), updated_at=clock_timestamp()
     WHERE role_name=existing.role_name;
    PERFORM nova_meta.policy_store_bump();
    RETURN existing.revision+1;
END
$body$;

-- DROP ROLE against the revision the caller read. Refused for accountadmin
-- (42501), for a role still granted to a user or owning an engine object
-- (23503), and when the role changed (40001). Its hierarchy edges go with it.
CREATE FUNCTION nova_meta.drop_role(p_role text, p_revision bigint) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE existing nova_meta.nova_roles%ROWTYPE;
BEGIN
    PERFORM nova_meta.policy_store_role_change();
    SELECT * INTO existing FROM nova_meta.nova_roles
     WHERE role_name=nova_meta.policy_store_role_name(p_role) FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Role does not exist' USING ERRCODE='42704';
    END IF;
    IF existing.built_in THEN
        RAISE EXCEPTION 'protected role' USING ERRCODE='42501';
    END IF;
    IF existing.revision<>p_revision THEN
        RAISE EXCEPTION 'Role changed since it was read' USING ERRCODE='40001';
    END IF;
    IF EXISTS(SELECT 1 FROM nova_meta.nova_user_roles WHERE role_name=existing.role_name) THEN
        RAISE EXCEPTION 'The role is still granted to a user' USING ERRCODE='23503';
    END IF;
    IF EXISTS(SELECT 1 FROM nova_meta.nova_object_ownership WHERE owner_role=existing.role_name) THEN
        RAISE EXCEPTION 'The role still owns objects' USING ERRCODE='23503';
    END IF;
    DELETE FROM nova_meta.nova_role_grants
     WHERE grantee_role=existing.role_name OR granted_role=existing.role_name;
    DELETE FROM nova_meta.nova_roles WHERE role_name=existing.role_name;
    PERFORM nova_meta.policy_store_bump();
END
$body$;

-- GRANT ROLE granted TO ROLE grantee: 'granted' or 'already_granted'. A
-- grant that makes a cycle is refused (23514); accountadmin is granted only
-- by an ACCOUNTADMIN actor.
CREATE FUNCTION nova_meta.grant_role_to_role(p_granted text, p_grantee text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE granted text; grantee text;
BEGIN
    PERFORM nova_meta.policy_store_role_change();
    granted:=nova_meta.policy_store_role_name(p_granted);
    grantee:=nova_meta.policy_store_role_name(p_grantee);
    IF granted='accountadmin' AND NOT nova_meta.user_store_accountadmin() THEN
        RAISE EXCEPTION 'protected role' USING ERRCODE='42501';
    END IF;
    IF NOT EXISTS(SELECT 1 FROM nova_meta.nova_roles WHERE role_name=granted)
       OR NOT EXISTS(SELECT 1 FROM nova_meta.nova_roles WHERE role_name=grantee) THEN
        RAISE EXCEPTION 'Role does not exist' USING ERRCODE='42704';
    END IF;
    -- A cycle: the grantee is already inherited by the granted role.
    IF granted=grantee OR EXISTS(
        WITH RECURSIVE inherited(role_name) AS (
            SELECT granted_role FROM nova_meta.nova_role_grants WHERE grantee_role=granted
            UNION
            SELECT g.granted_role FROM nova_meta.nova_role_grants g
              JOIN inherited i ON g.grantee_role=i.role_name)
        SELECT 1 FROM inherited WHERE role_name=grantee) THEN
        RAISE EXCEPTION 'The grant makes a role cycle' USING ERRCODE='23514';
    END IF;
    INSERT INTO nova_meta.nova_role_grants (grantee_role,granted_role,granted_by)
    VALUES (grantee,granted,current_setting('nova.principal',true))
    ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
        RETURN 'already_granted';
    END IF;
    PERFORM nova_meta.policy_store_bump();
    RETURN 'granted';
END
$body$;

-- REVOKE ROLE granted FROM ROLE grantee: 'revoked' or 'not_granted'. Nothing
-- is ever revoked from accountadmin; accountadmin itself is revoked only by
-- an ACCOUNTADMIN actor.
CREATE FUNCTION nova_meta.revoke_role_from_role(p_granted text, p_grantee text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE granted text; grantee text;
BEGIN
    PERFORM nova_meta.policy_store_role_change();
    granted:=nova_meta.policy_store_role_name(p_granted);
    grantee:=nova_meta.policy_store_role_name(p_grantee);
    IF grantee='accountadmin'
       OR (granted='accountadmin' AND NOT nova_meta.user_store_accountadmin()) THEN
        RAISE EXCEPTION 'protected role' USING ERRCODE='42501';
    END IF;
    DELETE FROM nova_meta.nova_role_grants WHERE grantee_role=grantee AND granted_role=granted;
    IF NOT FOUND THEN
        RETURN 'not_granted';
    END IF;
    PERFORM nova_meta.policy_store_bump();
    RETURN 'revoked';
END
$body$;

-- The role graph with the store revision it was read at: every role, what it
-- inherits directly, and its revision. For an administrator on the web login
-- and the engine's policy reader on the maintenance login.
CREATE FUNCTION nova_meta.policy_store_roles()
RETURNS TABLE (role_name text, comment text, built_in boolean, role_revision bigint,
               inherits text[], store_revision bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
BEGIN
    IF NOT (nova_meta.policy_store_role_administrator() OR nova_meta.policy_store_reader()) THEN
        RAISE EXCEPTION 'Role graph access is not authorized' USING ERRCODE='42501';
    END IF;
    RETURN QUERY
        SELECT r.role_name::text, r.comment::text, r.built_in, r.revision,
               coalesce(array_agg(g.granted_role::text ORDER BY g.granted_role)
                        FILTER (WHERE g.granted_role IS NOT NULL), '{}'::text[]),
               (SELECT revision FROM nova_meta.nova_policy_revision)
        FROM nova_meta.nova_roles r
        LEFT JOIN nova_meta.nova_role_grants g ON g.grantee_role=r.role_name
        GROUP BY r.role_name
        ORDER BY r.role_name;
END
$body$;

-- The engine's policy reader may also read the store revision (0066 lets
-- only the ownership actor read it).
CREATE POLICY nova_policy_revision_reader ON nova_meta.nova_policy_revision
    FOR SELECT TO nova_meta_maintenance USING (nova_meta.policy_store_reader());

REVOKE ALL ON FUNCTION nova_meta.policy_store_role_administrator(),
    nova_meta.policy_store_reader(), nova_meta.policy_store_role_change(),
    nova_meta.policy_store_role_name(text), nova_meta.audit_nova_role(),
    nova_meta.create_role(text,text), nova_meta.set_role_comment(text,text,bigint),
    nova_meta.drop_role(text,bigint), nova_meta.grant_role_to_role(text,text),
    nova_meta.revoke_role_from_role(text,text), nova_meta.policy_store_roles() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.policy_store_role_administrator(),
    nova_meta.create_role(text,text), nova_meta.set_role_comment(text,text,bigint),
    nova_meta.drop_role(text,bigint), nova_meta.grant_role_to_role(text,text),
    nova_meta.revoke_role_from_role(text,text), nova_meta.policy_store_roles() TO nova_meta_web;
GRANT EXECUTE ON FUNCTION nova_meta.policy_store_reader(), nova_meta.policy_store_roles()
    TO nova_meta_maintenance;
