-- Reverses 0122_policy_store_session_reads.sql. Run only by the metadata
-- migrator (--revert 122), in maintenance, as the schema owner.
DROP FUNCTION nova_meta.policy_store_revision();
DROP FUNCTION nova_meta.policy_store_session_roles();
