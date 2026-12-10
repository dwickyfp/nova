-- Rebrand R8f: the policy store's objects lose the nova prefix. Its tables
-- (nova_users, nova_user_roles, nova_roles, nova_role_grants,
-- nova_object_ownership, nova_object_privileges, nova_scope_privileges,
-- nova_policy_revision, nova_policy_attachments, nova_data_policies,
-- nova_impersonation_grants) become lakespace_*, with their indexes,
-- constraints, row policies, triggers and functions (audit_nova_* becomes
-- audit_lakespace_*). Function bodies and row policy expressions are
-- rewritten; a stored body, policy, view, constraint or default that still
-- names an old object refuses the revision. The audit object types the triggers write (nova_user,
-- nova_role, nova_privilege, nova_impersonation, nova_data_policy) become
-- lakespace_*; audit rows written before keep the type they were written
-- with. Grants, row security and data move with the objects.
--
-- Reversal: rollback/0130_lakespace_policy_store_names.sql (metadata migrator
-- --revert 130).

DO $rebrand_r8f$
DECLARE
    -- The old names this revision moves: every policy-store object and the
    -- audit object types its triggers write. ``nova_`` becomes ``lakespace_``.
    pattern CONSTANT text := '\m(audit_)?nova_(impersonation_grants_by_user|policy_attachments_by_policy|impersonation_grants_audit|impersonation_grants_owner|object_privileges_by_role|policy_attachments_audit|policy_attachments_owner|scope_privileges_by_role|object_privileges_audit|object_privileges_owner|user_default_role_check|object_ownership_audit|object_ownership_owner|policy_revision_reader|role_grants_by_granted|scope_privileges_audit|scope_privileges_grant|scope_privileges_owner|user_roles_role_exists|object_ownership_read|policy_revision_owner|impersonation_grants|policy_revision_read|data_policies_audit|data_policies_owner|policy_attachments|user_roles_by_role|object_privileges|role_grants_audit|role_grants_owner|user_default_role|user_role_default|user_roles_revoke|object_ownership|scope_privileges|user_roles_grant|user_roles_owner|policy_revision|user_role_audit|user_role_guard|user_roles_read|user_role_rows|data_policies|impersonation|users_change|users_create|users_remove|data_policy|role_grants|roles_audit|roles_owner|users_owner|user_audit|user_guard|user_roles|users_read|privilege|user_rows|roles|users|role|user)(_\w+)?\M';
    item record;
    statement text;
BEGIN
    FOR item IN SELECT c.relname, c.relkind FROM pg_catalog.pg_class c
        WHERE c.relnamespace = 'lakespace_meta'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'S')
        AND c.relname ~ ('^' || pattern || '$')
    LOOP
        EXECUTE format('ALTER %s lakespace_meta.%I RENAME TO %I',
            CASE item.relkind WHEN 'v' THEN 'VIEW' WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END,
            item.relname, pg_catalog.regexp_replace(item.relname, pattern, '\1lakespace_\2\3'));
    END LOOP;
    -- An index that backs a constraint renames the constraint with it.
    FOR item IN SELECT c.relname FROM pg_catalog.pg_class c
        WHERE c.relnamespace = 'lakespace_meta'::regnamespace AND c.relkind IN ('i', 'I')
        AND c.relname ~ ('^' || pattern || '$')
    LOOP
        EXECUTE format('ALTER INDEX lakespace_meta.%I RENAME TO %I', item.relname,
            pg_catalog.regexp_replace(item.relname, pattern, '\1lakespace_\2\3'));
    END LOOP;
    FOR item IN SELECT k.conname, c.relname FROM pg_catalog.pg_constraint k
        JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
        WHERE k.connamespace = 'lakespace_meta'::regnamespace AND k.conname ~ ('^' || pattern || '$')
    LOOP
        EXECUTE format('ALTER TABLE lakespace_meta.%I RENAME CONSTRAINT %I TO %I', item.relname,
            item.conname, pg_catalog.regexp_replace(item.conname, pattern, '\1lakespace_\2\3'));
    END LOOP;
    FOR item IN SELECT pol.polname, c.relname FROM pg_catalog.pg_policy pol
        JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
        WHERE c.relnamespace = 'lakespace_meta'::regnamespace AND pol.polname ~ ('^' || pattern || '$')
    LOOP
        EXECUTE format('ALTER POLICY %I ON lakespace_meta.%I RENAME TO %I', item.polname,
            item.relname, pg_catalog.regexp_replace(item.polname, pattern, '\1lakespace_\2\3'));
    END LOOP;
    FOR item IN SELECT t.tgname, c.relname FROM pg_catalog.pg_trigger t
        JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
        WHERE c.relnamespace = 'lakespace_meta'::regnamespace AND NOT t.tgisinternal
        AND t.tgname ~ ('^' || pattern || '$')
    LOOP
        EXECUTE format('ALTER TRIGGER %I ON lakespace_meta.%I RENAME TO %I', item.tgname,
            item.relname, pg_catalog.regexp_replace(item.tgname, pattern, '\1lakespace_\2\3'));
    END LOOP;
    FOR item IN SELECT p.oid, p.proname FROM pg_catalog.pg_proc p
        WHERE p.pronamespace = 'lakespace_meta'::regnamespace AND p.proname ~ ('^' || pattern || '$')
    LOOP
        EXECUTE format('ALTER ROUTINE %s RENAME TO %I', item.oid::regprocedure,
            pg_catalog.regexp_replace(item.proname, pattern, '\1lakespace_\2\3'));
    END LOOP;
    -- Function bodies are stored as text: rewrite those that name a moved
    -- object or write one of the audit object types.
    FOR item IN SELECT p.oid FROM pg_catalog.pg_proc p
        WHERE p.pronamespace = 'lakespace_meta'::regnamespace AND p.prokind IN ('f', 'p')
    LOOP
        statement := pg_catalog.pg_get_functiondef(item.oid);
        IF statement ~ pattern THEN
            EXECUTE pg_catalog.regexp_replace(statement, pattern, '\1lakespace_\2\3', 'g');
        END IF;
    END LOOP;
    -- Row policy expressions are stored parsed: rewrite those that name an
    -- audit object type (the engine login's audit insert lists them).
    FOR item IN SELECT pol.polname, c.relname,
            pg_catalog.pg_get_expr(pol.polqual, pol.polrelid) AS qual,
            pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid) AS checked
        FROM pg_catalog.pg_policy pol JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
        WHERE c.relnamespace = 'lakespace_meta'::regnamespace
        AND coalesce(pg_catalog.pg_get_expr(pol.polqual, pol.polrelid), '')
            || coalesce(pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid), '') ~ pattern
    LOOP
        statement := format('ALTER POLICY %I ON lakespace_meta.%I', item.polname, item.relname);
        IF item.qual IS NOT NULL THEN
            statement := statement || format(' USING (%s)',
                pg_catalog.regexp_replace(item.qual, pattern, '\1lakespace_\2\3', 'g'));
        END IF;
        IF item.checked IS NOT NULL THEN
            statement := statement || format(' WITH CHECK (%s)',
                pg_catalog.regexp_replace(item.checked, pattern, '\1lakespace_\2\3', 'g'));
        END IF;
        EXECUTE statement;
    END LOOP;
    -- Row policies, views, constraints, defaults and triggers keep names by
    -- reference; any old name left in their text would be a literal.
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c
            WHERE c.relnamespace = 'lakespace_meta'::regnamespace AND c.relname ~ ('^' || pattern))
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k
            WHERE k.connamespace = 'lakespace_meta'::regnamespace
            AND (k.conname ~ ('^' || pattern || '$') OR pg_catalog.pg_get_constraintdef(k.oid) ~ pattern))
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy pol
            JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
            WHERE c.relnamespace = 'lakespace_meta'::regnamespace
            AND (pol.polname ~ ('^' || pattern || '$')
                OR coalesce(pg_catalog.pg_get_expr(pol.polqual, pol.polrelid), '')
                   || coalesce(pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid), '') ~ pattern))
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
            JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
            WHERE c.relnamespace = 'lakespace_meta'::regnamespace AND NOT t.tgisinternal
            AND (t.tgname ~ ('^' || pattern || '$') OR pg_catalog.pg_get_triggerdef(t.oid) ~ pattern))
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
            WHERE p.pronamespace = 'lakespace_meta'::regnamespace AND p.prokind IN ('f', 'p')
            AND (p.proname ~ ('^' || pattern || '$') OR pg_catalog.pg_get_functiondef(p.oid) ~ pattern))
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c
            WHERE c.relnamespace = 'lakespace_meta'::regnamespace AND c.relkind IN ('v', 'm')
            AND pg_catalog.pg_get_viewdef(c.oid) ~ pattern)
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_attrdef d
            JOIN pg_catalog.pg_class c ON c.oid = d.adrelid
            WHERE c.relnamespace = 'lakespace_meta'::regnamespace
            AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) ~ pattern)
    THEN
        RAISE EXCEPTION USING ERRCODE = 'object_not_in_prerequisite_state',
            MESSAGE = 'A policy-store object keeps its nova name';
    END IF;
END $rebrand_r8f$;
