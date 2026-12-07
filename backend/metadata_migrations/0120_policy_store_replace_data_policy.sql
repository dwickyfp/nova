-- CREATE OR REPLACE ROW ACCESS | MASKING POLICY in the policy store (W5,
-- LakeSpace only engine): a stored policy's body changes in one store
-- transaction while its attachments stay, so a table is never unfiltered and
-- a column never unmasked between a detach and an attach.
--
-- * replace_data_policy(name, kind, definition, arity) creates the policy
--   when the name is free ('created') and otherwise replaces the definition
--   ('replaced'). The same administrator check and lock as 0079/0080 apply.
-- * A name held by a policy of the other kind is refused (42710), as CREATE
--   refuses it. A replacement whose parameter count (arity, which the
--   gateway reads from the parsed statement) differs from the columns an
--   attachment binds is refused (42P13): the attachment would no longer
--   compile, and the gateway fails closed on it.
-- * The replacement bumps the store revision and is audited as
--   REPLACE_POLICY, without the policy's body, like the other changes.
-- * The web login and, as the signed-in USER, the engine's login may call it,
--   as 0080 grants the other data-policy functions.
--
-- Reversal: rollback/0120_policy_store_replace_data_policy.sql (metadata migrator --revert 120).

CREATE OR REPLACE FUNCTION nova_meta.audit_nova_data_policy() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
DECLARE row_data jsonb; action text; target text;
BEGIN
    -- The definition is not copied into the audit log; its name and kind are.
    row_data:=to_jsonb(CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END)
              - 'definition' - 'created_at' - 'created_by' - 'attached_at' - 'attached_by';
    IF TG_TABLE_NAME='nova_data_policies' THEN
        action:=CASE TG_OP WHEN 'INSERT' THEN 'CREATE_POLICY'
                           WHEN 'UPDATE' THEN 'REPLACE_POLICY'
                           ELSE 'DROP_POLICY' END;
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
DROP TRIGGER nova_data_policies_audit ON nova_meta.nova_data_policies;
CREATE TRIGGER nova_data_policies_audit
    AFTER INSERT OR UPDATE OR DELETE ON nova_meta.nova_data_policies
    FOR EACH ROW EXECUTE FUNCTION nova_meta.audit_nova_data_policy();

-- CREATE OR REPLACE ROW ACCESS | MASKING POLICY: 'created' or 'replaced'.
CREATE FUNCTION nova_meta.replace_data_policy(p_name text, p_kind text, p_definition text,
                                              p_arity integer)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE held text;
BEGIN
    PERFORM nova_meta.policy_store_data_policy_change();
    SELECT policy_kind INTO held FROM nova_meta.nova_data_policies
     WHERE policy_name=p_name FOR UPDATE;
    IF NOT FOUND THEN
        INSERT INTO nova_meta.nova_data_policies (policy_name,policy_kind,definition,created_by)
        VALUES (p_name,p_kind,p_definition,current_setting('nova.principal',true));
        PERFORM nova_meta.policy_store_bump();
        RETURN 'created';
    END IF;
    IF held<>p_kind THEN
        RAISE EXCEPTION 'A policy of the other kind has this name' USING ERRCODE='42710';
    END IF;
    IF p_arity IS NULL OR EXISTS(SELECT 1 FROM nova_meta.nova_policy_attachments
               WHERE policy_name=p_name AND policy_kind=p_kind
                 AND cardinality(bound_columns)<>p_arity) THEN
        RAISE EXCEPTION 'The replacement reads a different number of columns than an attachment binds'
            USING ERRCODE='42P13';
    END IF;
    UPDATE nova_meta.nova_data_policies SET definition=p_definition
     WHERE policy_name=p_name AND policy_kind=p_kind;
    PERFORM nova_meta.policy_store_bump();
    RETURN 'replaced';
END
$body$;

REVOKE ALL ON FUNCTION nova_meta.replace_data_policy(text,text,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.replace_data_policy(text,text,text,integer)
    TO nova_meta_web, nova_meta_engine;
