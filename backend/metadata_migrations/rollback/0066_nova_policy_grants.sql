-- Reverses 0066_nova_policy_grants.sql. Run only by the metadata migrator
-- (--revert 66), in maintenance, as the schema owner. The ownership audit
-- history stays in nova_meta.audit_log.
DROP TABLE nova_meta.nova_object_ownership;
DROP TABLE nova_meta.nova_policy_revision;
DROP FUNCTION nova_meta.retire_ownership(uuid[]);
DROP FUNCTION nova_meta.transfer_ownership(uuid,text,bigint);
DROP FUNCTION nova_meta.grant_ownership_if_unowned(uuid,text,text);
DROP FUNCTION nova_meta.audit_nova_object_ownership();
DROP FUNCTION nova_meta.policy_store_bump();
DROP FUNCTION nova_meta.policy_store_may_transfer(text);
DROP FUNCTION nova_meta.policy_store_ownership_actor();
