-- Reverses 0092_notification_access_and_sidebar.sql. Run only by the metadata
-- migrator (--revert 92), in maintenance, as the schema owner. Audit rows are
-- untouched; a member can again read only the audit events they wrote, and the
-- bell shows no role changes until 0092 is applied again. The 0088 allowlist
-- returns; stored sidebar.layout rows are kept like any unknown legacy key and
-- the sidebar shows its default layout.
DROP POLICY audit_role_member_read ON nova_meta.audit_log;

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
