"""Gateway unit and eval tests that open a caller session (single-engine follow-up).

The unit gateway (``tests/unit/gateway_syntax.py``) serves syntax analysis and
holds no tables. Each test listed here runs with the recording caller-session
fake (``caller_session_fake.py``): its statements are analysed on the unit
gateway and recorded, not run. A test is listed while it still fails that way;
the run's summary names why ("caller-session tests still failing"). Each is an
expected failure, not strict because it fails only with
``LAKESPACE_GATEWAY_BIN``; a test leaves the list once it passes with the fake,
or moves to the gateway end-to-end tests when it needs real data, sign-in or
a role switch. Parameters are left out, so every case of a listed test is
marked. The eval conftest reuses this hook, so eval tests are listed here too.
"""

import pytest

caller_session_on_syntax_gateway = pytest.mark.xfail(
    reason="Still fails with the recording caller-session fake (single-engine "
    "follow-up)",
    strict=False,
)

#: ``<file>::<test>`` or ``<file>::<Class>.<test>``, without parameters.
CALLER_SESSION_TESTS = frozenset({
    "test_agent_rule_proposals.py::test_rule_preview_is_checked_by_the_engine_as_the_caller",
    "test_agent_rule_proposals.py::test_rule_preview_runs_nothing_the_engine_does_not_confirm_as_a_read",
    "test_agent_table_query.py::test_queries_outside_the_binding_never_run",
    "test_agent_table_query.py::test_select_star_expands_only_to_bound_columns",
    "test_assistant_role_switch.py::test_invalid_role_changes_remain_denied",
    "test_assistant_stage_c.py::test_other_view_queries_keep_the_existing_execution_path",
    "test_assistant_stage_c.py::test_show_views_returns_scoped_repair_without_engine_call",
    "test_astro_sql_copilot.py::test_password_flag_cannot_bypass_admin_or_user_checks",
    "test_catalog_connections.py::test_a_connection_in_use_cannot_be_dropped",
    "test_catalog_connections.py::test_a_connection_of_a_retired_type_cannot_back_a_new_catalog",
    "test_catalog_connections.py::test_a_write_credential_is_kept_apart_and_never_shown",
    "test_catalog_connections.py::test_duplicate_connection_is_an_error_unless_if_not_exists",
    "test_catalog_connections.py::test_engine_refusal_is_audited_and_nothing_is_recorded",
    "test_catalog_connections.py::test_foreign_catalog_needs_entered_credentials",
    "test_catalog_connections.py::test_foreign_catalog_runs_create_as_the_caller_and_records_its_connection",
    "test_catalog_connections.py::test_managed_connection_never_shows_endpoint_reference_or_credentials",
    "test_catalog_connections.py::test_non_admin_is_refused_and_audited_before_any_credential_is_read",
    "test_catalog_connections.py::test_only_an_admin_sets_a_write_credential_and_only_where_writes_exist",
    "test_catalog_connections.py::test_rest_create_takes_write_only_credentials_and_returns_no_secret",
    "test_custom_sql_tools_trajectory.py::test_identifier_parameter_cannot_downgrade_stage_export_consent",
    "test_engine_port.py::test_admin_delegates_to_the_existing_owners_and_counts_each_use",
    "test_ml_engine_training_sql.py::TestNoCredentialMaterialEscapes.test_persistence_stores_the_redacted_form",
    "test_ml_training_jobs.py::test_training_stays_local_without_the_worker_or_without_a_session",
    "test_native_viz_semantic.py::test_create_keeps_semantic_io_outside_pg_and_persists_declared_grain",
    "test_native_viz_semantic.py::test_model_revoked_during_inspection_discards_schema",
    "test_native_viz_semantic.py::test_rebound_physical_source_requires_new_field_identity",
    "test_native_viz_semantic.py::test_semantic_inspection_uses_existing_compiler_and_analyzer",
    "test_native_viz_semantic.py::test_semantic_preview_revalidates_model_and_preserves_decimal",
    "test_nova118_batch_predict_as_caller.py::TestPredictionSqlUsesCallerScope.test_allowed_statement_keeps_caller_context",
    "test_nova118_batch_predict_as_caller.py::TestPredictionSqlUsesCallerScope.test_native_grant_is_rejected_before_extraction",
    "test_nova_streams_skill.py::test_astro_loads_stream_playbook_without_mutation",
    "test_pipes.py::test_engine_failure_is_redacted_before_exposure",
    "test_pipes.py::test_every_pipe_operation_preserves_caller",
    "test_pipes.py::test_http_routes_propagate_authenticated_session",
    "test_pipes.py::test_invisible_pipe_does_not_query_file_metadata",
    "test_query_active_role.py::test_use_role_inside_a_script_is_refused_before_anything_runs",
    "test_query_create_task_interception.py::TestQualifiedTaskScopeThroughPipeline.test_audit_records_the_qualified_name",
    "test_query_create_task_interception.py::TestQualifiedTaskScopeThroughPipeline.test_bare_name_falls_back_to_the_session_scope",
    "test_query_create_task_interception.py::TestQualifiedTaskScopeThroughPipeline.test_qualified_name_sets_the_scope",
    "test_query_create_task_interception.py::TestQualifiedTaskScopeThroughPipeline.test_qualified_parent_is_rejected_without_engine_call",
    "test_query_create_task_interception.py::TestRawCreateTaskNeverReachesEngine.test_body_is_stored_verbatim",
    "test_query_create_task_interception.py::TestRawCreateTaskNeverReachesEngine.test_create_task_is_not_sent_to_the_engine",
    "test_query_create_task_interception.py::TestRawCreateTaskNeverReachesEngine.test_schedule_and_when_are_persisted",
    "test_query_create_task_interception.py::TestValidationFailureIsReported.test_a_second_task_with_the_same_name_is_refused",
    "test_query_create_task_interception.py::TestValidationFailureIsReported.test_a_task_without_a_database_is_refused",
    "test_query_create_task_interception.py::TestValidationFailureIsReported.test_missing_engine_timezone_is_reported",
    "test_query_create_task_interception.py::TestValidationFailureIsReported.test_out_of_order_clause_is_reported",
    "test_query_create_task_interception.py::TestValidationFailureIsReported.test_unknown_overlap_policy_returns_an_error_without_engine_call",
    "test_query_success_contract.py::TestFailureIsReportedAsFailure.test_failed_statement_is_marked_with_its_own_reason",
    "test_semantic_latest_month.py::test_latest_month_runs_the_models_plan_with_the_governed_filter",
    "test_semantic_latest_month.py::test_latest_month_trajectory_uses_consent_and_completes",
    "test_semantic_llm_planner.py::test_a_period_total_is_not_split_by_month_unless_asked",
    "test_semantic_quality_lab.py::test_quality_lab_flags_a_metric_rule_change",
    "test_semantic_quality_lab.py::test_quality_lab_scopes_view_version_and_queries_to_owner",
    "test_semantic_retry_and_data_anchor.py::test_a_failed_turn_plan_is_planned_again_from_the_rewrite",
    "test_semantic_view_canonical.py::test_verified_query_save_creates_new_draft_without_mutating_active",
    "test_semantic_view_migration.py::test_a_validated_legacy_draft_is_published_on_rerun",
    "test_semantic_view_migration.py::test_invalid_legacy_verified_query_remains_draft_for_review",
    "test_semantic_view_migration.py::test_malformed_legacy_vqr_blocks_import_without_dropping_row",
    "test_semantic_view_migration.py::test_migration_preserves_private_identity_vqr_and_is_idempotent",
    "test_semantic_view_migration.py::test_native_import_defers_verified_models_before_any_write",
    "test_semantic_view_regression.py::test_semantic_regression_ignores_row_order_when_results_match",
    "test_sql_copilot_trajectory.py::test_draft_repairs_syntax_without_consent_or_execution",
    "test_sql_frontend_parameters.py::test_query_service_preserves_actor_and_separates_parameters_from_telemetry",
    "test_stage_catalog_visibility.py::test_stage_list_checks_each_schema_once",
    "test_stage_registration_boundary.py::test_scope_refusal_is_audited_before_any_registration",
    "test_studio_accuracy_l0.py::test_every_expected_plan_is_valid_and_compiles",
    "test_view_listing_repair.py::test_view_listing_repair_runs_read_only_as_the_user",
    "test_worker_roles.py::test_partial_startup_releases_opened_dependencies",
})


def caller_session_key(item: pytest.Item) -> str:
    name = getattr(item, "originalname", None) or item.name
    cls = item.cls.__name__ + "." if getattr(item, "cls", None) else ""
    return f"{item.path.name}::{cls}{name}"
