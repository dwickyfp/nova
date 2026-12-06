-- GRANT OWNERSHIP of a pipe from the engine (W5 R8): the gateway calls
-- transfer_ownership (0066) through the nova_meta_maintenance login, as the
-- signed-in USER and its active role. The function stays the check: it
-- transfers only for an administrator role or the object's current owner,
-- against the row revision the caller read, bumps the store revision and is
-- audited (OWNERSHIP_TRANSFERRED) in the same transaction.
--
-- * Until W5 the engine has no login of its own (POLICY_STORE.md, "Open
--   until W5"); this grant moves to nova_meta_engine with that login.
-- * The gateway serves GRANT OWNERSHIP for pipes only: the migrated pipes
--   move from the cutover operator to their owner roles (W5_CUTOVER_PLAN
--   R8). The general GRANT path through the session is separate work.
--
-- Reversal: rollback/0071_nova_policy_transfer_login.sql (metadata migrator --revert 71).
GRANT EXECUTE ON FUNCTION nova_meta.transfer_ownership(uuid,text,bigint)
    TO nova_meta_maintenance;
