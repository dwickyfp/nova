-- Reverses 0088_notification_read_state.sql. Run only by the metadata migrator
-- (--revert 88), in maintenance, as the schema owner. The 0083 allowlist
-- returns. Stored notifications.read rows are kept, like any unknown legacy
-- key: runtime identities can no longer read or write them, and the bell shows
-- every item unread until 0088 is applied again.
CREATE OR REPLACE FUNCTION nova_meta.preference_is_personal(key text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $body$
    SELECT key IN (
        'account.profile', 'studio.theme', 'studio.language',
        'studio.preferred_name', 'studio.role', 'studio.warehouse',
        'studio.extended_thinking', 'workspace.open_tabs', 'workspace.active_tab',
        'workspace.pinned_tabs',
        'workspace.sidebar_state', 'workspace.assistant_state',
        'workspace.last_database', 'workspace.last_schema', 'workspace.last_role',
        'home.pins', 'home.layout'
    )
$body$;
