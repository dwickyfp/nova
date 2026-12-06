-- LakeSpace rebrand R4: the assistant's memory store key moves from
-- 'neva-assistant' to 'astro-assistant'. Memory ids, facts, revisions and
-- evidence are kept; only the agent key changes, in the projection, the
-- revision history and the evidence the assistant reads by that key. Runs only
-- in maintenance (the runner refuses pending revisions otherwise), so the
-- owner's import policy and the agent write guard admit it. Each table's
-- count under either key must match after the move. Re-running moves nothing.
DECLARE
    tbl text;
    before_count bigint;
    after_count bigint;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['config_agent_memories','config_agent_memory_revisions',
                               'config_agent_memory_evidence'] LOOP
        EXECUTE format('SELECT count(*) FROM nova_meta.%I WHERE agent_id IN (%L,%L)',
            tbl,'neva-assistant','astro-assistant') INTO before_count;
        EXECUTE format('UPDATE nova_meta.%I SET agent_id=%L WHERE agent_id=%L',
            tbl,'astro-assistant','neva-assistant');
        EXECUTE format('SELECT count(*) FROM nova_meta.%I WHERE agent_id=%L',
            tbl,'astro-assistant') INTO after_count;
        IF after_count<>before_count THEN
            RAISE EXCEPTION 'Assistant memory move did not account for every row in %',tbl
                USING ERRCODE='23514';
        END IF;
    END LOOP;
END;
