-- Reverses 0120_policy_store_replace_data_policy.sql. Run only by the metadata
-- migrator (--revert 120), in maintenance, as the schema owner. Replaced
-- policies keep their current definition; their REPLACE_POLICY audit records
-- stay in the audit log.
DROP FUNCTION nova_meta.replace_data_policy(text,text,text,integer);
DROP TRIGGER nova_data_policies_audit ON nova_meta.nova_data_policies;
CREATE TRIGGER nova_data_policies_audit
    AFTER INSERT OR DELETE ON nova_meta.nova_data_policies
    FOR EACH ROW EXECUTE FUNCTION nova_meta.audit_nova_data_policy();
CREATE OR REPLACE FUNCTION nova_meta.audit_nova_data_policy() RETURNS trigger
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
