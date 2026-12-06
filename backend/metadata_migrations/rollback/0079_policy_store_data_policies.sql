-- Reverses 0079_policy_store_data_policies.sql. Run only by the metadata
-- migrator (--revert 79), in maintenance, as the schema owner. The policies
-- and attachments are dropped; their audit records stay in the audit log.
DROP FUNCTION nova_meta.policy_store_data_policies();
DROP FUNCTION nova_meta.detach_data_policy(text,text,text,text,text,text);
DROP FUNCTION nova_meta.attach_data_policy(text,text,text,text,text,text,text[]);
DROP FUNCTION nova_meta.drop_data_policy(text,text);
DROP FUNCTION nova_meta.create_data_policy(text,text,text,boolean);
DROP TABLE nova_meta.nova_policy_attachments;
DROP TABLE nova_meta.nova_data_policies;
DROP FUNCTION nova_meta.audit_nova_data_policy();
DROP FUNCTION nova_meta.policy_store_data_policy_change();
