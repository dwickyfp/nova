-- The bell (LakeSpace frame S1) tells a person when one of their roles was
-- granted or revoked. A security administrator records that change in the
-- audit log as their own event (security_admin, ROLE_MEMBERSHIP,
-- GRANT_ROLE or REVOKE_ROLE, object "ROLE:member"), so the member could not
-- read it: audit_own_read admits only the writer's rows.
--
-- This permissive read policy admits, for the web workload, exactly the
-- successful role-membership events whose member is the bound principal. The
-- restrictive audit_actor policy still requires a valid actor context, and
-- role names cannot contain ':', so the member is everything after the first
-- one. Nothing else in the audit log becomes readable, and no write changes.
CREATE POLICY audit_role_member_read ON nova_meta.audit_log FOR SELECT TO nova_meta_web
    USING (event_type='security_admin' AND object_type='ROLE_MEMBERSHIP'
        AND action IN ('GRANT_ROLE','REVOKE_ROLE') AND status='SUCCESS'
        AND substr(object_name,strpos(object_name,':')+1)=current_setting('nova.principal',true));

-- Customize sidebar (frame S5) keeps the person's own layout: section order,
-- hidden sections and hidden pages, as the personal preference sidebar.layout.
-- Only the allowlist of personal keys widens; the 0002 policies already scope
-- those keys to the caller's own row under nova_meta_web. Which sections a
-- role may use is decided by the application, not stored here.
CREATE OR REPLACE FUNCTION nova_meta.preference_is_personal(key text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $body$
    SELECT key IN (
        'account.profile', 'studio.theme', 'studio.language',
        'studio.preferred_name', 'studio.role', 'studio.warehouse',
        'studio.extended_thinking', 'workspace.open_tabs', 'workspace.active_tab',
        'workspace.pinned_tabs',
        'workspace.sidebar_state', 'workspace.assistant_state',
        'workspace.last_database', 'workspace.last_schema', 'workspace.last_role',
        'home.pins', 'home.layout', 'notifications.read', 'sidebar.layout'
    )
$body$;
