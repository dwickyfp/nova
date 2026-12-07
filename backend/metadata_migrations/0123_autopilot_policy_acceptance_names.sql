-- Query Autopilot's acceptance proof is named after the policy store, not
-- Ranger (W5: Ranger removed, the gateway enforces the policy store).
--
-- Payload keys and values that started with ranger_acceptance (the evidence
-- kind, the enrollment's ranger_acceptance_ref, the judge's
-- ranger_acceptance_proven metric and the ranger_acceptance_* reason codes)
-- become policy_acceptance..., the other ranger_* refusal codes of the
-- acceptance check become policy_*, and the evidence source
-- patched_fe_acceptance becomes gateway_acceptance. Evidence ids (opaque,
-- ranger-acceptance-<hex>) are kept. A fresh install has no such rows; any that a
-- deployment holds are renamed in place, keeping ids, versions and
-- timestamps. The migrator runs this in maintenance, as the schema owner, so
-- the autopilot write and row guards admit it.
--
-- Reversal: rollback/0123_autopilot_policy_acceptance_names.sql (metadata migrator --revert 123).

DO $rename$
DECLARE tbl text;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['query_autopilot_families','query_autopilot_observations',
            'query_autopilot_rollups','query_autopilot_baselines','query_autopilot_evidence',
            'query_autopilot_incidents','query_autopilot_opportunities',
            'query_autopilot_experiments','query_autopilot_actions','query_autopilot_outcomes',
            'query_autopilot_policies','query_autopilot_enrollments','query_autopilot_jobs'] LOOP
        EXECUTE format($sql$UPDATE nova_meta.%I
            SET payload=replace(replace(replace(replace(replace(replace(replace(replace(payload::text,'ranger_acceptance','policy_acceptance'),'patched_fe_acceptance','gateway_acceptance'),'ranger_filter_or_mask_acceptance_unproven','policy_filter_or_mask_acceptance_unproven'),'ranger_governed_result_changed','policy_governed_result_changed'),'ranger_governed_rewrite_unproven','policy_governed_rewrite_unproven'),'ranger_complete_result_or_correlation_unavailable','policy_complete_result_or_correlation_unavailable'),'ranger_security_effects_comparison_unsupported','policy_security_effects_comparison_unsupported'),'ranger_snapshot_security_effects_differ','policy_snapshot_security_effects_differ')::jsonb
            WHERE payload::text LIKE '%%ranger_acceptance%%'
               OR payload::text LIKE '%%patched_fe_acceptance%%'
               OR payload::text LIKE '%%ranger_filter_or_mask_acceptance_unproven%%'
               OR payload::text LIKE '%%ranger_governed_result_changed%%'
               OR payload::text LIKE '%%ranger_governed_rewrite_unproven%%'
               OR payload::text LIKE '%%ranger_complete_result_or_correlation_unavailable%%'
               OR payload::text LIKE '%%ranger_security_effects_comparison_unsupported%%'
               OR payload::text LIKE '%%ranger_snapshot_security_effects_differ%%'$sql$, tbl);
    END LOOP;
END
$rename$;
