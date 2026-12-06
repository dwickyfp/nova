-- Row access and masking policies in the LakeSpace policy store (ADR-002 Q5,
-- ADR-003 D1.1, W5 R2). The gateway runs CREATE ROW ACCESS POLICY, CREATE
-- MASKING POLICY, DROP of either, and ALTER TABLE ... ADD/DROP ROW ACCESS
-- POLICY and ALTER COLUMN ... SET/UNSET MASKING POLICY against these tables,
-- and the policy reader reads them with the roles and grants, at the same
-- store revision.
--
-- * A policy is stored as its CREATE statement, as the gateway checked it:
--   a CASE on CURRENT_ROLE() (ADR-002 Q5). The engine compiles it, as it
--   compiles one from the governance script; this store does not parse SQL.
-- * Policies and tables are keyed by name (database.schema.name, folded as
--   the engine folds names), as Ranger's row filters and masks are. A table
--   that is dropped and created again under its name keeps its policies:
--   a mask is never lost by replacing its table.
-- * A table has at most one row access policy and a column at most one
--   masking policy. A policy that is attached is not dropped (2BP01).
-- * Who changes them: an administrator role (accountadmin, securityadmin,
--   user_admin or security_admin), on the web login or as the signed-in
--   USER on the maintenance login (as 0078). Every change bumps the store
--   revision and is audited in the same transaction.
--
-- Reversal: rollback/0079_policy_store_data_policies.sql (metadata migrator --revert 79).

CREATE TABLE nova_meta.nova_data_policies (
    policy_name varchar(800) NOT NULL
        CHECK (policy_name<>'' AND policy_name !~ '[[:cntrl:]]'),
    policy_kind varchar(16) NOT NULL CHECK (policy_kind IN ('row_access','masking')),
    definition text NOT NULL CHECK (definition<>'' AND length(definition)<=65536),
    created_by varchar(128) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (policy_name),
    UNIQUE (policy_name, policy_kind)
);

CREATE TABLE nova_meta.nova_policy_attachments (
    database_name varchar(256) NOT NULL
        CHECK (database_name<>'' AND database_name !~ '[[:cntrl:]]'),
    schema_name varchar(256) NOT NULL
        CHECK (schema_name<>'' AND schema_name !~ '[[:cntrl:]]'),
    table_name varchar(256) NOT NULL
        CHECK (table_name<>'' AND table_name !~ '[[:cntrl:]]'),
    -- '' for the table's row access policy, else the masked column.
    column_name varchar(256) NOT NULL CHECK (column_name !~ '[[:cntrl:]]'),
    policy_kind varchar(16) NOT NULL,
    policy_name varchar(800) NOT NULL,
    -- The columns the policy's parameters read, in order.
    bound_columns text[] NOT NULL
        CHECK (cardinality(bound_columns) BETWEEN 1 AND 64
               AND array_position(bound_columns, NULL) IS NULL),
    attached_by varchar(128) NOT NULL,
    attached_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (database_name, schema_name, table_name, column_name),
    FOREIGN KEY (policy_name, policy_kind)
        REFERENCES nova_meta.nova_data_policies(policy_name, policy_kind),
    CHECK ((policy_kind='row_access') = (column_name='')),
    CHECK (policy_kind='row_access' OR bound_columns[1]=column_name)
);
CREATE INDEX nova_policy_attachments_by_policy
    ON nova_meta.nova_policy_attachments(policy_name);

ALTER TABLE nova_meta.nova_data_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.nova_data_policies FORCE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.nova_policy_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.nova_policy_attachments FORCE ROW LEVEL SECURITY;
-- Only the owner, inside the functions below, touches the rows.
CREATE POLICY nova_data_policies_owner ON nova_meta.nova_data_policies
    TO nova_meta_owner USING (true) WITH CHECK (true);
CREATE POLICY nova_policy_attachments_owner ON nova_meta.nova_policy_attachments
    TO nova_meta_owner USING (true) WITH CHECK (true);

-- Refuses an actor that may not change policies, and serialises the change.
CREATE FUNCTION nova_meta.policy_store_data_policy_change() RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $body$
BEGIN
    IF NOT (session_user IN ('nova_meta_web','nova_meta_maintenance')
            AND nova_meta.user_store_administrator()) THEN
        RAISE EXCEPTION 'Policy change is not authorized' USING ERRCODE='42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('nova_meta.nova_data_policies',0));
END
$body$;

CREATE FUNCTION nova_meta.audit_nova_data_policy() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
DECLARE row_data jsonb; action text; target text;
BEGIN
    -- The definition is not copied into the audit log; its name and kind are.
    row_data:=to_jsonb(CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END)
              - 'definition' - 'created_at' - 'created_by' - 'attached_at' - 'attached_by';
    IF TG_TABLE_NAME='nova_data_policies' THEN
        action:=CASE TG_OP WHEN 'INSERT' THEN 'CREATE_POLICY' ELSE 'DROP_POLICY' END;
        target:=row_data->>'policy_name';
    ELSE
        action:=CASE TG_OP WHEN 'INSERT' THEN 'ATTACH_POLICY' ELSE 'DETACH_POLICY' END;
        target:=concat_ws('.',row_data->>'database_name',row_data->>'schema_name',
                          row_data->>'table_name');
    END IF;
    INSERT INTO nova_meta.audit_log (query_id,event_type,object_type,object_name,action,status,
        decision,metadata_table,metadata_key,metadata_revision)
    VALUES (gen_random_uuid()::text,'metadata','nova_data_policy',target,action,'SUCCESS',
        'ALLOW',TG_TABLE_NAME,row_data,1);
    RETURN NULL;
END
$body$;
CREATE TRIGGER nova_data_policies_audit
    AFTER INSERT OR DELETE ON nova_meta.nova_data_policies
    FOR EACH ROW EXECUTE FUNCTION nova_meta.audit_nova_data_policy();
CREATE TRIGGER nova_policy_attachments_audit
    AFTER INSERT OR DELETE ON nova_meta.nova_policy_attachments
    FOR EACH ROW EXECUTE FUNCTION nova_meta.audit_nova_data_policy();

-- CREATE [IF NOT EXISTS] ROW ACCESS | MASKING POLICY: 'created', or
-- 'exists' when p_if_not_exists and a policy of that name exists.
CREATE FUNCTION nova_meta.create_data_policy(p_name text, p_kind text, p_definition text,
                                             p_if_not_exists boolean)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    PERFORM nova_meta.policy_store_data_policy_change();
    IF EXISTS(SELECT 1 FROM nova_meta.nova_data_policies WHERE policy_name=p_name) THEN
        IF coalesce(p_if_not_exists,false) THEN
            RETURN 'exists';
        END IF;
        RAISE EXCEPTION 'The policy already exists' USING ERRCODE='42710';
    END IF;
    INSERT INTO nova_meta.nova_data_policies (policy_name,policy_kind,definition,created_by)
    VALUES (p_name,p_kind,p_definition,current_setting('nova.principal',true));
    PERFORM nova_meta.policy_store_bump();
    RETURN 'created';
END
$body$;

-- DROP ROW ACCESS | MASKING POLICY [IF EXISTS]: 'dropped' or 'not_found'.
-- A policy that is attached is refused (2BP01).
CREATE FUNCTION nova_meta.drop_data_policy(p_name text, p_kind text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    PERFORM nova_meta.policy_store_data_policy_change();
    IF EXISTS(SELECT 1 FROM nova_meta.nova_policy_attachments
               WHERE policy_name=p_name AND policy_kind=p_kind) THEN
        RAISE EXCEPTION 'The policy is attached to a table' USING ERRCODE='2BP01';
    END IF;
    DELETE FROM nova_meta.nova_data_policies WHERE policy_name=p_name AND policy_kind=p_kind;
    IF NOT FOUND THEN
        RETURN 'not_found';
    END IF;
    PERFORM nova_meta.policy_store_bump();
    RETURN 'dropped';
END
$body$;

-- ALTER TABLE t ADD ROW ACCESS POLICY p ON (cols) (p_column '') or ALTER
-- COLUMN c SET MASKING POLICY p: 'attached'. A missing policy is 42704; a
-- table or column that has one already is 42710.
CREATE FUNCTION nova_meta.attach_data_policy(p_database text, p_schema text, p_table text,
                                             p_column text, p_kind text, p_name text,
                                             p_bound text[])
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    PERFORM nova_meta.policy_store_data_policy_change();
    IF NOT EXISTS(SELECT 1 FROM nova_meta.nova_data_policies
                   WHERE policy_name=p_name AND policy_kind=p_kind) THEN
        RAISE EXCEPTION 'The policy does not exist' USING ERRCODE='42704';
    END IF;
    IF EXISTS(SELECT 1 FROM nova_meta.nova_policy_attachments
               WHERE database_name=p_database AND schema_name=p_schema
                 AND table_name=p_table AND column_name=coalesce(p_column,'')) THEN
        RAISE EXCEPTION 'A policy is already attached there' USING ERRCODE='42710';
    END IF;
    INSERT INTO nova_meta.nova_policy_attachments
        (database_name,schema_name,table_name,column_name,policy_kind,policy_name,
         bound_columns,attached_by)
    VALUES (p_database,p_schema,p_table,coalesce(p_column,''),p_kind,p_name,p_bound,
            current_setting('nova.principal',true));
    PERFORM nova_meta.policy_store_bump();
    RETURN 'attached';
END
$body$;

-- ALTER TABLE t DROP ROW ACCESS POLICY p (p_name names it) or ALTER COLUMN
-- c UNSET MASKING POLICY (p_name NULL): 'detached' or 'not_attached'.
CREATE FUNCTION nova_meta.detach_data_policy(p_database text, p_schema text, p_table text,
                                             p_column text, p_kind text, p_name text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    PERFORM nova_meta.policy_store_data_policy_change();
    DELETE FROM nova_meta.nova_policy_attachments
     WHERE database_name=p_database AND schema_name=p_schema AND table_name=p_table
       AND column_name=coalesce(p_column,'') AND policy_kind=p_kind
       AND (p_name IS NULL OR policy_name=p_name);
    IF NOT FOUND THEN
        RETURN 'not_attached';
    END IF;
    PERFORM nova_meta.policy_store_bump();
    RETURN 'detached';
END
$body$;

-- Every policy, then every attachment, with the store revision read. A
-- policy row has no table; an attachment row has no definition.
CREATE FUNCTION nova_meta.policy_store_data_policies()
RETURNS TABLE (policy_name text, policy_kind text, definition text, database_name text,
               schema_name text, table_name text, column_name text, bound_columns text[],
               store_revision bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
BEGIN
    IF NOT (nova_meta.policy_store_role_administrator() OR nova_meta.policy_store_reader()) THEN
        RAISE EXCEPTION 'Policy access is not authorized' USING ERRCODE='42501';
    END IF;
    RETURN QUERY
        WITH revision AS (SELECT revision FROM nova_meta.nova_policy_revision)
        SELECT p.policy_name::text, p.policy_kind::text, p.definition, NULL::text, NULL::text,
               NULL::text, NULL::text, NULL::text[], (SELECT revision FROM revision)
          FROM nova_meta.nova_data_policies p
        UNION ALL
        SELECT a.policy_name::text, a.policy_kind::text, NULL::text, a.database_name::text,
               a.schema_name::text, a.table_name::text, a.column_name::text, a.bound_columns,
               (SELECT revision FROM revision)
          FROM nova_meta.nova_policy_attachments a
        ORDER BY 4 NULLS FIRST, 5, 6, 7, 1;
END
$body$;

REVOKE ALL ON FUNCTION nova_meta.policy_store_data_policy_change(),
    nova_meta.audit_nova_data_policy(),
    nova_meta.create_data_policy(text,text,text,boolean),
    nova_meta.drop_data_policy(text,text),
    nova_meta.attach_data_policy(text,text,text,text,text,text,text[]),
    nova_meta.detach_data_policy(text,text,text,text,text,text),
    nova_meta.policy_store_data_policies() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.create_data_policy(text,text,text,boolean),
    nova_meta.drop_data_policy(text,text),
    nova_meta.attach_data_policy(text,text,text,text,text,text,text[]),
    nova_meta.detach_data_policy(text,text,text,text,text,text),
    nova_meta.policy_store_data_policies() TO nova_meta_web, nova_meta_maintenance;
