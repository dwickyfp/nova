-- Reverses 0071_nova_policy_transfer_login.sql. Run only by the metadata
-- migrator (--revert 71), in maintenance, as the schema owner. Transfers
-- already made stay in nova_meta.nova_object_ownership and the audit log.
REVOKE EXECUTE ON FUNCTION nova_meta.transfer_ownership(uuid,text,bigint)
    FROM nova_meta_maintenance;
