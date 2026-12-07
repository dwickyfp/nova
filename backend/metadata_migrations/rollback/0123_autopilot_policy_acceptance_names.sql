-- Reverses 0123_autopilot_policy_acceptance_names.sql. Run only by the
-- metadata migrator (--revert 123), in maintenance, as the schema owner.
DO $rename$
DECLARE tbl text;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['query_autopilot_families','query_autopilot_observations',
            'query_autopilot_rollups','query_autopilot_baselines','query_autopilot_evidence',
            'query_autopilot_incidents','query_autopilot_opportunities',
            'query_autopilot_experiments','query_autopilot_actions','query_autopilot_outcomes',
            'query_autopilot_policies','query_autopilot_enrollments','query_autopilot_jobs'] LOOP
        EXECUTE format($sql$UPDATE nova_meta.%I
            SET payload=replace(replace(replace(replace(replace(replace(replace(replace(payload::text,'policy_acceptance','ranger_acceptance'),'gateway_acceptance','patched_fe_acceptance'),'policy_filter_or_mask_acceptance_unproven','ranger_filter_or_mask_acceptance_unproven'),'policy_governed_result_changed','ranger_governed_result_changed'),'policy_governed_rewrite_unproven','ranger_governed_rewrite_unproven'),'policy_complete_result_or_correlation_unavailable','ranger_complete_result_or_correlation_unavailable'),'policy_security_effects_comparison_unsupported','ranger_security_effects_comparison_unsupported'),'policy_snapshot_security_effects_differ','ranger_snapshot_security_effects_differ')::jsonb
            WHERE payload::text LIKE '%%policy_acceptance%%'
               OR payload::text LIKE '%%gateway_acceptance%%'
               OR payload::text LIKE '%%policy_filter_or_mask_acceptance_unproven%%'
               OR payload::text LIKE '%%policy_governed_result_changed%%'
               OR payload::text LIKE '%%policy_governed_rewrite_unproven%%'
               OR payload::text LIKE '%%policy_complete_result_or_correlation_unavailable%%'
               OR payload::text LIKE '%%policy_security_effects_comparison_unsupported%%'
               OR payload::text LIKE '%%policy_snapshot_security_effects_differ%%'$sql$, tbl);
    END LOOP;
END
$rename$;
