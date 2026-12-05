-- Home keeps two personal preferences (LakeSpace frames 01b and 01e):
-- home.pins, the caller's pinned items (pointers only; each is resolved through
-- its owner when Home loads), and home.layout, the section order, hidden
-- sections and figures and the metric period from Customize.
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
        'home.pins', 'home.layout'
    )
$body$;
