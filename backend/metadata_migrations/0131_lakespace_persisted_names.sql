-- Rebrand R8f2: the names the metadata store keeps lose the nova prefix.
--
-- * Session settings: the actor binding (nova.principal, nova.active_role,
--   nova.principal_type, nova.security_context_version, nova.session_id,
--   nova.request_id, nova.service_identity) and the narrower scopes
--   (nova.workspace_roles, nova.stage_*, nova.catalog_sync_*, nova.agent_*,
--   nova.edit_source and the rest) become lakespace.*; so do the reserved
--   preference keys (nova.must_change_password, nova.news_enabled).
-- * Service actors: the principals nova-* become lakespace-*, the service
--   roles NOVA_WORKER and NOVA_SERVICE become LAKESPACE_WORKER and
--   LAKESPACE_SERVICE, nova_learning, nova_settings_reader and nova_service
--   become lakespace_*, and the built-in owner __nova__ becomes __lakespace__.
-- * Stored values: a skill body's chunk pointer (nova-skill-body:v1:) takes
--   the lakespace- prefix, a catalog's source nova becomes lakespace, a
--   managed connection's credential reference nova://<name> becomes
--   lakespace://<name>, a new managed stage is registered under
--   lakespace/stages/<id> (a stage registered before keeps its prefix, where
--   its files are), and the audit column nova_execution_id becomes
--   lakespace_execution_id.
--
-- Function bodies, row policy expressions, column defaults, views and check
-- constraints are rewritten; one that still names an old value afterwards
-- refuses the revision. Live rows move with them: the actor columns (owners,
-- principals, roles, *_by) of every table except the audit, history, log,
-- ledger, receipt and statistics tables, whose rows keep the names they were
-- written with. The migrator runs this in maintenance, as the schema owner;
-- each table's forced row security and its triggers are lifted for its update
-- only, so a rename bumps no revision and writes no audit event.
--
-- Reversal: rollback/0131_lakespace_persisted_names.sql (metadata migrator
-- --revert 131).

ALTER TABLE lakespace_meta.audit_log RENAME COLUMN nova_execution_id TO lakespace_execution_id;

DO $rebrand_r8f2$
DECLARE
    -- Old literal, new literal: applied in order to stored SQL text, where a
    -- value is a quoted literal ('...' or, inside dynamic SQL, ''...'').
    rules CONSTANT text[] := ARRAY[
        '''nova\.([a-z_]+)', '''lakespace.\1',
        '''(\^?)nova://', '''\1lakespace://',
        '''(\^?)nova-', '''\1lakespace-',
        '''nova/stages/', '''lakespace/stages/',
        '''NOVA_(WORKER|SERVICE)''', '''LAKESPACE_\1''',
        '''__nova__''', '''__lakespace__''',
        '''nova_(learning|settings_reader|service)''', '''lakespace_\1''',
        '''nova''', '''lakespace''',
        '\mnova_execution_id\M', 'lakespace_execution_id'
    ];
    leftover CONSTANT text := '''nova\.[a-z_]|''\^?nova[-:]|''nova/stages/|''NOVA_(WORKER|SERVICE)''|''__nova__'''
        || '|''nova_(learning|settings_reader|service)''|''nova''|\mnova_execution_id\M';
    -- Tables whose rows record what happened keep the names they were written with.
    history CONSTANT text := '(^audit|_audit$|_audit_|_history$|_log$|_logs$|_ledger$|_receipts?$|_stats$|^schema_migrations$)';
    actor CONSTANT text := '^(owner|owner_name|owner_principal|owner_role|principal|principal_name|active_role|role_name|user_name|actor|actor_name|actor_role|author|author_name|subject_id|target_name|target_role|namespace|[a-z_]*_by)$';
    item record;
    col record;
    trig record;
    statement text;
    qual text;
    checked text;
    sets text[];
    matches text[];
    found boolean;
    forced boolean;
    disabled text[];
    i integer;
BEGIN
    -- Live rows: actor columns, preference keys, catalog sources, credential
    -- references and skill-body pointers.
    FOR item IN SELECT c.oid, c.relname, c.relforcerowsecurity FROM pg_catalog.pg_class c
        WHERE c.relnamespace = 'lakespace_meta'::regnamespace AND c.relkind = 'r'
        AND NOT c.relispartition AND c.relname !~ history
        ORDER BY c.relname
    LOOP
        sets := ARRAY[]::text[];
        matches := ARRAY[]::text[];
        FOR col IN SELECT a.attname FROM pg_catalog.pg_attribute a
            WHERE a.attrelid = item.oid AND a.attnum > 0 AND NOT a.attisdropped
            AND a.attgenerated = '' AND a.atttypid IN ('text'::regtype, 'varchar'::regtype, 'bpchar'::regtype)
            ORDER BY a.attnum
        LOOP
            IF col.attname ~ actor THEN
                sets := sets || format(
                    '%1$I = CASE %1$I WHEN ''NOVA_WORKER'' THEN ''LAKESPACE_WORKER'' '
                    'WHEN ''NOVA_SERVICE'' THEN ''LAKESPACE_SERVICE'' '
                    'WHEN ''__nova__'' THEN ''__lakespace__'' '
                    'WHEN ''nova_learning'' THEN ''lakespace_learning'' '
                    'WHEN ''nova_settings_reader'' THEN ''lakespace_settings_reader'' '
                    'WHEN ''nova_service'' THEN ''lakespace_service'' '
                    'ELSE CASE WHEN %1$I LIKE ''nova-%%'' THEN ''lakespace-'' || substr(%1$I, 6) '
                    'ELSE %1$I END END', col.attname);
                matches := matches || format(
                    '%1$I IN (''NOVA_WORKER'',''NOVA_SERVICE'',''__nova__'',''nova_learning'','
                    '''nova_settings_reader'',''nova_service'') OR %1$I LIKE ''nova-%%''', col.attname);
            ELSIF col.attname = 'pref_key' THEN
                sets := sets || format(
                    '%1$I = CASE WHEN %1$I LIKE ''nova.%%'' THEN ''lakespace.'' || substr(%1$I, 6) '
                    'ELSE %1$I END', col.attname);
                matches := matches || format('%I LIKE ''nova.%%''', col.attname);
            ELSIF col.attname = 'secret_ref' THEN
                sets := sets || format(
                    '%1$I = CASE WHEN %1$I LIKE ''nova://%%'' THEN ''lakespace://'' || substr(%1$I, 8) '
                    'ELSE %1$I END', col.attname);
                matches := matches || format('%I LIKE ''nova://%%''', col.attname);
            ELSIF col.attname = 'body' THEN
                sets := sets || format(
                    '%1$I = CASE WHEN %1$I LIKE ''nova-skill-body:v1:%%'' '
                    'THEN ''lakespace-skill-body:v1:'' || substr(%1$I, 20) ELSE %1$I END', col.attname);
                matches := matches || format('%I LIKE ''nova-skill-body:v1:%%''', col.attname);
            ELSIF col.attname = 'source' AND item.relname LIKE 'catalog\_%' THEN
                sets := sets || format(
                    '%1$I = CASE WHEN %1$I = ''nova'' THEN ''lakespace'' ELSE %1$I END', col.attname);
                matches := matches || format('%I = ''nova''', col.attname);
            END IF;
        END LOOP;
        CONTINUE WHEN cardinality(sets) = 0;
        forced := item.relforcerowsecurity;
        IF forced THEN
            EXECUTE format('ALTER TABLE lakespace_meta.%I NO FORCE ROW LEVEL SECURITY', item.relname);
        END IF;
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM lakespace_meta.%I WHERE %s)',
            item.relname, array_to_string(matches, ' OR ')) INTO found;
        IF found THEN
            disabled := ARRAY[]::text[];
            FOR trig IN SELECT t.tgname, t.tgenabled FROM pg_catalog.pg_trigger t
                WHERE t.tgrelid = item.oid AND NOT t.tgisinternal AND t.tgenabled <> 'D'
                ORDER BY t.tgname
            LOOP
                EXECUTE format('ALTER TABLE lakespace_meta.%I DISABLE TRIGGER %I', item.relname, trig.tgname);
                disabled := disabled || (trig.tgenabled::text || trig.tgname::text);
            END LOOP;
            EXECUTE format('UPDATE lakespace_meta.%I SET %s WHERE %s', item.relname,
                array_to_string(sets, ', '), array_to_string(matches, ' OR '));
            FOR i IN 1 .. coalesce(cardinality(disabled), 0) LOOP
                EXECUTE format('ALTER TABLE lakespace_meta.%I ENABLE %s TRIGGER %I', item.relname,
                    CASE left(disabled[i], 1) WHEN 'A' THEN 'ALWAYS' WHEN 'R' THEN 'REPLICA' ELSE '' END,
                    substr(disabled[i], 2));
            END LOOP;
        END IF;
        IF forced THEN
            EXECUTE format('ALTER TABLE lakespace_meta.%I FORCE ROW LEVEL SECURITY', item.relname);
        END IF;
    END LOOP;

    -- Function bodies are stored as text.
    FOR item IN SELECT p.oid FROM pg_catalog.pg_proc p
        WHERE p.pronamespace = 'lakespace_meta'::regnamespace AND p.prokind IN ('f', 'p')
    LOOP
        statement := pg_catalog.pg_get_functiondef(item.oid);
        CONTINUE WHEN statement !~ leftover;
        FOR i IN 1 .. cardinality(rules) BY 2 LOOP
            statement := pg_catalog.regexp_replace(statement, rules[i], rules[i + 1], 'g');
        END LOOP;
        EXECUTE statement;
    END LOOP;

    -- Row policy expressions are stored parsed and rendered back as SQL.
    FOR item IN SELECT pol.polname, c.relname,
            pg_catalog.pg_get_expr(pol.polqual, pol.polrelid) AS qual,
            pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid) AS checked
        FROM pg_catalog.pg_policy pol JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
        WHERE c.relnamespace = 'lakespace_meta'::regnamespace
        AND coalesce(pg_catalog.pg_get_expr(pol.polqual, pol.polrelid), '')
            || coalesce(pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid), '') ~ leftover
    LOOP
        qual := item.qual;
        checked := item.checked;
        FOR i IN 1 .. cardinality(rules) BY 2 LOOP
            qual := pg_catalog.regexp_replace(qual, rules[i], rules[i + 1], 'g');
            checked := pg_catalog.regexp_replace(checked, rules[i], rules[i + 1], 'g');
        END LOOP;
        statement := format('ALTER POLICY %I ON lakespace_meta.%I', item.polname, item.relname);
        IF qual IS NOT NULL THEN
            statement := statement || format(' USING (%s)', qual);
        END IF;
        IF checked IS NOT NULL THEN
            statement := statement || format(' WITH CHECK (%s)', checked);
        END IF;
        EXECUTE statement;
    END LOOP;

    -- Column defaults; a partitioned table passes its default to its partitions.
    FOR item IN SELECT c.relname, a.attname, pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS expr
        FROM pg_catalog.pg_attrdef d
        JOIN pg_catalog.pg_class c ON c.oid = d.adrelid
        JOIN pg_catalog.pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
        WHERE c.relnamespace = 'lakespace_meta'::regnamespace AND NOT c.relispartition
        AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) ~ leftover
    LOOP
        statement := item.expr;
        FOR i IN 1 .. cardinality(rules) BY 2 LOOP
            statement := pg_catalog.regexp_replace(statement, rules[i], rules[i + 1], 'g');
        END LOOP;
        EXECUTE format('ALTER TABLE lakespace_meta.%I ALTER COLUMN %I SET DEFAULT %s',
            item.relname, item.attname, statement);
    END LOOP;

    -- Views.
    FOR item IN SELECT c.relname, pg_catalog.pg_get_viewdef(c.oid) AS body,
            pg_catalog.array_to_string(c.reloptions, ', ') AS options FROM pg_catalog.pg_class c
        WHERE c.relnamespace = 'lakespace_meta'::regnamespace AND c.relkind = 'v'
        AND pg_catalog.pg_get_viewdef(c.oid) ~ leftover
    LOOP
        statement := item.body;
        FOR i IN 1 .. cardinality(rules) BY 2 LOOP
            statement := pg_catalog.regexp_replace(statement, rules[i], rules[i + 1], 'g');
        END LOOP;
        EXECUTE format('CREATE OR REPLACE VIEW lakespace_meta.%I %s AS %s', item.relname,
            CASE WHEN item.options IS NULL THEN '' ELSE format('WITH (%s)', item.options) END,
            statement);
    END LOOP;

    -- Check constraints a table declares itself; a partition inherits its parent's.
    FOR item IN SELECT c.relname, k.conname, pg_catalog.pg_get_constraintdef(k.oid) AS body
        FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
        WHERE k.connamespace = 'lakespace_meta'::regnamespace AND k.contype = 'c' AND k.conislocal
        AND NOT c.relispartition AND pg_catalog.pg_get_constraintdef(k.oid) ~ leftover
    LOOP
        statement := item.body;
        FOR i IN 1 .. cardinality(rules) BY 2 LOOP
            statement := pg_catalog.regexp_replace(statement, rules[i], rules[i + 1], 'g');
        END LOOP;
        EXECUTE format('ALTER TABLE lakespace_meta.%I DROP CONSTRAINT %I, ADD CONSTRAINT %I %s',
            item.relname, item.conname, item.conname, statement);
    END LOOP;

    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
            WHERE p.pronamespace = 'lakespace_meta'::regnamespace AND p.prokind IN ('f', 'p')
            AND pg_catalog.pg_get_functiondef(p.oid) ~ leftover)
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy pol
            JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
            WHERE c.relnamespace = 'lakespace_meta'::regnamespace
            AND coalesce(pg_catalog.pg_get_expr(pol.polqual, pol.polrelid), '')
                || coalesce(pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid), '') ~ leftover)
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_attrdef d
            JOIN pg_catalog.pg_class c ON c.oid = d.adrelid
            WHERE c.relnamespace = 'lakespace_meta'::regnamespace
            AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) ~ leftover)
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c
            WHERE c.relnamespace = 'lakespace_meta'::regnamespace AND c.relkind IN ('v', 'm')
            AND pg_catalog.pg_get_viewdef(c.oid) ~ leftover)
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k
            WHERE k.connamespace = 'lakespace_meta'::regnamespace
            AND pg_catalog.pg_get_constraintdef(k.oid) ~ leftover)
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
            JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
            WHERE c.relnamespace = 'lakespace_meta'::regnamespace AND NOT t.tgisinternal
            AND pg_catalog.pg_get_triggerdef(t.oid) ~ leftover)
    THEN
        RAISE EXCEPTION USING ERRCODE = 'object_not_in_prerequisite_state',
            MESSAGE = 'A metadata object keeps a nova name';
    END IF;
END $rebrand_r8f2$;
