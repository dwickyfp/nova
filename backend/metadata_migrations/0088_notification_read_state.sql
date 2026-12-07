-- The bell (LakeSpace frames S1 and P1) remembers what its reader has read:
-- notifications.read, the time up to which everything is read ("Mark all as
-- read") and the ids read one by one after it. The feed itself is not stored;
-- it is read from failed task runs and workspace share events the caller can
-- already see.
--
-- Only the allowlist of personal keys widens. The read and write policies from
-- 0002 already scope those keys to the caller's own row under nova_meta_web;
-- grants, revision guard and audit are unchanged.
CREATE OR REPLACE FUNCTION nova_meta.preference_is_personal(key text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $body$
    SELECT key IN (
        'account.profile', 'studio.theme', 'studio.language',
        'studio.preferred_name', 'studio.role', 'studio.warehouse',
        'studio.extended_thinking', 'workspace.open_tabs', 'workspace.active_tab',
        'workspace.pinned_tabs',
        'workspace.sidebar_state', 'workspace.assistant_state',
        'workspace.last_database', 'workspace.last_schema', 'workspace.last_role',
        'home.pins', 'home.layout', 'notifications.read'
    )
$body$;
