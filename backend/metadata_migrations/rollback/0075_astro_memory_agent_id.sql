-- Reverses *_astro_memory_agent_id.sql: the assistant's memory rows return to 'neva-assistant'.
DECLARE
    tbl text;
    before_count bigint;
    after_count bigint;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['config_agent_memories','config_agent_memory_revisions',
                               'config_agent_memory_evidence'] LOOP
        EXECUTE format('SELECT count(*) FROM nova_meta.%I WHERE agent_id IN (%L,%L)',
            tbl,'astro-assistant','neva-assistant') INTO before_count;
        EXECUTE format('UPDATE nova_meta.%I SET agent_id=%L WHERE agent_id=%L',
            tbl,'neva-assistant','astro-assistant');
        EXECUTE format('SELECT count(*) FROM nova_meta.%I WHERE agent_id=%L',
            tbl,'neva-assistant') INTO after_count;
        IF after_count<>before_count THEN
            RAISE EXCEPTION 'Assistant memory move did not account for every row in %',tbl
                USING ERRCODE='23514';
        END IF;
    END LOOP;
END;
