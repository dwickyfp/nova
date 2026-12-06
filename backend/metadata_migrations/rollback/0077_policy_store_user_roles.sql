-- Reverses 0077_policy_store_user_roles.sql. Run only by the metadata
-- migrator (--revert 77), in maintenance, as the schema owner. No data is
-- kept by 0077.
DROP FUNCTION nova_meta.policy_store_user_roles();
